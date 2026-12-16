import { query } from '../db/client.js';
import { IotBindError, isValidIotSn, normalizeIotSn, requireOwnedIotBinding, withIotBindingLock } from './iot.js';
import {
  EPOCH_MS,
  IOT_SLEEP_TTL_DAYS,
  PILLOW_PRODUCT_KEY,
  QUALITY_MIN_SAMPLES,
  RESP_WINDOW_MS,
  SLEEP_PRODUCT_KEYS,
  aggregatePillowEpoch,
  calibrationFor,
  epochIsClosed,
  epochStartMs,
  extractReport,
  extractTick,
  isSleepProductKey,
  type SleepEpoch,
  type SleepProductKey,
  type SleepReportOverlay,
  type PillowTick,
  windowTicksFor,
} from './iotSleepEpochMath.js';
import {
  classifyPillowNight,
  estimatePillowSleep,
  IOT_SLEEP_ALGORITHM_VERSION,
  type EpochStage,
  type EpochStagePoint,
  type PillowSleepEstimate,
} from './iotSleepEstimate.js';
import { computeSleepDepthSeries } from './iotSleepDepth.js';
import { addCivilDays, sleepDisplayNightDate, sleepNightDate, toDateOnly } from '../utils/civilDate.js';

const CATCHUP_BATCH = 5_000;
const CATCHUP_MAX_BATCHES = 8;
/** 呼吸提取需要 epoch 前 120s 的尾随窗口，再留 30s 余量 */
const LOOKBACK_MS = RESP_WINDOW_MS + EPOCH_MS;
const RAW_RECOMPUTE_INTERVAL = `${IOT_SLEEP_TTL_DAYS} days`;
const DAY_MS = 24 * 60 * 60 * 1000;
const CLEANUP_NIGHT_BATCH = 16;
const CLEANUP_REPORT_BATCH = 256;
const CLEANUP_IDLE_MS = 60 * 60 * 1000;
const FEATURE_INPUT_LOOKBACK_MS = RESP_WINDOW_MS - EPOCH_MS;

let catchUpRunning = false;
let nextCleanupAtMs = 0;

interface FeatureWindow {
  firstMs: number;
  endMs: number;
  count: number;
}

export interface SleepEpochRow extends SleepEpoch {
  sn: string;
  productKey: string;
}

export interface PillowSleepSession extends PillowSleepEstimate {
  sn: string;
  productKey: string;
  computedAt: string;
  featureWindow?: FeatureWindow;
}

function receivedAtMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function messageId(value: string | number | bigint): number {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number') return value;
  return Number.parseInt(value, 10);
}

function mapEpochRow(row: {
  sn: string;
  epoch_start: Date | string;
  product_key: string;
  night_date: Date | string;
  sample_count: number;
  in_bed_ratio: number;
  hr_mean: number | null;
  hr_min: number | null;
  hr_std: number | null;
  br_mean: number | null;
  br_std: number | null;
  p_mean: number | null;
  motion: number;
  snore_count: number | null;
  snore_db_max: number | null;
  moving_flag: number;
  quality: string;
  resp_rate?: number | null;
  resp_prom?: number | null;
  resp_amp?: number | null;
  actuating?: number | null;
  p_left?: number | null;
  p_right?: number | null;
}): SleepEpochRow {
  const epochStartMs = receivedAtMs(row.epoch_start);
  return {
    sn: row.sn,
    productKey: row.product_key,
    epochStartMs,
    nightDate: toDateOnly(row.night_date) ?? '',
    sampleCount: Number(row.sample_count),
    inBedRatio: Number(row.in_bed_ratio),
    hrMean: row.hr_mean == null ? null : Number(row.hr_mean),
    hrMin: row.hr_min == null ? null : Number(row.hr_min),
    hrStd: row.hr_std == null ? null : Number(row.hr_std),
    brMean: row.br_mean == null ? null : Number(row.br_mean),
    brStd: row.br_std == null ? null : Number(row.br_std),
    pMean: row.p_mean == null ? null : Number(row.p_mean),
    motion: Number(row.motion),
    snoreCount: row.snore_count == null ? null : Number(row.snore_count),
    snoreDbMax: row.snore_db_max == null ? null : Number(row.snore_db_max),
    movingFlag: Number(row.moving_flag) ? 1 : 0,
    quality: row.quality === 'low' ? 'low' : 'ok',
    respRate: nullableNumber(row.resp_rate),
    respProm: nullableNumber(row.resp_prom),
    respAmp: nullableNumber(row.resp_amp),
    actuating: Number(row.actuating) ? 1 : 0,
    pLeft: nullableNumber(row.p_left),
    pRight: nullableNumber(row.p_right),
  };
}

function nullableNumber(value: number | null | undefined): number | null {
  return value == null ? null : Number(value);
}

interface SleepDevice {
  sn: string;
  productKey: SleepProductKey;
}

