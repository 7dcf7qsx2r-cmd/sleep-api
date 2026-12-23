import { createHash } from 'node:crypto';
import { query, type SqlQuery } from '../db/client.js';
import { config } from '../config.js';

export type RadarVendorType = 'unknown' | 'radar' | 'thin_mattress';
export interface RadarVendorIdentity {
  iot_sn: string;
  device_type: RadarVendorType;
}

export async function resolveRadarVendorIdentity(
  mac: string, serial: string, deviceType: RadarVendorType, q: SqlQuery = query,
): Promise<RadarVendorIdentity | null> {
  async function readIdentity() {
    const { rows } = await q<RadarVendorIdentity>(
      'SELECT iot_sn, device_type FROM radar_vendor_identity WHERE mac = $1', [mac],
    );
    return rows[0] ?? null;
  }
  let identity = await readIdentity();
  if (!identity) {
    for (const sn of new Set([serial, mac])) {
      const { rows } = await q<RadarVendorIdentity>(
        `INSERT INTO radar_vendor_identity (mac, iot_sn, device_type, classified_at)
         VALUES ($1, $2, $3, CASE WHEN $3 = 'unknown' THEN NULL ELSE NOW() END)
         ON CONFLICT DO NOTHING RETURNING iot_sn, device_type`,
        [mac, sn, deviceType],
      );
      identity = rows[0] ?? await readIdentity();
      if (identity) break;
    }
  }
  if (!identity) return null;
  if (deviceType === 'unknown') return identity;
  if (identity.device_type === 'unknown') {
    const { rows } = await q<RadarVendorIdentity>(
      `UPDATE radar_vendor_identity SET device_type = $2, classified_at = NOW()
       WHERE mac = $1 AND device_type = 'unknown' RETURNING iot_sn, device_type`,
      [mac, deviceType],
    );
    identity = rows[0] ?? await readIdentity();
  }
  return identity?.device_type === deviceType ? identity : null;
}

export function normalizeRadarMac(mac: string): string {
  return mac.replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
}

/** No inferred ownership from a matching scan result or device address. */
export async function findRadarBinding(userId: string, mac: string, side = 1, q: SqlQuery = query) {
  const id = normalizeRadarMac(mac);
  if (!/^[0-9A-F]{12}$/.test(id) || (side !== 1 && side !== 2)) return null;
  const { rows } = await q<{ mac: string; radar_number: number; bound_at: Date; br_grant_id: string | null }>(
    `SELECT mac, radar_number, bound_at, br_grant_id FROM radar_authorized_bindings
     WHERE user_id = $1 AND mac = $2 AND radar_number = $3`,
    [userId, id, side],
  );
  return rows[0] ?? null;
}

/** 厂商 radarNumber：1 = 雷达一（默认），2 = 双雷达设备的另一侧 */
export function normalizeRadarNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

export interface RadarRealtimeInput {
  mac: string;
  radarNumber?: number;
  heartRate?: number;
  respiratoryRate?: number;
  isbed?: number;
  signal?: number;
  alarmType?: number;
  online?: number;
  timeStamp?: string;
  raw?: Record<string, unknown>;
}

export interface RadarReportInput {
  sleep_id: string;
  mac: string;
  radar_number?: number;
  inbed_time?: number;
  outbed_time?: number;
  deep_sleeptime?: number;
  light_sleeptime?: number;
  rem_time?: number;
  wake_time?: number;
  sleep_score?: number;
  sdate?: string;
  edate?: string;
  assess_result?: unknown;
  datelist?: unknown;
  heartlist?: unknown;
  resplist?: unknown;
  raw?: Record<string, unknown>;
}

/** #5/#6 This is only a fallback for unzoned timestamps. It confers no device identity or access. */
export function radarVendorUtcOffsetFor(mac: string): string {
  const offsets = config.radarVendorDeviceUtcOffsets;
  if (!offsets.size) return config.radarVendorUtcOffset;
  const normalized = normalizeRadarMac(mac);
  if (!/^[0-9A-F]{12}$/.test(normalized)) return config.radarVendorUtcOffset;
  const digest = createHash('sha256').update(normalized, 'utf8').digest('hex');
  return offsets.get(digest) ?? config.radarVendorUtcOffset;
}

