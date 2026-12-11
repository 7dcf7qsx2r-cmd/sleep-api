import { query, withTransaction, type SqlQuery } from '../db/client.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const HOUR_ORIGIN = "TIMESTAMPTZ '1970-01-01 00:00:00+00'";

export async function archiveIotTelemetryHour(q: SqlQuery, sn: string, product: string, start: Date) {
  // #1 One transaction seals the hour and its event projection; a failed projection must leave raw input intact.
  await q(`WITH packets AS MATERIALIZED (
      SELECT m.id, m.topic, m.received_at, m.raw_json,
        COALESCE(m.raw_json->'params', m.raw_json->'payload', m.raw_json) AS props,
        iot_monitor_direction(m.topic) AS direction
      FROM iot_messages m
      WHERE m.sn=$1 AND m.product_key=$2 AND m.received_at >= $3::timestamptz
        AND m.received_at < $3::timestamptz + INTERVAL '1 hour'
    ), sealed AS (
      SELECT MAX(through_id) AS through_id FROM iot_telemetry_hour_archive
      WHERE sn=$1 AND product_key=$2 AND hour_at=$3
    ), encoded AS MATERIALIZED (
      SELECT *,
        CASE WHEN $2='br_mattress' THEN CASE
          WHEN topic LIKE '%/side_2' OR props->>'radarNumber'='2' THEN 2 ELSE 1 END ELSE 0 END AS side,
        CASE WHEN direction='up' AND topic ~ '/(thing/(event/)?property/post|up/(realtime|telemetry|status)(/side_[12])?)$'
          THEN iot_monitor_occupancy($2,raw_json) END AS occupancy,
        CASE $2
          WHEN 'cis_ip' THEN props->'deviceStatus'->>'person' IN ('0','1')
          WHEN 'cis_ib' THEN props ?| ARRAY['airbagsPerson','HR','hr']
          WHEN 'cis_iswb' THEN props ? 'heartData'
          WHEN 'br_mattress' THEN props ? 'isbed'
          ELSE false END AS realtime
      FROM packets
    ), sensor_minutes AS (
      SELECT date_trunc('minute', received_at) AS minute,
        COUNT(DISTINCT date_trunc('second',received_at)) AS sample_seconds
      FROM encoded WHERE direction='up' AND realtime
      GROUP BY 1
    ), upstream AS (
      SELECT received_at, LAG(received_at) OVER (ORDER BY received_at,id) AS previous
      FROM encoded WHERE direction='up'
    ), stats AS (
      SELECT (SELECT MAX(id) FROM packets) AS through_id, (SELECT COUNT(*) FROM packets) AS packet_count,
        COUNT(*) AS upstream_count, MIN(received_at) AS first_up_at, MAX(received_at) AS last_up_at,
        MAX(EXTRACT(epoch FROM received_at - previous)*1000)::bigint AS max_inner_gap_ms
      FROM upstream
    ), saved AS (
      INSERT INTO iot_telemetry_hour_archive
        (sn,product_key,hour_at,through_id,first_up_at,last_up_at,packet_count,upstream_count,dense_minutes,sparse_minutes,max_inner_gap_ms)
      SELECT $1,$2,$3,stats.through_id,first_up_at,last_up_at,packet_count,upstream_count,
        (SELECT COUNT(*) FROM sensor_minutes WHERE sample_seconds >= 40),
        (SELECT COUNT(*) FROM sensor_minutes WHERE sample_seconds BETWEEN 1 AND 2),max_inner_gap_ms
      FROM stats CROSS JOIN sealed WHERE stats.through_id IS NOT NULL AND sealed.through_id IS NULL
      ON CONFLICT DO NOTHING RETURNING through_id
    ), changes AS (
      SELECT *, LAG(occupancy) OVER (PARTITION BY side ORDER BY received_at,id) AS previous
      FROM encoded WHERE occupancy IS NOT NULL
    ), events AS (
      SELECT id,received_at,side,CASE WHEN previous IS NULL THEN 'occupancy_snapshot' ELSE 'occupancy_change' END AS kind,
        jsonb_build_object('state',occupancy) AS details
      FROM changes WHERE occupancy IS DISTINCT FROM previous
      UNION ALL
      SELECT id,received_at,side,'vendor_alarm',jsonb_build_object('code',COALESCE(props->'alarmType',props->'alarmtype'))
      FROM encoded WHERE $2='br_mattress' AND COALESCE(props->>'alarmType',props->>'alarmtype') ~ '^[1-9][0-9]{0,4}$'
      UNION ALL
      SELECT id,received_at,side,CASE WHEN direction='down' THEN 'command' ELSE 'reply' END,
        jsonb_strip_nulls(jsonb_build_object('operation', CASE WHEN props ? 'socketStatus' THEN 'socketStatus'
          WHEN props ? 'setTimeRange' THEN 'setTimeRange' WHEN props ? 'setRegularTime' THEN 'setRegularTime'
          WHEN props ? 'stopMorning' THEN 'stopMorning' END,
          'status', CASE WHEN props->'socketStatus'->>'status' IN ('0','1') THEN props->'socketStatus'->'status' END))
      FROM encoded WHERE topic ~ '/thing/service/' AND (direction='down' OR direction='up')
    )
    INSERT INTO iot_telemetry_events (sn,product_key,hour_at,event_at,packet_id,kind,side,details)
    SELECT $1,$2,$3,received_at,id,kind,side,details FROM events CROSS JOIN saved
    WHERE id <= saved.through_id ON CONFLICT DO NOTHING`, [sn, product, start]);
}

