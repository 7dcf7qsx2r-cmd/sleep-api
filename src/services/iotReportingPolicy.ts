import { query, type SqlQuery } from '../db/client.js';
import { IotBindError, isValidIotSn, normalizeIotSn, withIotBindingLock } from './iot.js';
import { validateCisServiceCommand } from './iotCommands.js';
import { publishIotDownlink } from './iotDownlink.js';
import { brokerReportingConnection } from './iotConnection.js';
import {
  assessReportingSamples, decideReportingPolicy,
  REPORTING_SAMPLE_WINDOW_MS,
  type ReportingMode, type ReportingTarget,
  type ReportingOccupancy, type ReportingObserved,
} from './iotReportingPolicyEngine.js';

const CIS = ['cis_ip', 'cis_ib', 'cis_iswb'];
const POLL_MS = 4_000;
const WORK_LIMIT = 32;
const WORK_CONCURRENCY = 4;
const SAMPLE_LIMIT = 1_000;
const SAMPLE_CACHE_LIMIT = 64;
type ReportRow = { id: string; topic: string; raw_json: unknown; received_at: Date };
const sampleCache = new Map<string, { checkedAt: number; maxId: string; rows: ReportRow[] }>();

interface DeviceRow {
  sn: string;
  product_key: string;
  user_id: string;
  bound_at: Date;
  registered_product: string | null;
  status: string | null;
  mode: Exclude<ReportingMode, 'legacy'> | null;
  target: ReportingTarget | null;
  observed: ReportingObserved | null;
  observed_at: Date | null;
  state: 'pending' | 'verified' | 'observing' | 'failed' | null;
  occupancy: ReportingOccupancy | null;
  pressure_baseline_left: number | null;
  pressure_baseline_right: number | null;
  updated_at: Date | null;
  last_attempt_at: Date | null;
  last_connection_at: Date | null;
  next_check_at: Date | null;
  attempt_count: number | null;
  heartbeat_at: Date | null;
  broker_started_at: Date | null;
  connection_at: Date | null;
  connected: boolean | null;
}

const iso = (time: Date | null) => time?.toISOString() ?? null;
const at = (time: Date | null) => time?.getTime() ?? 0;
const selected = () => [...new Set((process.env.IOT_REPORTING_MANAGED_SNS ?? '').split(',')
  .map(normalizeIotSn).filter(isValidIotSn))];

function modes(row: DeviceRow, allowed: readonly string[]): ReportingMode[] {
  if (row.status !== 'active' || row.registered_product !== row.product_key ||
      !CIS.includes(row.product_key) || !allowed.includes(row.sn)) return ['legacy'];
  return row.product_key === 'cis_iswb' ? ['legacy', 'high_frequency'] : ['legacy', 'adaptive', 'high_frequency'];
}

function connection(row: DeviceRow, now: number) {
  return brokerReportingConnection({ heartbeatAt: at(row.heartbeat_at), brokerStartedAt: at(row.broker_started_at),
    connectionAt: at(row.connection_at), connected: row.connected }, now);
}

async function readDevice(q: SqlQuery, sn: string): Promise<DeviceRow | null> {
  const { rows } = await q<DeviceRow>(
    `SELECT b.*, d.product_key AS registered_product, d.status,
       p.mode, p.target, p.observed, p.observed_at, p.state, p.occupancy, p.updated_at,
       p.last_attempt_at, p.last_connection_at, p.next_check_at, p.attempt_count,
       p.pressure_baseline_left, p.pressure_baseline_right,
       s.connection_at, s.connected, h.heartbeat_at, h.broker_started_at
     FROM iot_device_bindings b
     LEFT JOIN iot_devices d ON d.sn = b.sn
     LEFT JOIN iot_reporting_policies p ON p.sn = b.sn AND p.product_key = b.product_key
       AND p.user_id = b.user_id AND p.bound_at = b.bound_at
     LEFT JOIN iot_monitor_state s ON s.sn = b.sn
     LEFT JOIN iot_monitor_ingest h ON h.id = 1
     WHERE b.sn = $1 LIMIT 2`, [sn],
  );
  return rows.length === 1 ? rows[0]! : null;
}