export function parseRadarTimestamp(value?: string, legacyOffset = config.radarVendorUtcOffset, now = Date.now()): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})?$/.exec(value?.trim() ?? '');
  if (!match) return null;
  const [, ys, ms, ds, hs, mins, ss, fraction, offset] = match;
  const [y, m, d, h, minute, s] = [ys, ms, ds, hs, mins, ss].map(Number);
  if (y! < 1970 || h! > 23 || minute! > 59 || s! > 59) return null;
  const civil = new Date(Date.UTC(y!, m! - 1, d!));
  if (civil.getUTCFullYear() !== y || civil.getUTCMonth() + 1 !== m || civil.getUTCDate() !== d) return null;
  const zone = offset ?? legacyOffset;
  if (!/^(Z|[+-](?:0\d|1[0-3]):?[0-5]\d|[+-]14:?00)$/.test(zone)) return null;
  const parsed = new Date(`${ys}-${ms}-${ds}T${hs}:${mins}:${ss}${fraction ?? ''}${zone}`);
  return Number.isFinite(parsed.getTime()) && parsed.getTime() <= now + 5 * 60_000 ? parsed : null;
}

/** The acceptance CTE is shared by latest, aggregates, and the caller's mirror work (constraints #1, #3, #5). */
export async function ingestRadarRealtime<T extends RadarRealtimeInput>(items: T[], receivedAt = new Date()): Promise<T[]> {
  const accepted: T[] = [];
  for (const item of items) {
    const mac = normalizeRadarMac(item.mac);
    if (!/^[0-9A-F]{12}$/.test(mac)) continue;
    const side = item.radarNumber ?? 1;
    if (side !== 1 && side !== 2) continue;
    const sourceAt = parseRadarTimestamp(item.timeStamp, radarVendorUtcOffsetFor(mac));

    const bucket = sourceAt && new Date(Math.floor(sourceAt.getTime() / RADAR_SERIES_BUCKET_MS) * RADAR_SERIES_BUCKET_MS);
    const bed = radarBedState(item.isbed);
    const hr = bed === 'in' && item.heartRate && item.heartRate > 0 ? item.heartRate : null;
    const rr = bed === 'in' && item.respiratoryRate && item.respiratoryRate > 0 ? item.respiratoryRate : null;
    const { rows } = await query<{ accepted: boolean }>(
      `WITH fingerprint AS (
         SELECT md5(jsonb_build_array($3::int, $4::int, $5::int, $6::int, $7::int, $8::int,
           $10::jsonb - ARRAY['mac','sn','radarNumber','timeStamp']::text[])::text) AS value
       ), claimed AS (
         INSERT INTO radar_realtime_dedupe (mac, radar_number, source_at, fingerprint)
         SELECT $1, $2, $9::timestamptz, value FROM fingerprint WHERE $9 IS NOT NULL
         ON CONFLICT DO NOTHING RETURNING 1
       ), fresh AS (
         SELECT 1 FROM claimed UNION ALL SELECT 1 WHERE $9 IS NULL
       ), br_replay AS (
         -- BR #4: a retry can commit before the original request finishes.
         -- Move receipt times back only. Never recount or republish a duplicate.
         SELECT LEAST($20::timestamptz,statement_timestamp()) AS received_at
         WHERE NOT EXISTS (SELECT 1 FROM fresh)
           AND (EXISTS (SELECT 1 FROM radar_authorized_bindings WHERE mac=$1 AND radar_number=$2 AND is_br)
             OR EXISTS (SELECT 1 FROM radar_br_activations WHERE mac=$1 AND radar_number=$2 AND code_digest IS NOT NULL))
       ), replay_latest AS (
         UPDATE radar_realtime_latest r SET updated_at = b.received_at FROM br_replay b
         WHERE r.mac=$1 AND r.radar_number=$2 AND r.time_stamp=$9 AND r.updated_at > b.received_at
       ), replay_series AS (
         UPDATE radar_realtime_series r SET first_received_at = b.received_at FROM br_replay b
         WHERE r.mac=$1 AND r.radar_number=$2 AND r.bucket_at=$11 AND r.first_received_at > b.received_at
       ), latest AS (
        INSERT INTO radar_realtime_latest (
        mac, radar_number, heart_rate, respiratory_rate, isbed, signal, alarm_type, online, time_stamp, raw_json, updated_at
      ) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,LEAST($20::timestamptz,statement_timestamp()) FROM fresh
      ON CONFLICT (mac, radar_number) DO UPDATE SET
        heart_rate = EXCLUDED.heart_rate,
        respiratory_rate = EXCLUDED.respiratory_rate,
        isbed = EXCLUDED.isbed,
        signal = EXCLUDED.signal,
        alarm_type = EXCLUDED.alarm_type,
        online = EXCLUDED.online,
        time_stamp = EXCLUDED.time_stamp,
        raw_json = EXCLUDED.raw_json,
        updated_at = EXCLUDED.updated_at
      WHERE EXCLUDED.time_stamp IS NOT NULL
        AND (radar_realtime_latest.time_stamp IS NULL OR EXCLUDED.time_stamp > radar_realtime_latest.time_stamp)
       ), series AS (
        INSERT INTO radar_realtime_series (
          mac, radar_number, bucket_at, samples, in_bed_samples, unknown_samples,
          hr_n, hr_sum, hr_sq, rr_n, rr_sum, rr_sq, first_received_at
        ) SELECT $1, $2, $11::timestamptz, 1, $12, $13, $14, $15, $16, $17, $18, $19,
                 LEAST($20::timestamptz,statement_timestamp())
          FROM fresh WHERE $11 IS NOT NULL
        ON CONFLICT (mac, radar_number, bucket_at) DO UPDATE SET
          first_received_at = CASE WHEN radar_realtime_series.first_received_at IS NULL THEN NULL
            ELSE LEAST(radar_realtime_series.first_received_at, EXCLUDED.first_received_at) END,
          samples = radar_realtime_series.samples + 1,
          in_bed_samples = radar_realtime_series.in_bed_samples + EXCLUDED.in_bed_samples,
          unknown_samples = radar_realtime_series.unknown_samples + EXCLUDED.unknown_samples,
          hr_n = radar_realtime_series.hr_n + EXCLUDED.hr_n,
          hr_sum = radar_realtime_series.hr_sum + EXCLUDED.hr_sum,
          hr_sq = radar_realtime_series.hr_sq + EXCLUDED.hr_sq,
          rr_n = radar_realtime_series.rr_n + EXCLUDED.rr_n,
          rr_sum = radar_realtime_series.rr_sum + EXCLUDED.rr_sum,
          rr_sq = radar_realtime_series.rr_sq + EXCLUDED.rr_sq
       )
       SELECT EXISTS(SELECT 1 FROM fresh) AS accepted`,
      [
        mac,
        side,
        item.heartRate ?? null,
        item.respiratoryRate ?? null,
        item.isbed ?? null,
        item.signal ?? null,
        item.alarmType ?? null,
        item.online ?? null,
        sourceAt,
        JSON.stringify(item.raw ?? {}),
        bucket,
        bed === 'in' ? 1 : 0, bed === 'unknown' ? 1 : 0,
        hr == null ? 0 : 1, hr ?? 0, hr == null ? 0 : hr * hr,
        rr == null ? 0 : 1, rr ?? 0, rr == null ? 0 : rr * rr, receivedAt,
      ],
    );
    if (rows[0]?.accepted) accepted.push(item);
  }
  return accepted;
}