async function listSleepDevices(): Promise<SleepDevice[]> {
  const { rows } = await query<{ sn: string; product_key: string }>(
    `SELECT d.sn, d.product_key
       FROM iot_devices d
      WHERE d.product_key = ANY($1)
     UNION
     SELECT c.sn, COALESCE(d.product_key, $2) AS product_key
       FROM iot_sleep_epoch_cursor c
       LEFT JOIN iot_devices d ON d.sn = c.sn`,
    [SLEEP_PRODUCT_KEYS as unknown as string[], PILLOW_PRODUCT_KEY],
  );
  const map = new Map<string, SleepProductKey>();
  for (const row of rows) {
    const pk = isSleepProductKey(row.product_key) ? row.product_key : PILLOW_PRODUCT_KEY;
    // iot_devices 的真实 productKey 优先于游标兜底
    if (!map.has(row.sn) || isSleepProductKey(row.product_key)) map.set(row.sn, pk);
  }
  return [...map.entries()].map(([sn, productKey]) => ({ sn, productKey }));
}

async function resolveProductKey(sn: string): Promise<SleepProductKey> {
  const { rows } = await query<{ product_key: string }>(
    `SELECT product_key FROM iot_devices WHERE sn = $1`,
    [sn],
  );
  if (isSleepProductKey(rows[0]?.product_key)) return rows[0]!.product_key as SleepProductKey;
  const { rows: er } = await query<{ product_key: string }>(
    `SELECT product_key FROM iot_sleep_epochs WHERE sn = $1 LIMIT 1`,
    [sn],
  );
  if (isSleepProductKey(er[0]?.product_key)) return er[0]!.product_key as SleepProductKey;
  return PILLOW_PRODUCT_KEY;
}

async function cursorFor(sn: string): Promise<number> {
  const { rows } = await query<{ last_message_id: string | number | bigint }>(
    `SELECT last_message_id FROM iot_sleep_epoch_cursor WHERE sn = $1`,
    [sn],
  );
  if (!rows[0]) return 0;
  const id = messageId(rows[0].last_message_id);
  return Number.isFinite(id) ? id : 0;
}

async function saveCursor(sn: string, lastMessageId: number): Promise<void> {
  await query(
    `INSERT INTO iot_sleep_epoch_cursor (sn, last_message_id, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (sn) DO UPDATE SET
       last_message_id = EXCLUDED.last_message_id,
       updated_at = NOW()`,
    [sn, lastMessageId],
  );
}

async function loadWindowMessages(
  sn: string,
  productKey: SleepProductKey,
  fromMs: number,
  toMs: number,
): Promise<Array<{
  id: string | number | bigint;
  topic: string;
  raw_json: unknown;
  received_at: Date | string;
}>> {
  const { rows } = await query<{
    id: string | number | bigint;
    topic: string;
    raw_json: unknown;
    received_at: Date | string;
  }>(
    `SELECT id, topic, raw_json, received_at
     FROM iot_messages
     WHERE sn = $1
       AND product_key = $2
       AND received_at >= $3::timestamptz
       AND received_at < $4::timestamptz
     ORDER BY received_at ASC, id ASC`,
    [sn, productKey, new Date(fromMs).toISOString(), new Date(toMs).toISOString()],
  );
  return rows;
}

async function upsertEpoch(sn: string, productKey: SleepProductKey, epoch: SleepEpoch): Promise<void> {
  await query(
    `INSERT INTO iot_sleep_epochs (
       sn, epoch_start, product_key, night_date, sample_count, in_bed_ratio,
       hr_mean, hr_min, hr_std, br_mean, br_std, p_mean, motion,
       snore_count, snore_db_max, moving_flag, quality,
       resp_rate, resp_prom, resp_amp, actuating, p_left, p_right
     ) VALUES (
       $1, $2::timestamptz, $3, $4::date, $5, $6,
       $7, $8, $9, $10, $11, $12, $13,
       $14, $15, $16, $17,
       $18, $19, $20, $21, $22, $23
     )
     ON CONFLICT (sn, epoch_start) DO UPDATE SET
       sample_count = EXCLUDED.sample_count,
       in_bed_ratio = EXCLUDED.in_bed_ratio,
       hr_mean = EXCLUDED.hr_mean,
       hr_min = EXCLUDED.hr_min,
       hr_std = EXCLUDED.hr_std,
       br_mean = EXCLUDED.br_mean,
       br_std = EXCLUDED.br_std,
       p_mean = EXCLUDED.p_mean,
       motion = EXCLUDED.motion,
       snore_count = EXCLUDED.snore_count,
       snore_db_max = EXCLUDED.snore_db_max,
       moving_flag = EXCLUDED.moving_flag,
       quality = EXCLUDED.quality,
       resp_rate = EXCLUDED.resp_rate,
       resp_prom = EXCLUDED.resp_prom,
       resp_amp = EXCLUDED.resp_amp,
       actuating = EXCLUDED.actuating,
       p_left = EXCLUDED.p_left,
       p_right = EXCLUDED.p_right`,
    [
      sn,
      new Date(epoch.epochStartMs).toISOString(),
      productKey,
      epoch.nightDate,
      epoch.sampleCount,
      epoch.inBedRatio,
      epoch.hrMean,
      epoch.hrMin,
      epoch.hrStd,
      epoch.brMean,
      epoch.brStd,
      epoch.pMean,
      epoch.motion,
      epoch.snoreCount,
      epoch.snoreDbMax,
      epoch.movingFlag,
      epoch.quality,
      epoch.respRate ?? null,
      epoch.respProm ?? null,
      epoch.respAmp ?? null,
      epoch.actuating ?? 0,
      epoch.pLeft ?? null,
      epoch.pRight ?? null,
    ],
  );
}