async function assess(q: SqlQuery, row: DeviceRow, now: number, verifyAfterMs: number | null, incremental = false) {
  const since = Math.max(at(row.bound_at), now - REPORTING_SAMPLE_WINDOW_MS);
  const key = JSON.stringify([row.sn, row.product_key, row.user_id, iso(row.bound_at)]);
  const previous = incremental ? sampleCache.get(key) : undefined;
  const cached = previous && now >= previous.checkedAt && now - previous.checkedAt < REPORTING_SAMPLE_WINDOW_MS ? previous : undefined;
  const { rows: newer } = await q<ReportRow>(
    `SELECT id::text, topic, raw_json, received_at FROM iot_messages
     WHERE sn = $1 AND product_key = $2 AND received_at >= $3 AND received_at <= $4
       AND id > $5::bigint
       AND (topic LIKE '%/thing/property/post' OR topic LIKE '%/up/realtime'
         OR topic LIKE '%/thing/event/property/post' OR topic LIKE '%/up/property'
         OR topic LIKE '%/up/telemetry' OR topic LIKE '%/up/status')
     ORDER BY ${cached ? 'iot_messages.id DESC' : 'received_at DESC, iot_messages.id DESC'} LIMIT $6`,
    [row.sn, row.product_key, new Date(since), new Date(now), cached?.maxId ?? '0', SAMPLE_LIMIT],
  );
  // #3 MQTT writes for one device are serialized before allocating the message ID.
  // Keep a bounded recent window and read only new IDs after the initial load.
  const rows = cached ? [...newer, ...cached.rows.filter((item) => at(item.received_at) >= since)]
    .sort((left, right) => at(right.received_at) - at(left.received_at)).slice(0, SAMPLE_LIMIT) : newer;
  if (incremental) {
    const maxId = newer.reduce((maximum, item) => BigInt(item.id) > BigInt(maximum) ? item.id : maximum, cached?.maxId ?? '0');
    sampleCache.delete(key);
    if (sampleCache.size >= SAMPLE_CACHE_LIMIT) sampleCache.delete(sampleCache.keys().next().value!);
    sampleCache.set(key, { checkedAt: now, maxId, rows });
  }
  return assessReportingSamples(row.product_key, rows.map((item) => ({
    receivedAtMs: at(item.received_at), topic: item.topic, raw: item.raw_json,
  })), now, { previousTarget: row.target, verifyAfterMs,
    pressureBaseline: row.pressure_baseline_left != null && row.pressure_baseline_right != null
      ? { left: row.pressure_baseline_left, right: row.pressure_baseline_right } : undefined });
}

function validateSn(input: string) {
  const sn = normalizeIotSn(input);
  if (!isValidIotSn(sn)) throw new IotBindError('invalid_sn', '设备 SN 无效');
  return sn;
}

async function owned(q: SqlQuery, userId: string, sn: string) {
  const row = await readDevice(q, sn);
  // BR #4: a historical CIS binding may still share the vendor mirror's SN.
  if (!row || row.user_id !== userId || row.product_key === 'br_mattress' || row.registered_product === 'br_mattress') {
    throw new IotBindError('not_found', '未绑定该设备或绑定关系异常');
  }
  return row;
}

export async function getOwnedReportingPolicy(userId: string, input: string) {
  const sn = validateSn(input);
  return withIotBindingLock(sn, async (q) => {
    const row = await owned(q, userId, sn);
    const now = Date.now();
    const supportedModes = modes(row, selected());
    const link = connection(row, now);
    const assessment = await assess(q, row, now, link === 'online' ? at(row.connection_at) : null);
    const permitted = row.mode && supportedModes.includes(row.mode);
    const confirmed = link === 'online' && at(row.connection_at) === at(row.last_connection_at)
      && assessment.observed === row.target;
    const state = !row.mode ? 'unmanaged' : !permitted ? 'observing'
      : row.state === 'verified' && !confirmed ? 'pending' : row.state ?? 'pending';
    return {
      mode: row.mode ?? 'legacy', supportedModes, target: permitted ? row.target : null,
      observed: link === 'offline' ? 'unknown' : assessment.observed,
      state, connection: link,
      occupancy: link === 'offline' ? 'unknown' : assessment.occupancy,
      observedAt: link === 'offline' || assessment.observedAtMs == null ? null : new Date(assessment.observedAtMs).toISOString(),
      updatedAt: iso(row.updated_at),
    };
  });
}

export async function setOwnedReportingPolicy(userId: string, input: string, mode: ReportingMode) {
  const sn = validateSn(input);
  await withIotBindingLock(sn, async (q) => {
    const row = await owned(q, userId, sn);
    if (!modes(row, selected()).includes(mode)) throw new IotBindError('invalid_command', '该设备尚未开放此监测模式');
    if (mode === 'legacy') {
      await q('DELETE FROM iot_reporting_policies WHERE sn = $1 AND product_key = $2', [sn, row.product_key]);
    } else {
      await q(`INSERT INTO iot_reporting_policies (product_key, sn, user_id, bound_at, mode)
        SELECT product_key, sn, user_id, bound_at, $3 FROM iot_device_bindings WHERE sn = $1 AND product_key = $2
        ON CONFLICT (product_key, sn) DO UPDATE SET user_id = EXCLUDED.user_id, bound_at = EXCLUDED.bound_at,
          mode = EXCLUDED.mode, target = NULL, state = 'pending', observed = 'unknown', observed_at = NULL,
          occupancy = 'unknown', last_connection_at = NULL, last_attempt_at = NULL,
          pressure_baseline_left = NULL, pressure_baseline_right = NULL,
          attempt_count = 0, next_check_at = NOW(), updated_at = NOW()
        WHERE iot_reporting_policies.mode <> EXCLUDED.mode OR iot_reporting_policies.user_id <> EXCLUDED.user_id
           OR iot_reporting_policies.bound_at <> EXCLUDED.bound_at`, [sn, row.product_key, mode]);
    }
  });
  return getOwnedReportingPolicy(userId, sn);
}