export async function upsertRealtime(items: RadarRealtimeInput[]): Promise<number> {
  return (await ingestRadarRealtime(items)).length;
}

export const RADAR_SERIES_BUCKET_MS = 30_000;
export const RADAR_SERIES_TTL_DAYS = 3;
export const RADAR_FEATURE_RETENTION_DAYS = 90;

/** isbed：1 有人、0 无人；11 分析中、21 设备异常记为未知。 */
function radarBedState(isbed: number | undefined): 'in' | 'out' | 'unknown' {
  if (isbed === 1) return 'in';
  if (isbed === 0) return 'out';
  return 'unknown';
}

export interface RadarSeriesEpoch {
  startMs: number;
  inBed: boolean | null;
  hrMean: number | null;
  hrStd: number | null;
  rrMean: number | null;
  rrStd: number | null;
}

function meanStd(n: number, sum: number, sq: number): { mean: number | null; std: number | null } {
  if (n <= 0) return { mean: null, std: null };
  const mean = sum / n;
  const variance = n > 1 ? Math.max(0, sq / n - mean * mean) : 0;
  return { mean, std: n > 1 ? Math.sqrt(variance) : null };
}

export async function listRealtimeSeries(
  mac: string, fromMs: number, toMs: number, radarNumber?: number, q: SqlQuery = query, receivedSince?: Date,
): Promise<RadarSeriesEpoch[]> {
  const { rows } = await q<{
    bucket_at: Date | string;
    samples: number;
    in_bed_samples: number;
    unknown_samples: number;
    hr_n: number; hr_sum: number; hr_sq: number;
    rr_n: number; rr_sum: number; rr_sq: number;
  }>(
    `SELECT bucket_at, samples, in_bed_samples, unknown_samples, hr_n, hr_sum, hr_sq, rr_n, rr_sum, rr_sq
     FROM radar_realtime_series
     WHERE mac = $1 AND ($4::int IS NULL OR radar_number = $4) AND bucket_at >= $2 AND bucket_at < $3
       AND ($5::timestamptz IS NULL OR first_received_at >= $5)
     ORDER BY bucket_at ASC`,
    [normalizeRadarMac(mac), new Date(fromMs), new Date(toMs), radarNumber ?? null, receivedSince ?? null],
  );
  return rows.map((r) => {
    const samples = Number(r.samples);
    const known = samples - Number(r.unknown_samples);
    const hr = meanStd(Number(r.hr_n), Number(r.hr_sum), Number(r.hr_sq));
    const rr = meanStd(Number(r.rr_n), Number(r.rr_sum), Number(r.rr_sq));
    return {
      startMs: new Date(r.bucket_at).getTime(),
      inBed: known <= 0 ? null : Number(r.in_bed_samples) / known >= 0.8,
      hrMean: hr.mean,
      hrStd: hr.std,
      rrMean: rr.mean,
      rrStd: rr.std,
    };
  });
}