async function upsertSession(
  sn: string,
  productKey: SleepProductKey,
  estimate: PillowSleepSession,
): Promise<void> {
  await query(
    `INSERT INTO iot_sleep_sessions (
       sn, night_date, product_key, sleep_start, sleep_end,
       duration_minutes, deep_minutes, light_minutes, rem_minutes, awake_minutes,
       awakenings, avg_heart_rate, avg_breath_rate, confidence, source, computed_at, evidence_json
     ) VALUES (
       $1, $2::date, $3, $4::timestamptz, $5::timestamptz,
       $6, $7, $8, $9, $10,
       $11, $12, $13, $14, $15, NOW(), $16::jsonb
     )
     ON CONFLICT (sn, night_date) DO UPDATE SET
       sleep_start = EXCLUDED.sleep_start,
       sleep_end = EXCLUDED.sleep_end,
       duration_minutes = EXCLUDED.duration_minutes,
       deep_minutes = EXCLUDED.deep_minutes,
       light_minutes = EXCLUDED.light_minutes,
       rem_minutes = EXCLUDED.rem_minutes,
       awake_minutes = EXCLUDED.awake_minutes,
       awakenings = EXCLUDED.awakenings,
       avg_heart_rate = EXCLUDED.avg_heart_rate,
       avg_breath_rate = EXCLUDED.avg_breath_rate,
       confidence = EXCLUDED.confidence,
       source = EXCLUDED.source,
       evidence_json = EXCLUDED.evidence_json,
       computed_at = NOW()
     WHERE iot_sleep_sessions.evidence_json->'featureWindow' IS NULL
        OR ((EXCLUDED.evidence_json #>> '{featureWindow,firstMs}')::bigint <= (iot_sleep_sessions.evidence_json #>> '{featureWindow,firstMs}')::bigint
        AND (EXCLUDED.evidence_json #>> '{featureWindow,endMs}')::bigint >= (iot_sleep_sessions.evidence_json #>> '{featureWindow,endMs}')::bigint
        AND (EXCLUDED.evidence_json #>> '{featureWindow,count}')::int >= (iot_sleep_sessions.evidence_json #>> '{featureWindow,count}')::int)`,
    [
      sn,
      estimate.nightDate,
      productKey,
      estimate.sleepStart,
      estimate.sleepEnd,
      estimate.durationMinutes,
      estimate.deepMinutes,
      estimate.lightMinutes,
      estimate.remMinutes,
      estimate.awakeMinutes,
      estimate.awakenings,
      estimate.avgHeartRate,
      estimate.avgBreathRate,
      estimate.confidence,
      estimate.source,
      JSON.stringify({ ...sleepEvidence(estimate), featureWindow: estimate.featureWindow }),
    ],
  );
}

export async function recomputePillowNight(
  sn: string,
  nightDate: string,
  productKey?: SleepProductKey,
): Promise<PillowSleepEstimate> {
  const { result, recomputed } = await computeAvailableSession(sn, nightDate, await getSleepSession(sn, nightDate), productKey);
  if (recomputed) await upsertSession(sn, result.source, result);
  return result;
}

function featureWindow(rows: SleepEpochRow[]): FeatureWindow | undefined {
  if (!rows.length) return undefined;
  return { firstMs: rows[0]!.epochStartMs, endMs: rows[rows.length - 1]!.epochStartMs + EPOCH_MS, count: rows.length };
}

function coversCachedNight(current: FeatureWindow | undefined, cached: PillowSleepSession): boolean {
  if (!current) return false;
  const { firstMs, endMs, count } = current;
  const prior = cached.featureWindow;
  if (prior && (firstMs > prior.firstMs || endMs < prior.endMs || count < prior.count)) return false;
  // 历史缓存没有特征覆盖窗口，至少不能丢掉已记录的主会话或午睡。
  return ![cached, ...(cached.sessions ?? [])].some((session) =>
    (session.sleepStart && firstMs > Date.parse(session.sleepStart)) ||
    (session.sleepEnd && endMs < Date.parse(session.sleepEnd)));
}