async function evaluateDevice(sn: string, now: number, allowed: readonly string[]) {
  await withIotBindingLock(sn, async (q) => {
    const row = await readDevice(q, sn);
    if (!row?.mode || at(row.next_check_at) > now || !modes(row, allowed).includes(row.mode)) return;
    const link = connection(row, now);
    const ready = link === 'online' && now - at(row.connection_at) >= 2000;
    const reconnected = ready && at(row.connection_at) !== at(row.last_connection_at);
    const lastAttemptAtMs = reconnected ? null : row.last_attempt_at?.getTime() ?? null;
    const assessment = await assess(q, row, now, Math.max(at(row.connection_at), lastAttemptAtMs ?? 0), true);
    const previousTarget = row.target;
    const attemptCount = reconnected ? 0 : row.attempt_count ?? 0;
    const decision = decideReportingPolicy({ mode: row.mode, productKey: row.product_key,
      connection: ready ? 'online' : link === 'online' ? 'unknown' : link, assessment, previousTarget,
      nowMs: now, attemptCount, lastAttemptAtMs });
    const mayConfirmEmpty = assessment.occupancy === 'empty' && (assessment.occupancyAtMs ?? 0) >= at(row.connection_at);
    const maySend = ready && decision.shouldSend &&
      (decision.target === 'high' || (decision.target === 'low' && mayConfirmEmpty));
    const state = maySend ? 'pending' : decision.state === 'unmanaged' ? 'observing' : decision.state;
    const changed = decision.target !== previousTarget;
    let sentAt = lastAttemptAtMs;
    let attempts = changed || state === 'verified' ? 0 : attemptCount;
    if (maySend) {
      const validated = validateCisServiceCommand(row.product_key, 'socketStatus',
        { status: decision.target === 'high' ? 1 : 0 });
      if (!validated.ok) throw new Error('invalid reporting command');
      sentAt = Date.now();
      attempts += 1;
      try {
        await publishIotDownlink({ sn, productKey: row.product_key, payload: validated.payload });
      } catch (error) {
        console.warn('[iot-reporting] downlink failed', row.product_key, error instanceof Error ? error.name : 'unknown');
      }
    }
    const next = Math.max(Date.now(), now) + (link === 'offline' ? 12_000 : POLL_MS);
    await q(`UPDATE iot_reporting_policies SET target = $3, observed = $4, observed_at = $5, state = $6,
      occupancy = $7, last_connection_at = $8, last_attempt_at = $9, attempt_count = $10, next_check_at = $11,
      pressure_baseline_left = $12, pressure_baseline_right = $13
      WHERE sn = $1 AND product_key = $2`, [sn, row.product_key, decision.target,
      link === 'offline' ? 'unknown' : assessment.observed,
      assessment.observedAtMs == null ? null : new Date(assessment.observedAtMs), state,
      link === 'offline' ? 'unknown' : assessment.occupancy,
      ready ? row.connection_at : row.last_connection_at,
      sentAt == null || (changed && !maySend) ? null : new Date(sentAt), attempts, new Date(next),
      assessment.pressureBaseline?.left ?? null, assessment.pressureBaseline?.right ?? null]);
    if (state === 'failed' && row.state !== 'failed') {
      console.warn('[iot-reporting] target cadence unconfirmed after retry', row.product_key, decision.target);
    }
  });
}

export async function runIotReportingOnce(now = Date.now()) {
  const allowed = selected();
  if (!allowed.length) return;
  const { rows } = await query<{ sn: string }>(
    `SELECT p.sn FROM iot_reporting_policies p
      JOIN iot_device_bindings b USING (product_key, sn, user_id, bound_at)
      JOIN iot_devices d ON d.sn = p.sn AND d.product_key = p.product_key AND d.status = 'active'
      WHERE p.sn = ANY($1::text[]) AND p.next_check_at <= $2
      ORDER BY p.next_check_at, p.sn LIMIT $3`, [allowed, new Date(now), WORK_LIMIT],
  );
  for (let offset = 0; offset < rows.length; offset += WORK_CONCURRENCY) {
    await Promise.all(rows.slice(offset, offset + WORK_CONCURRENCY).map(({ sn }) => evaluateDevice(sn, now, allowed)
      .catch((error: unknown) => console.warn('[iot-reporting] evaluation failed', error instanceof Error ? error.name : 'unknown'))));
  }
}

export function startIotReportingLoop() {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void runIotReportingOnce().catch((error: unknown) =>
      console.warn('[iot-reporting] worker failed', error instanceof Error ? error.name : 'unknown'))
      .finally(() => { running = false; });
  };
  tick();
  setInterval(tick, POLL_MS).unref();
}