export async function purgeExpiredRadarSeries(): Promise<number> {
  await query(
    `DELETE FROM radar_realtime_dedupe WHERE seen_at < NOW() - ($1::text || ' days')::interval`,
    [String(RADAR_SERIES_TTL_DAYS)],
  );
  await query(
    `DELETE FROM radar_report_dedupe WHERE seen_at < NOW() - ($1::text || ' days')::interval`,
    [String(RADAR_SERIES_TTL_DAYS)],
  );
  const res = await query(
    `DELETE FROM radar_realtime_series WHERE bucket_at < NOW() - ($1::text || ' days')::interval`,
    [String(RADAR_FEATURE_RETENTION_DAYS)],
  );
  return res.rowCount ?? 0;
}

export async function ingestRadarReports<T extends RadarReportInput>(items: T[], receivedAt = new Date()): Promise<T[]> {
  const accepted: T[] = [];
  for (const item of items) {
    const mac = normalizeRadarMac(item.mac);
    const side = item.radar_number ?? 1;
    if (!/^[0-9A-F]{12}$/.test(mac) || (side !== 1 && side !== 2) || !item.sleep_id) continue;
    const offset = radarVendorUtcOffsetFor(mac);

    // A previously accepted version can arrive after a correction. Skip that replay during the retry window (constraint #5).
    // BR #4: use HTTP receipt time for a BR side, including a redemption still
    // in flight. Plain radar reports keep their database insertion timestamp.
    // A delayed duplicate may move first receipt earlier without replacing a
    // correction or counting the duplicate as another MQTT publication.
    const result = await query(
      `WITH br_receipt AS (
        SELECT LEAST($18::timestamptz,statement_timestamp()) AS received_at
        WHERE EXISTS (SELECT 1 FROM radar_authorized_bindings WHERE mac=$2 AND radar_number=$17 AND is_br)
           OR EXISTS (SELECT 1 FROM radar_br_activations WHERE mac=$2 AND radar_number=$17 AND code_digest IS NOT NULL)
      ), claimed AS (
        INSERT INTO radar_report_dedupe (mac, radar_number, sleep_id, fingerprint)
        SELECT $2, $17, $1, md5(jsonb_build_array($3::int,$4::int,$5::int,$6::int,$7::int,$8::int,$9::int,
          extract(epoch FROM $10::timestamptz), extract(epoch FROM $11::timestamptz),
          $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb,
          $16::jsonb - ARRAY['mac','sn','radar_number','sleep_id','sdate','edate']::text[])::text)
        ON CONFLICT DO NOTHING RETURNING 1
      ), replay AS (
        UPDATE radar_sleep_reports r SET created_at = b.received_at FROM br_receipt b
        WHERE r.mac=$2 AND r.radar_number=$17 AND r.sleep_id=$1 AND r.created_at > b.received_at
          AND NOT EXISTS (SELECT 1 FROM claimed)
      )
      INSERT INTO radar_sleep_reports (
        sleep_id, mac, inbed_time, outbed_time, deep_sleeptime, light_sleeptime, rem_time, wake_time,
        sleep_score, sdate, edate, assess_json, heartlist_json, resplist_json, datelist_json, raw_json,
        radar_number, created_at
      ) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
               COALESCE((SELECT received_at FROM br_receipt), NOW()) FROM claimed
      ON CONFLICT (mac, radar_number, sleep_id) DO UPDATE SET
        created_at = LEAST(radar_sleep_reports.created_at, EXCLUDED.created_at),
        inbed_time = EXCLUDED.inbed_time,
        outbed_time = EXCLUDED.outbed_time,
        deep_sleeptime = EXCLUDED.deep_sleeptime,
        light_sleeptime = EXCLUDED.light_sleeptime,
        rem_time = EXCLUDED.rem_time,
        wake_time = EXCLUDED.wake_time,
        sleep_score = EXCLUDED.sleep_score,
        sdate = EXCLUDED.sdate,
        edate = EXCLUDED.edate,
        assess_json = EXCLUDED.assess_json,
        heartlist_json = EXCLUDED.heartlist_json,
        resplist_json = EXCLUDED.resplist_json,
        datelist_json = EXCLUDED.datelist_json,
        raw_json = EXCLUDED.raw_json
      WHERE EXCLUDED.created_at < radar_sleep_reports.created_at
         OR (radar_sleep_reports.inbed_time, radar_sleep_reports.outbed_time,
        radar_sleep_reports.deep_sleeptime, radar_sleep_reports.light_sleeptime, radar_sleep_reports.rem_time,
        radar_sleep_reports.wake_time, radar_sleep_reports.sleep_score, radar_sleep_reports.sdate, radar_sleep_reports.edate,
        radar_sleep_reports.assess_json, radar_sleep_reports.heartlist_json, radar_sleep_reports.resplist_json,
        radar_sleep_reports.datelist_json, radar_sleep_reports.raw_json)
      IS DISTINCT FROM (EXCLUDED.inbed_time, EXCLUDED.outbed_time, EXCLUDED.deep_sleeptime, EXCLUDED.light_sleeptime,
        EXCLUDED.rem_time, EXCLUDED.wake_time, EXCLUDED.sleep_score, EXCLUDED.sdate, EXCLUDED.edate,
        EXCLUDED.assess_json, EXCLUDED.heartlist_json, EXCLUDED.resplist_json, EXCLUDED.datelist_json, EXCLUDED.raw_json)`,
      [
        item.sleep_id,
        mac,
        item.inbed_time ?? null,
        item.outbed_time ?? null,
        item.deep_sleeptime ?? null,
        item.light_sleeptime ?? null,
        item.rem_time ?? null,
        item.wake_time ?? null,
        item.sleep_score ?? null,
        parseRadarTimestamp(item.sdate, offset),
        parseRadarTimestamp(item.edate, offset),
        JSON.stringify(item.assess_result ?? null),
        JSON.stringify(item.heartlist ?? null),
        JSON.stringify(item.resplist ?? null),
        JSON.stringify(item.datelist ?? null),
        JSON.stringify(item.raw ?? {}),
        side,
        receivedAt,
      ],
    );
    if (result.rowCount) accepted.push(item);
  }
  return accepted;
}