async function computeAvailableSession(sn: string, nightDate: string, cached: PillowSleepSession | null,
  productKey?: SleepProductKey): Promise<{ result: PillowSleepSession; recomputed: boolean }> {
  const rows = await listSleepEpochs(sn, nightDate);
  const window = featureWindow(rows);
  if (cached && !coversCachedNight(window, cached)) return { result: cached, recomputed: false };
  const key = productKey ?? rows[0]?.productKey;
  const pk = isSleepProductKey(key) ? key : await resolveProductKey(sn);
  const estimate = estimatePillowSleep(rows, nightDate, pk);
  return { result: { sn, productKey: pk, computedAt: new Date().toISOString(), ...estimate, featureWindow: window }, recomputed: rows.length > 0 };
}

function retentionDays(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value || !/^\d+$/.test(value)) return fallback;
  const days = Number(value);
  return Number.isInteger(days) && days >= min && days <= max ? days : fallback;
}

export async function purgeExpiredSleepEpochs(now = new Date()): Promise<{ pending: boolean }> {
  const featureDays = retentionDays(process.env.IOT_SLEEP_FEATURE_RETENTION_DAYS, 90, 4, 365);
  const reportDays = Math.max(featureDays, retentionDays(process.env.IOT_SLEEP_REPORT_RETENTION_DAYS, 365, 4, 730));
  const currentNight = sleepNightDate(now);
  const featureFrom = addCivilDays(currentNight, -featureDays);
  const reportFrom = addCivilDays(currentNight, -reportDays);
  const expiredNights = await query<{ sn: string; night_date: Date | string }>(
    `SELECT DISTINCT night_date, sn FROM iot_sleep_epochs WHERE night_date < $1::date
     ORDER BY night_date, sn LIMIT $2`, [featureFrom, CLEANUP_NIGHT_BATCH],
  );
  for (const row of expiredNights.rows) {
    const night = toDateOnly(row.night_date)!;
    if (night >= reportFrom && !await getSleepSession(row.sn, night)) {
      await recomputePillowNight(row.sn, night);
    }
    // 整晚删除，且还在报告保留期内的夜晚必须已有持久化摘要。
    await query(`DELETE FROM iot_sleep_epochs AS e WHERE e.sn = $1 AND e.night_date = $2::date
      AND (e.night_date < $3::date OR EXISTS (
        SELECT 1 FROM iot_sleep_sessions AS s WHERE s.sn = e.sn AND s.night_date = e.night_date
      ))`, [row.sn, night, reportFrom]);
  }
  const reports = await query(
    `DELETE FROM iot_sleep_sessions
     WHERE (sn, night_date) IN (SELECT sn, night_date FROM iot_sleep_sessions
       WHERE night_date < $1::date ORDER BY night_date, sn LIMIT $2)`,
    [reportFrom, CLEANUP_REPORT_BATCH],
  );
  return { pending: expiredNights.rows.length === CLEANUP_NIGHT_BATCH || reports.rowCount === CLEANUP_REPORT_BATCH };
}

export async function catchUpPillowSleepEpochs(
  sn: string,
  nowMs = Date.now(),
  productKey?: SleepProductKey,
): Promise<{
  epochs: number;
  advancedTo: number | null;
}> {
  const id = normalizeIotSn(sn);
  const pk = productKey ?? await resolveProductKey(id);
  const cal = calibrationFor(pk);
  let wrote = 0;
  let advancedTo: number | null = null;
  for (let batch = 0; batch < CATCHUP_MAX_BATCHES; batch += 1) {
    const cursor = await cursorFor(id);
    const { rows } = await query<{
      id: string | number | bigint;
      topic: string;
      raw_json: unknown;
      received_at: Date | string;
    }>(
      `SELECT id, topic, raw_json, received_at
       FROM iot_messages
       WHERE sn = $1
         AND product_key = $2
         AND id > $3
         AND received_at > NOW() - INTERVAL '${RAW_RECOMPUTE_INTERVAL}'
       ORDER BY id ASC
       LIMIT $4`,
      [id, pk, cursor, CATCHUP_BATCH],
    );
    if (!rows.length) break;

    const closedEpochs = new Set<number>();
    let lastClosedId: number | null = null;
    for (const row of rows) {
      const atMs = receivedAtMs(row.received_at);
      const start = epochStartMs(atMs);
      if (!epochIsClosed(start, nowMs)) continue;
      closedEpochs.add(start);
      lastClosedId = messageId(row.id);
    }
    if (lastClosedId == null) break;

    const minStart = Math.min(...closedEpochs);
    const maxEnd = Math.max(...closedEpochs) + EPOCH_MS;
    const window = await loadWindowMessages(id, pk, minStart - LOOKBACK_MS, maxEnd);
    const ticksByEpoch = new Map<number, PillowTick[]>();
    const allTicks: PillowTick[] = [];
    const reports: SleepReportOverlay[] = [];
    for (const row of window) {
      const atMs = receivedAtMs(row.received_at);
      const tick = extractTick(pk, row.topic, row.raw_json, atMs);
      if (tick) {
        allTicks.push(tick);
        const start = epochStartMs(tick.atMs);
        const list = ticksByEpoch.get(start);
        if (list) list.push(tick);
        else ticksByEpoch.set(start, [tick]);
      }
      const report = extractReport(pk, row.raw_json, atMs);
      if (report) reports.push(report);
    }

    const nightDates = new Set<string>();
    for (const start of closedEpochs) {
      const ticks = ticksByEpoch.get(start) ?? [];
      if (!ticks.length) continue;
      const epoch = aggregatePillowEpoch(start, ticks, reports, cal, windowTicksFor(allTicks, start));
      await upsertEpoch(id, pk, epoch);
      nightDates.add(epoch.nightDate);
      wrote += 1;
    }
    for (const nightDate of nightDates) {
      await recomputePillowNight(id, nightDate, pk);
    }
    await saveCursor(id, lastClosedId);
    advancedTo = lastClosedId;
    if (rows.length < CATCHUP_BATCH) break;
  }
  return { epochs: wrote, advancedTo };
}

