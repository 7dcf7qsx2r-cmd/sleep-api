import { query, withTransaction } from '../db/client.js';
import { archiveIotTelemetryBefore, expireIotTelemetryArchive } from './iotTelemetryArchive.js';
import { normalizeRadarMac, parseRadarTimestamp } from './radar.js';
import { EPOCH_MS, RESP_WINDOW_MS } from './iotSleepEpochMath.js';

const DAY_MS = 86_400_000;
const DEVICE_PAGE = 24;
const BATCH_SIZE = 1500;
const RETAIN_TICK_MS = 60_000;
const vendorScan = new Map<string, { at: Date; id: string }>();

export function iotRawRetentionDays(value = process.env.IOT_RAW_RETENTION_DAYS): number | null {
  if (!value || !/^\d{1,3}$/.test(value.trim())) return null;
  const days = Number(value);
  return Number.isInteger(days) && days >= 3 && days <= 365 ? days : null;
}

export async function purgeIotRawTelemetryBatch(sn: string, days: number, now = Date.now(), batch = BATCH_SIZE) {
  if (iotRawRetentionDays(String(days)) == null || !Number.isFinite(now) || !Number.isInteger(batch) || batch < 1) return 0;
  // #2 Keep enough input to recompute the oldest eligible feature window.
  const cutoff = new Date(now - days * DAY_MS - (days === 3 ? RESP_WINDOW_MS + EPOCH_MS : 0));
  await archiveIotTelemetryBefore(sn, cutoff);
  const resume = days === 3 ? vendorScan.get(sn) : undefined;
  const cap = Math.min(batch, BATCH_SIZE);
  return withTransaction(async (q) => {
  const { rows } = await q<{id: string; product_key: string; topic: string; received_at: Date; raw_json: unknown}>(`
    WITH device AS MATERIALIZED (
      SELECT d.sn, d.product_key, c.last_message_id
      FROM iot_devices d LEFT JOIN iot_sleep_epoch_cursor c ON c.sn = d.sn WHERE d.sn = $1
    ), candidates AS (
      SELECT m.id,m.product_key,m.topic,m.raw_json,m.received_at FROM device d
      JOIN iot_messages m ON m.sn = d.sn AND m.product_key = d.product_key
      JOIN iot_telemetry_hour_archive a ON a.sn=m.sn AND a.product_key=m.product_key
        AND a.hour_at=date_bin(INTERVAL '1 hour',m.received_at,TIMESTAMPTZ '1970-01-01 00:00:00+00')
        AND m.id<=a.through_id
      CROSS JOIN LATERAL (
        SELECT COALESCE(m.raw_json->'params', m.raw_json->'payload', m.raw_json) AS props
      ) payload
      WHERE m.received_at < $2
        AND (
          ($4::int = 3 AND m.topic = '/sys/' || d.product_key || '/' || d.sn || '/thing/service/invoke'
            AND m.raw_json - ARRAY['params','id','method','version','timestamp'] = '{}'::jsonb
            AND (m.raw_json->'params') - 'socketStatus' = '{}'::jsonb
            AND (m.raw_json #> '{params,socketStatus}') - 'status' = '{}'::jsonb
            AND m.raw_json #>> '{params,socketStatus,status}' IN ('0','1')
            AND EXISTS (SELECT 1 FROM iot_telemetry_events e WHERE e.sn=m.sn AND e.product_key=m.product_key
              AND e.hour_at=a.hour_at AND e.event_at=m.received_at AND e.packet_id=m.id AND e.kind='command'
              AND e.details->>'operation'='socketStatus'))
          OR
          (d.product_key IN ('cis_ip','cis_ib','cis_iswb') AND m.id <= d.last_message_id
            AND EXISTS (
              SELECT 1 FROM iot_sleep_epochs e WHERE e.sn = d.sn AND e.product_key = d.product_key
                AND e.epoch_start = date_bin(INTERVAL '30 seconds', m.received_at, TIMESTAMPTZ '1970-01-01 00:00:00+00')
                AND e.sample_count > 0
                AND ($4::int <> 3 OR EXISTS (
                  SELECT 1 FROM iot_sleep_sessions r WHERE r.sn=e.sn AND r.product_key=e.product_key AND r.night_date=e.night_date
                    AND (r.evidence_json #>> '{featureWindow,firstMs}')::bigint <= EXTRACT(epoch FROM e.epoch_start)*1000
                    AND (r.evidence_json #>> '{featureWindow,endMs}')::bigint >= EXTRACT(epoch FROM e.epoch_start + INTERVAL '30 seconds')*1000
                ))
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
            AND ($4::int <> 3 OR (
              m.raw_json ? 'timeStamp' AND m.raw_json ? 'mac'
              AND ($5::timestamptz IS NULL OR (m.received_at,m.id) > ($5::timestamptz,$6::bigint))))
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
    SELECT id::text, product_key, topic, received_at, CASE WHEN product_key='br_mattress' THEN raw_json END AS raw_json
    FROM candidates ORDER BY received_at,candidates.id`,
    [sn, cutoff, cap, days, resume?.at ?? null, resume?.id ?? null]);
    const ids: string[] = [];
    const vendor: Array<{id: string; mac: string; side: number; bucket: string}> = [];
    for (const row of rows) {
      if (row.product_key !== 'br_mattress' || days !== 3) { ids.push(row.id); continue; }
      const item = row.raw_json as Record<string, unknown> | null;
      const mac = typeof item?.mac === 'string' ? normalizeRadarMac(item.mac) : '';
      const at = typeof item?.timeStamp === 'string' ? parseRadarTimestamp(item.timeStamp, undefined, now) : null;
      const side = row.topic.endsWith('/side_2') ? 2 : row.topic.endsWith('/side_1') ? 1 : item?.radarNumber ?? 1;
      if (mac.length !== 12 || !at || (side !== 1 && side !== 2)) continue;
      vendor.push({id: row.id, mac, side, bucket: new Date(Math.floor(at.getTime()/EPOCH_MS)*EPOCH_MS).toISOString()});
    }
    if (vendor.length) {
      const verified = await q<{id: string}>(`
        SELECT v.id FROM jsonb_to_recordset($1::jsonb) v(id text, mac text, side int, bucket timestamptz)
        JOIN radar_vendor_identity i ON i.mac=v.mac AND i.iot_sn=$2
        JOIN radar_realtime_series r ON r.mac=v.mac AND r.radar_number=v.side AND r.bucket_at=v.bucket AND r.samples>0`,
      [JSON.stringify(vendor), sn]);
      ids.push(...verified.rows.map(row => row.id));
    }
    const removed = ids.length ? await q('DELETE FROM iot_messages WHERE sn=$1 AND id=ANY($2::bigint[])', [sn, ids]) : null;
    // #5 Previously unaggregated vendor history must not occupy every later cleanup batch.
    const last = rows.at(-1);
    if (days === 3 && rows.length === cap && last?.product_key === 'br_mattress') {
      vendorScan.set(sn, {at: last.received_at, id: last.id});
    } else {
      vendorScan.delete(sn);
    }
    return removed?.rowCount ?? 0;
  });
}

export function startIotRawRetentionLoop() {
  const days = iotRawRetentionDays();
  if (days == null && process.env.IOT_RAW_RETENTION_DAYS?.trim()) console.warn('[iot-retention] invalid days; cleanup disabled');
  let running = false;
  let afterSn = '';
  let nextArchiveExpiry = 0;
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
        if (days == null) await archiveIotTelemetryBefore(sn, new Date(), 2);
        else removed += await purgeIotRawTelemetryBatch(sn, days);
        afterSn = sn;
      }
      if (Date.now() >= nextArchiveExpiry) {
        await expireIotTelemetryArchive();
        nextArchiveExpiry = Date.now() + DAY_MS;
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