export async function upsertReports(items: RadarReportInput[]): Promise<number> {
  return (await ingestRadarReports(items)).length;
}

interface RealtimeRow {
  mac: string;
  radar_number: number;
  heart_rate: number | null;
  respiratory_rate: number | null;
  isbed: number | null;
  signal: number | null;
  alarm_type: number | null;
  online: number | null;
  time_stamp: Date | null;
  raw_json: Record<string, unknown> | null;
  updated_at: Date;
}

function rawNumber(raw: Record<string, unknown> | null, key: string): number | undefined {
  const value = raw?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function serializeRealtime(row: RealtimeRow) {
  return {
    mac: row.mac,
    radarNumber: Number(row.radar_number),
    deviceModel: rawNumber(row.raw_json, 'deviceModel'),
    heartRate: row.heart_rate ?? undefined,
    respiratoryRate: row.respiratory_rate ?? undefined,
    turn: rawNumber(row.raw_json, 'turn'),
    isbed: row.isbed ?? undefined,
    signal: row.signal ?? undefined,
    alarmType: row.alarm_type ?? undefined,
    online: row.online ?? undefined,
    timeStamp: row.time_stamp?.toISOString() ?? row.updated_at.toISOString(),
  };
}

/**
 * 最新实时数据。指定 radarNumber 时只返回那一侧；
 * 否则返回雷达一（没有则取最近更新的一侧），并在 radars 里附上所有侧。
 */
export async function getLatestRealtime(mac: string, radarNumber?: number, boundAt?: Date) {
  const norm = normalizeRadarMac(mac);
  const { rows } = await query<RealtimeRow>(
    `SELECT mac, radar_number, heart_rate, respiratory_rate, isbed, signal, alarm_type, online,
            time_stamp, raw_json, updated_at
     FROM radar_realtime_latest
     WHERE mac = $1 AND ($2::int IS NULL OR radar_number = $2)
       AND ($3::timestamptz IS NULL OR (time_stamp >= $3 AND updated_at >= $3))
     ORDER BY radar_number ASC`,
    [norm, radarNumber ?? null, boundAt ?? null],
  );
  if (!rows.length) return null;
  const radars = rows.map(serializeRealtime);
  const primary = radars.find((r) => r.radarNumber === 1)
    ?? [...rows].sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime()).map(serializeRealtime)[0]!;
  return { ...primary, radars };
}