export async function catchUpIotSleepEpochs(): Promise<{ sns: number; epochs: number }> {
  if (catchUpRunning) return { sns: 0, epochs: 0 };
  catchUpRunning = true;
  try {
    const devices = await listSleepDevices();
    let epochs = 0;
    for (const device of devices) {
      const result = await catchUpPillowSleepEpochs(device.sn, Date.now(), device.productKey);
      epochs += result.epochs;
    }
    if (Date.now() >= nextCleanupAtMs) {
      const cleanup = await purgeExpiredSleepEpochs();
      if (!cleanup.pending) nextCleanupAtMs = Date.now() + CLEANUP_IDLE_MS;
    }
    return { sns: devices.length, epochs };
  } finally {
    catchUpRunning = false;
  }
}

export function startIotSleepEpochLoop(): void {
  const tick = () => {
    void catchUpIotSleepEpochs().catch((err) => {
      console.error('[iot-sleep-epoch]', err);
    });
  };
  setTimeout(() => {
    tick();
    setInterval(tick, EPOCH_MS);
  }, 5_000);
}

export async function listSleepEpochs(sn: string, nightDate: string, from?: Date, q = query): Promise<SleepEpochRow[]> {
  const { rows } = await q<{
    sn: string;
    epoch_start: Date | string;
    product_key: string;
    night_date: Date | string;
    sample_count: number;
    in_bed_ratio: number;
    hr_mean: number | null;
    hr_min: number | null;
    hr_std: number | null;
    br_mean: number | null;
    br_std: number | null;
    p_mean: number | null;
    motion: number;
    snore_count: number | null;
    snore_db_max: number | null;
    moving_flag: number;
    quality: string;
    resp_rate: number | null;
    resp_prom: number | null;
    resp_amp: number | null;
    actuating: number | null;
    p_left: number | null;
    p_right: number | null;
  }>(
    `SELECT sn, epoch_start, product_key, night_date, sample_count, in_bed_ratio,
            hr_mean, hr_min, hr_std, br_mean, br_std, p_mean, motion,
            snore_count, snore_db_max, moving_flag, quality,
            resp_rate, resp_prom, resp_amp, actuating, p_left, p_right
     FROM iot_sleep_epochs
     WHERE sn = $1 AND night_date = $2::date AND ($3::timestamptz IS NULL OR epoch_start >= $3)
     ORDER BY epoch_start ASC
     LIMIT 4000`,
    [sn, nightDate, from ?? null],
  );
  return rows.map(mapEpochRow);
}

export async function getSleepSession(sn: string, nightDate: string, q = query): Promise<PillowSleepSession | null> {
  return (await listSleepSessions(sn, [nightDate], q))[0] ?? null;
}

