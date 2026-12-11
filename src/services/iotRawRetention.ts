import { query } from '../db/client.js';

const DAY_MS = 86_400_000;
const DEVICE_PAGE = 24;
const BATCH_SIZE = 1500;
const RETAIN_TICK_MS = 60_000;

export function iotRawRetentionDays(value = process.env.IOT_RAW_RETENTION_DAYS): number | null {
  if (!value || !/^\d{1,3}$/.test(value.trim())) return null;
  const days = Number(value);
  // #1 Raw aggregation needs three days of input and a trailing waveform window.
  return Number.isInteger(days) && days >= 4 && days <= 365 ? days : null;
}

export async function purgeIotRawTelemetryBatch(sn: string, days: number, now = Date.now(), batch = BATCH_SIZE) {
  if (iotRawRetentionDays(String(days)) == null || !Number.isFinite(now) || !Number.isInteger(batch) || batch < 1) return 0;
  const { rowCount } = await query(`
    WITH device AS MATERIALIZED (
      SELECT d.sn, d.product_key, c.last_message_id
      FROM iot_devices d LEFT JOIN iot_sleep_epoch_cursor c ON c.sn = d.sn WHERE d.sn = $1
    ), candidates AS (
      SELECT m.id FROM device d JOIN iot_messages m ON m.sn = d.sn AND m.product_key = d.product_key
      CROSS JOIN LATERAL (
        SELECT COALESCE(m.raw_json->'params', m.raw_json->'payload', m.raw_json) AS props
      ) payload
      WHERE m.received_at < $2
        AND (
          (d.product_key IN ('cis_ip','cis_ib','cis_iswb') AND m.id <= d.last_message_id
            AND EXISTS (
              SELECT 1 FROM iot_sleep_epochs e WHERE e.sn = d.sn AND e.product_key = d.product_key
                AND e.epoch_start = date_bin(INTERVAL '30 seconds', m.received_at, TIMESTAMPTZ '1970-01-01 00:00:00+00')
                AND e.sample_count > 0
            )
            AND (m.topic LIKE '%/thing/property/post' OR m.topic LIKE '%/up/realtime')
            AND jsonb_typeof(payload.props) = 'object'
            AND (payload.props = m.raw_json OR m.raw_json - ARRAY['params','payload','id','method','version','timestamp'] = '{}'::jsonb)
            AND CASE d.product_key
              WHEN 'cis_ip' THEN jsonb_typeof(payload.props->'deviceStatus') = 'object'
                AND payload.props - ARRAY['deviceStatus','deviceName','sn'] = '{}'::jsonb
                AND (payload.props->'deviceStatus') - ARRAY['person','heart','breathing','pressureLeft','pressureRight',
                  'workMode','snoreStatus','snoreSensitivity','snoreMode','gasbagStatusLeft','gasbagStatusRight',
                  'heatingStatus','heatingLevel','heatingTemp','heatingTime','aiSleepTime','sleepStall','sleepLevel',
                  'sleepLowTime','sleepHighTime','supplementTime','TimeRange','regularTime'] = '{}'::jsonb
              WHEN 'cis_ib' THEN payload.props ?| ARRAY['airbagsPerson','airbagsPressure','HR','hr']
                AND payload.props - ARRAY['airbagsPerson','airbagsPressure','HR','hr','deviceName','sn',
                  'motorHeight','motorStatus','snoreStatus','airbagsMode'] = '{}'::jsonb
              WHEN 'cis_iswb' THEN payload.props ?| ARRAY['heartData','pressureLeft','pressureRight']
                AND payload.props - ARRAY['heartData','pressureLeft','pressureRight','deviceName','sn',
                  'heatData','airbagsMode','sleepMaxPressure'] = '{}'::jsonb
            END)
          OR (d.product_key = 'br_mattress'
            AND m.topic IN ('/sys/br_mattress/' || d.sn || '/up/telemetry/side_1',
                            '/sys/br_mattress/' || d.sn || '/up/telemetry/side_2',
                            '/sys/br_mattress/' || d.sn || '/thing/property/post')
            AND m.raw_json ? 'isbed' AND COALESCE(m.raw_json->>'alarmType', '0') = '0'
            AND COALESCE(m.raw_json->>'alarmtype', '0') = '0'
            AND m.raw_json - ARRAY['mac','sn','isbed','radarNumber','heartRate','respiratoryRate','signal',
              'alarmType','alarmtype','online','timeStamp'] = '{}'::jsonb
            AND m.raw_json->>'isbed' IN ('0','1'))
        )
      ORDER BY m.received_at, m.id LIMIT $3 FOR UPDATE OF m SKIP LOCKED
    )
    DELETE FROM iot_messages m USING candidates WHERE m.id = candidates.id`,
    [sn, new Date(now - days * DAY_MS), Math.min(batch, BATCH_SIZE)]);
  return rowCount ?? 0;
}

export function startIotRawRetentionLoop() {
  const days = iotRawRetentionDays();
  if (days == null) {
    if (process.env.IOT_RAW_RETENTION_DAYS?.trim()) console.warn('[iot-retention] invalid days; cleanup disabled');
    return;
  }
  let running = false;
  let afterSn = '';
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const { rows } = await query<{ sn: string }>(
        `SELECT sn FROM iot_devices WHERE sn > $1 AND product_key IN ('cis_ip','cis_ib','cis_iswb','br_mattress')
         ORDER BY sn LIMIT $2`, [afterSn, DEVICE_PAGE],
      );
      let removed = 0;
      for (const { sn } of rows) {
        removed += await purgeIotRawTelemetryBatch(sn, days);
        afterSn = sn;
      }
      if (rows.length < DEVICE_PAGE) afterSn = '';
      if (removed) console.info('[iot-retention] expired telemetry removed', removed);
    } catch (error) {
      console.warn('[iot-retention] cleanup failed', error instanceof Error ? error.name : 'unknown');
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), RETAIN_TICK_MS).unref();
}