export async function getSleepReport(mac: string, date?: string, radarNumber?: number, boundAt?: Date) {
  const norm = normalizeRadarMac(mac);
  let sql = `SELECT sleep_id, mac, radar_number, inbed_time, outbed_time, deep_sleeptime, light_sleeptime, rem_time,
                    wake_time, sleep_score, sdate, edate, assess_json, heartlist_json, resplist_json, datelist_json,
                    created_at
             FROM radar_sleep_reports WHERE mac = $1 AND ($2::int IS NULL OR radar_number = $2)
               AND ($3::timestamptz IS NULL OR (sdate >= $3 AND edate >= sdate AND created_at >= $3))`;
  const params: unknown[] = [norm, radarNumber ?? null, boundAt ?? null];

  if (date) {
    sql += ` AND (edate AT TIME ZONE 'Asia/Shanghai')::date = $4::date`;
    params.push(date);
  }
  sql += ` ORDER BY edate DESC NULLS LAST, sdate DESC NULLS LAST, created_at DESC LIMIT 1`;

  const { rows } = await query<{
    sleep_id: string;
    mac: string;
    radar_number: number;
    inbed_time: number | null;
    outbed_time: number | null;
    deep_sleeptime: number | null;
    light_sleeptime: number | null;
    rem_time: number | null;
    wake_time: number | null;
    sleep_score: number | null;
    sdate: Date | null;
    edate: Date | null;
    assess_json: unknown;
    heartlist_json: unknown;
    resplist_json: unknown;
    datelist_json: unknown;
  }>(sql, params);

  const row = rows[0];
  if (!row) return null;

  return {
    sleep_id: row.sleep_id,
    mac: row.mac,
    radar_number: Number(row.radar_number),
    inbed_time: row.inbed_time ?? 0,
    outbed_time: row.outbed_time ?? 0,
    deep_sleeptime: row.deep_sleeptime ?? 0,
    light_sleeptime: row.light_sleeptime ?? 0,
    rem_time: row.rem_time ?? 0,
    wake_time: row.wake_time ?? 0,
    sleep_score: row.sleep_score ?? 0,
    sdate: row.sdate?.toISOString(),
    edate: row.edate?.toISOString(),
    assess_result: row.assess_json ?? undefined,
    heartlist: row.heartlist_json ?? undefined,
    resplist: row.resplist_json ?? undefined,
    datelist: row.datelist_json ?? undefined,
  };
}