async function listSleepSessions(sn: string, dates: string[], q = query): Promise<PillowSleepSession[]> {
  const { rows } = await q<{
    sn: string;
    night_date: string;
    product_key: string;
    sleep_start: Date | string | null;
    sleep_end: Date | string | null;
    duration_minutes: number;
    deep_minutes: number;
    light_minutes: number;
    rem_minutes: number;
    awake_minutes: number;
    awakenings: number;
    avg_heart_rate: number | null;
    avg_breath_rate: number | null;
    confidence: string;
    source: string;
    computed_at: Date | string;
    evidence_json: (ReturnType<typeof sleepEvidence> & { featureWindow?: FeatureWindow }) | null;
  }>(
    `SELECT sn, night_date::text, product_key, sleep_start, sleep_end,
            duration_minutes, deep_minutes, light_minutes, rem_minutes, awake_minutes,
            awakenings, avg_heart_rate, avg_breath_rate, confidence, source, computed_at, evidence_json
     FROM iot_sleep_sessions
     WHERE sn = $1 AND night_date = ANY($2::date[])`,
    [sn, dates],
  );
  return rows.map((row) => ({
    sn: row.sn,
    productKey: row.product_key,
    nightDate: row.night_date,
    sleepStart: row.sleep_start ? new Date(row.sleep_start).toISOString() : null,
    sleepEnd: row.sleep_end ? new Date(row.sleep_end).toISOString() : null,
    durationMinutes: Number(row.duration_minutes),
    deepMinutes: Number(row.deep_minutes),
    lightMinutes: Number(row.light_minutes),
    remMinutes: Number(row.rem_minutes),
    awakeMinutes: Number(row.awake_minutes),
    awakenings: Number(row.awakenings),
    avgHeartRate: row.avg_heart_rate == null ? null : Number(row.avg_heart_rate),
    avgBreathRate: row.avg_breath_rate == null ? null : Number(row.avg_breath_rate),
    confidence: row.confidence === 'medium' || row.confidence === 'high' ? row.confidence : 'low',
    source: isSleepProductKey(row.source) ? row.source : PILLOW_PRODUCT_KEY,
    computedAt: new Date(row.computed_at).toISOString(),
    ...row.evidence_json,
  }));
}

export function serializeSleepEpoch(
  row: SleepEpochRow,
  depth: number | null = null,
  classification: EpochStage | EpochStagePoint | null = null,
) {
  const point = typeof classification === 'object' ? classification : null;
  return {
    sn: row.sn,
    productKey: row.productKey,
    epochStart: new Date(row.epochStartMs).toISOString(),
    nightDate: row.nightDate,
    sampleCount: row.sampleCount,
    inBedRatio: round4(row.inBedRatio),
    hrMean: round1(row.hrMean),
    hrMin: round1(row.hrMin),
    hrStd: round2(row.hrStd),
    brMean: round1(row.brMean),
    brStd: round2(row.brStd),
    pMean: round1(row.pMean),
    motion: round4(row.motion),
    snoreCount: row.snoreCount,
    snoreDbMax: round1(row.snoreDbMax),
    movingFlag: row.movingFlag,
    quality: row.quality,
    /** 由气压提取的呼吸率（次/分）与规律性（显著度） */
    respRate: round1(row.respRate ?? null),
    respProm: round1(row.respProm ?? null),
    /** 睡眠深度指数 0–100（夜内自归一化，低置信）；null=离床/信号不足 */
    sleepDepth: depth,
    /** 逐 epoch 分期（估算）：off 离枕 / wake / light / deep / rem / unknown 无法判定 */
    stage: typeof classification === 'string' ? classification : point?.stage ?? null,
    ...(point?.dataQuality == null ? {} : {
      dataQuality: point.dataQuality,
      pillowContact: point.pillowContact,
      sleepStage: point.sleepStage,
      unknownReason: point.unknownReason,
    }),
  };
}

/**
 * 序列化整夜 epoch，并附加逐 epoch 分期与睡眠深度指数曲线（均需整夜数据，一次性计算再贴回）。
 * 走气压呼吸分期的设备不再给 hrStd 深度指数（其心率为固件占位值）。
 */
export function serializeSleepEpochsWithDepth(rows: SleepEpochRow[]) {
  if (!rows.length) return [];
  const productKey = isSleepProductKey(rows[0]!.productKey) ? rows[0]!.productKey : PILLOW_PRODUCT_KEY;
  const { stages } = classifyPillowNight(rows, rows[0]!.nightDate, productKey);
  const stageByStart = new Map(stages.map((s) => [s.epochStartMs, s]));
  const depthByStart = new Map<number, number | null>();
  // 智能枕无可用呼吸特征时只能估算睡眠，固件占位心率不用于推导深度。
  if (productKey !== PILLOW_PRODUCT_KEY) {
    for (const p of computeSleepDepthSeries(rows)) depthByStart.set(p.epochStartMs, p.depth);
  }
  // 只返回实有采样行。主会话内完全缺报的 30 秒格由消费者按时间轴标为 missing。
  return rows.map((row) =>
    serializeSleepEpoch(row, depthByStart.get(row.epochStartMs) ?? null, stageByStart.get(row.epochStartMs)),
  );
}

function sleepEvidence(session: PillowSleepEstimate) {
  return {
    algorithmVersion: session.algorithmVersion,
    coverage: session.coverage,
    observedMinutes: session.observedMinutes,
    unknownMinutes: session.unknownMinutes,
    hasUnresolvedGap: session.hasUnresolvedGap,
    pillowMinutes: session.pillowMinutes,
    principalSessionId: session.principalSessionId,
    sessions: session.sessions,
    stageAvailability: session.stageAvailability,
  };
}