export async function archiveIotTelemetryBefore(sn: string, cutoff: Date, limit = 2) {
  const completeBefore = new Date(Math.floor(cutoff.getTime() / HOUR_MS) * HOUR_MS);
  return withTransaction(async (q) => {
    // #5 An indexed seek per hour plus a resumable cursor avoids scanning the full raw table every minute.
    await q(`INSERT INTO iot_telemetry_archive_cursor (sn,product_key,next_hour_at)
      SELECT sn,product_key,${HOUR_ORIGIN} FROM iot_devices WHERE sn=$1 ON CONFLICT DO NOTHING`, [sn]);
    const { rows: [cursor] } = await q<{product_key: string; next_hour_at: Date}>(`
      SELECT a.product_key,a.next_hour_at FROM iot_telemetry_archive_cursor a JOIN iot_devices d USING(sn,product_key)
      WHERE a.sn=$1 FOR UPDATE OF a`, [sn]);
    if (!cursor) return 0;
    let start = cursor.next_hour_at;
    let processed = 0;
    for (; processed < limit && start < completeBefore; processed++) {
      const { rows: [row] } = await q<{hour_at: Date}>(`
        SELECT date_bin(INTERVAL '1 hour',received_at,${HOUR_ORIGIN}) AS hour_at
        FROM iot_messages WHERE sn=$1 AND product_key=$2 AND received_at >= $3 AND received_at < $4
        ORDER BY received_at LIMIT 1`, [sn, cursor.product_key, start, completeBefore]);
      if (!row) break;
      await archiveIotTelemetryHour(q, sn, cursor.product_key, row.hour_at);
      start = new Date(row.hour_at.getTime() + HOUR_MS);
    }
    if (start.getTime() > cursor.next_hour_at.getTime()) {
      await q('UPDATE iot_telemetry_archive_cursor SET next_hour_at=$3 WHERE sn=$1 AND product_key=$2',
        [sn, cursor.product_key, start]);
    }
    return processed;
  });
}

export async function listIotDayArchives(sn: string, productKey: string) {
  const { rows } = await query(`WITH recent AS (
      SELECT *, (hour_at AT TIME ZONE 'Asia/Shanghai')::date AS day
      FROM iot_telemetry_hour_archive WHERE sn=$1 AND product_key=$2 AND hour_at >= NOW() - INTERVAL '365 days'
    ), gaps AS (
      SELECT *, LAG(last_up_at) OVER (PARTITION BY day ORDER BY hour_at) AS previous
      FROM recent WHERE first_up_at IS NOT NULL
    ), daily_gaps AS (
      SELECT day, MAX(GREATEST(max_inner_gap_ms, EXTRACT(epoch FROM first_up_at-previous)*1000))::bigint AS max_gap_ms
      FROM gaps GROUP BY day
    ), connections AS (
      SELECT (event_at AT TIME ZONE 'Asia/Shanghai')::date AS day, COUNT(*) FILTER (WHERE kind='connected')::int AS connect_count
      FROM iot_telemetry_events WHERE sn=$1 AND product_key=$2 AND kind IN ('connected','disconnected')
        AND hour_at >= NOW() - INTERVAL '365 days' GROUP BY day
    )
    SELECT r.day::text, COUNT(*)::int AS archived_hours, SUM(packet_count)::bigint AS packets,
      SUM(upstream_count)::bigint AS upstream, SUM(dense_minutes)::int AS dense_minutes,
      SUM(sparse_minutes)::int AS sparse_minutes, MAX(g.max_gap_ms) AS max_gap_ms, MAX(c.connect_count) AS connect_count
    FROM recent r LEFT JOIN daily_gaps g USING(day) LEFT JOIN connections c USING(day)
    GROUP BY r.day ORDER BY r.day DESC`, [sn, productKey]);
  return rows;
}

export async function listIotArchivedEvents(sn: string, productKey: string, day?: string) {
  const { rows } = await query(`SELECT event_at, kind, side, details FROM iot_telemetry_events
    WHERE sn=$1 AND product_key=$2
      AND ($3::date IS NULL OR (hour_at >= ($3::date::timestamp AT TIME ZONE 'Asia/Shanghai')
        AND hour_at < (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')))
    ORDER BY hour_at DESC,event_at DESC,packet_id DESC LIMIT $4`, [sn, productKey, day ?? null, day ? 200 : 50]);
  return rows;
}

export async function expireIotTelemetryArchive(now = Date.now()) {
  const cutoff = new Date(now - 365 * DAY_MS);
  // Keep an older checksum boundary while it may still guard held originals.
  await query(`DELETE FROM iot_telemetry_hour_archive a WHERE a.hour_at < $1 AND NOT EXISTS (
    SELECT 1 FROM iot_messages m WHERE m.sn=a.sn AND m.product_key=a.product_key
      AND m.received_at >= a.hour_at AND m.received_at < a.hour_at + INTERVAL '1 hour'
  )`, [cutoff]);
  await query('DELETE FROM iot_telemetry_events WHERE hour_at < $1', [cutoff]);
}