export async function listSleepReports(mac: string, days = 7, radarNumber?: number, boundAt?: Date) {
  const norm = normalizeRadarMac(mac);
  const clampedDays = Math.min(Math.max(Math.floor(days), 1), 90);

  const { rows } = await query<{
    sleep_id: string;
    mac: string;
    radar_number: number;
    inbed_time: number | null;
    deep_sleeptime: number | null;
    light_sleeptime: number | null;
    rem_time: number | null;
    wake_time: number | null;
    sleep_score: number | null;
    sdate: Date | null;
    edate: Date | null;
    assess_json: unknown;
    heartlist_json: unknown;
    resplist_json: unknown;
    datelist_json: unknown;
  }>(
    `SELECT sleep_id, mac, radar_number, inbed_time, deep_sleeptime, light_sleeptime, rem_time, wake_time,
            sleep_score, sdate, edate, assess_json, heartlist_json, resplist_json, datelist_json
     FROM radar_sleep_reports
     WHERE mac = $1
       AND ($3::int IS NULL OR radar_number = $3)
       AND ($4::timestamptz IS NULL OR (sdate >= $4 AND edate >= sdate AND created_at >= $4))
       AND COALESCE(sdate, created_at) >= NOW() - ($2::text || ' days')::interval
     ORDER BY COALESCE(sdate, created_at) ASC`,
    [norm, String(clampedDays), radarNumber ?? null, boundAt ?? null],
  );

  return rows.map((row) => ({
    sleep_id: row.sleep_id,
    mac: row.mac,
    radar_number: Number(row.radar_number),
    inbed_time: row.inbed_time ?? 0,
    deep_sleeptime: row.deep_sleeptime ?? 0,
    light_sleeptime: row.light_sleeptime ?? 0,
    rem_time: row.rem_time ?? 0,
    wake_time: row.wake_time ?? 0,
    sleep_score: row.sleep_score ?? 0,
    sdate: row.sdate?.toISOString(),
    edate: row.edate?.toISOString(),
    assess_result: row.assess_json ?? undefined,
    heartlist: row.heartlist_json ?? undefined,
    resplist: row.resplist_json ?? undefined,
    datelist: row.datelist_json ?? undefined,
  }));
}

export async function listOwnedRadarDevices(userId: string) {
  const { rows } = await query<{ mac: string; radar_number: number; is_br: boolean; online: number | null; time_stamp: Date | null }>(
    `SELECT b.mac, b.radar_number, b.is_br, r.online, r.time_stamp FROM radar_authorized_bindings b
     LEFT JOIN radar_realtime_latest r ON r.mac = b.mac AND r.radar_number = b.radar_number
       AND r.updated_at >= b.bound_at AND r.time_stamp >= b.bound_at
     WHERE b.user_id = $1 ORDER BY b.mac, b.radar_number`,
    [userId],
  );
  return rows.map((r) => ({
    mac: r.mac, radarNumber: r.radar_number, adapterId: r.is_br ? 'br-mattress' : 'radar-bio',
    alias: `${r.is_br ? '小眠智能床垫-薄' : '生物雷达'} ${r.mac.slice(-4)}`,
    online: (r.online === 1 || r.online === 2) && r.time_stamp != null &&
      Date.now() - r.time_stamp.getTime() >= 0 && Date.now() - r.time_stamp.getTime() < 180_000,
  }));
}

export async function listKnownDevices(): Promise<Array<{ mac: string; alias?: string; online?: boolean }>> {
  const { rows } = await query<{ mac: string; online: number | null; updated_at: Date }>(
    `SELECT mac, MAX(online) AS online, MAX(updated_at) AS updated_at
     FROM radar_realtime_latest GROUP BY mac ORDER BY MAX(updated_at) DESC`,
  );
  return rows.map((r) => ({
    mac: r.mac,
    alias: `生物雷达 ${r.mac.slice(-4)}`,
    online: r.online !== 0,
  }));
}