export function serializeSleepSession(session: PillowSleepSession) {
  return {
    sn: session.sn,
    productKey: session.productKey,
    nightDate: session.nightDate,
    sleepStart: session.sleepStart,
    sleepEnd: session.sleepEnd,
    durationMinutes: session.durationMinutes,
    deepMinutes: session.deepMinutes,
    lightMinutes: session.lightMinutes,
    remMinutes: session.remMinutes,
    awakeMinutes: session.awakeMinutes,
    awakenings: session.awakenings,
    avgHeartRate: round1(session.avgHeartRate),
    avgBreathRate: round1(session.avgBreathRate),
    confidence: session.confidence,
    source: session.source,
    computedAt: session.computedAt,
    ...sleepEvidence(session),
  };
}

function round1(value: number | null): number | null {
  return value == null ? null : Math.round(value * 10) / 10;
}

function round2(value: number | null): number | null {
  return value == null ? null : Math.round(value * 100) / 100;
}

function round4(value: number | null): number | null {
  return value == null ? null : Math.round(value * 10_000) / 10_000;
}

function requireSn(sn: string): string {
  const id = normalizeIotSn(sn);
  if (!isValidIotSn(id)) throw new IotBindError('invalid_sn', '设备 SN 无效');
  return id;
}

export async function getOwnedSleepEpochs(
  userId: string,
  sn: string,
  nightDate: string,
): Promise<ReturnType<typeof serializeSleepEpoch>[]> {
  const id = requireSn(sn);
  await requireOwnedIotBinding(userId, id);
  return withIotBindingLock(id, async (q) => {
    const { boundAt } = await requireOwnedIotBinding(userId, id, q);
    const rows = await listSleepEpochs(id, nightDate, new Date(boundAt.getTime() + FEATURE_INPUT_LOOKBACK_MS), q);
    return serializeSleepEpochsWithDepth(rows);
  });
}

function cachedNightIsOwned(cached: PillowSleepSession, nightDate: string, boundAt: Date): boolean {
  const end = Date.parse(`${nightDate}T12:00:00+08:00`);
  const start = end - DAY_MS;
  const boundMs = boundAt.getTime();
  // 整晚汇总依赖全部夜间特征，包括首个格之前的呼吸尾随窗口。
  if (!Number.isFinite(end) || !Number.isFinite(boundMs) ||
      sleepNightDate(new Date(start)) !== nightDate || cached.nightDate !== nightDate ||
      boundMs > start - FEATURE_INPUT_LOOKBACK_MS) return false;
  const window = cached.featureWindow;
  if (window && !(window.firstMs >= start && window.endMs <= end && window.firstMs < window.endMs)) return false;
  return [cached, ...(cached.sessions ?? [])].every((session) => {
    if (session.sleepStart === null && session.sleepEnd === null) return session === cached;
    if (!session.sleepStart || !session.sleepEnd) return false;
    const from = Date.parse(session.sleepStart);
    const to = Date.parse(session.sleepEnd);
    return from >= start && from < end && to >= from && to <= end;
  });
}

export async function getOwnedSleepSummary(
  userId: string,
  sn: string,
  nightDate: string,
): Promise<ReturnType<typeof serializeSleepSession> | null> {
  const id = requireSn(sn);
  await requireOwnedIotBinding(userId, id);
  return withIotBindingLock(id, async (q) => {
    const { boundAt } = await requireOwnedIotBinding(userId, id, q);
    const { summary } = await readOwnedNight(id, nightDate, boundAt, q);
    return summary ? serializeSleepSession(summary) : null;
  });
}

// #1 Never return another binding's summary, even if the user acquired this device during the same night.
async function readOwnedNight(sn: string, nightDate: string, boundAt: Date, q: typeof query) {
  const rows = await listSleepEpochs(sn, nightDate, new Date(boundAt.getTime() + FEATURE_INPUT_LOOKBACK_MS), q);
  const cached = await getSleepSession(sn, nightDate, q);
  if (cached && cachedNightIsOwned(cached, nightDate, boundAt) && !coversCachedNight(featureWindow(rows), cached)) {
    return { summary: cached, rows: [], summaryOnly: true };
  }
  if (!rows.length) return { summary: null, rows, summaryOnly: false };
  const key = rows[0]!.productKey;
  const estimate = estimatePillowSleep(rows, nightDate, isSleepProductKey(key) ? key : PILLOW_PRODUCT_KEY);
  return { summary: { sn, productKey: estimate.source, computedAt: new Date().toISOString(), ...estimate },
    rows, summaryOnly: false };
}

function historyState(summary: PillowSleepSession | null, hasEpochs: boolean) {
  if (summary) {
    if (summary.durationMinutes > 0) return 'sleep_detected';
    return summary.observedMinutes === 0 ? 'insufficient_samples' : 'no_sleep_detected';
  }
  return hasEpochs ? 'has_data' : 'no_data';
}

export async function getOwnedSleepHistoryDetail(userId: string, sn: string, nightDate: string) {
  const id = requireSn(sn);
  await requireOwnedIotBinding(userId, id);
  return withIotBindingLock(id, async (q) => {
    const { boundAt } = await requireOwnedIotBinding(userId, id, q);
    const { summary, rows, summaryOnly } = await readOwnedNight(id, nightDate, boundAt, q);
    return {
      sn: id,
      nightDate,
      status: !summaryOnly && rows.length && !summary?.durationMinutes &&
        !rows.some((row) => row.quality === 'ok' && row.sampleCount >= QUALITY_MIN_SAMPLES)
        ? 'insufficient_samples' : historyState(summary, rows.length > 0),
      detailStatus: summaryOnly ? 'summary_only' : rows.length ? 'available' : 'none',
      summary: summary ? serializeSleepSession(summary) : null,
      epochs: serializeSleepEpochsWithDepth(rows),
    };
  });
}

export async function listOwnedSleepHistory(userId: string, sn: string, before?: string, limit = 7, now = new Date()) {
  const id = requireSn(sn);
  await requireOwnedIotBinding(userId, id);
  return withIotBindingLock(id, async (q) => {
    const { boundAt } = await requireOwnedIotBinding(userId, id, q);
    const readableFrom = new Date(boundAt.getTime() + FEATURE_INPUT_LOOKBACK_MS);
    const latestNightDate = sleepDisplayNightDate(now);
    const featureDays = retentionDays(process.env.IOT_SLEEP_FEATURE_RETENTION_DAYS, 90, 4, 365);
    const reportDays = Math.max(featureDays, retentionDays(process.env.IOT_SLEEP_REPORT_RETENTION_DAYS, 365, 4, 730));
    const firstRetained = addCivilDays(sleepNightDate(now), -reportDays);
    const firstBound = sleepNightDate(readableFrom);
    const firstNightDate = firstBound >= firstRetained ? firstBound : firstRetained;
    const upper = before && before <= latestNightDate ? addCivilDays(before, -1) : latestNightDate;
    const dates: string[] = [];
    for (let day = upper; dates.length < limit && day >= firstNightDate; day = addCivilDays(day, -1)) dates.push(day);
    const nextBefore = dates.length && dates.at(-1)! > firstNightDate ? dates.at(-1)! : null;
    if (!dates.length) return { latestNightDate, firstNightDate, nights: [], nextBefore };

    // #2 An indexed existence check per date avoids pulling epoch timelines or replaying the classifier for the list.
    const { rows: available } = await q<{night_date: string; has_epochs: boolean}>(`
      SELECT dates.night_date::text, EXISTS (
        SELECT 1 FROM iot_sleep_epochs e WHERE e.sn=$1 AND e.night_date=dates.night_date AND e.epoch_start >= $3
      ) AS has_epochs
      FROM unnest($2::date[]) AS dates(night_date)`, [id, dates, readableFrom]);
    const epochs = new Map(available.map(({ night_date, has_epochs }) => [night_date, has_epochs]));
    const summaries = new Map((await listSleepSessions(id, dates, q))
      .filter((summary) => cachedNightIsOwned(summary, summary.nightDate, boundAt))
      .map((summary) => [summary.nightDate, summary]));
    return {
      latestNightDate,
      firstNightDate,
      nextBefore,
      nights: dates.map((nightDate) => {
        const summary = summaries.get(nightDate) ?? null;
        const hasEpochs = epochs.get(nightDate) ?? false;
        return { nightDate, status: historyState(summary, hasEpochs),
          durationMinutes: summary && summary.durationMinutes > 0 ? summary.durationMinutes : null,
          summaryOnly: !!summary && !hasEpochs };
      }),
    };
  });
}

export async function getWatchSleepEpochs(sn: string, nightDate: string) {
  const id = requireSn(sn);
  const rows = await listSleepEpochs(id, nightDate);
  return serializeSleepEpochsWithDepth(rows);
}

export async function getWatchSleepSummary(sn: string, nightDate: string) {
  const id = requireSn(sn);
  const cached = await getSleepSession(id, nightDate);
  if (cached && (cached.productKey !== PILLOW_PRODUCT_KEY ||
      (cached.algorithmVersion ?? 0) >= IOT_SLEEP_ALGORITHM_VERSION)) {
    return serializeSleepSession(cached);
  }

  // 监控页只读。后台聚合负责写缓存，避免两者竞写时旧快照覆盖刚到的数据。
  const { result } = await computeAvailableSession(id, nightDate, cached);
  return serializeSleepSession(result);
}
