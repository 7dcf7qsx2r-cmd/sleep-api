import { createHash } from 'node:crypto';
import { query, withTransaction, type SqlQuery } from '../../db/client.js';
import { normalizeIotSn, productKeyForCisModel } from '../iot.js';
import { validateCisServiceCommand } from '../iotCommands.js';
import { publishIotDownlink } from '../iotDownlink.js';
import type { PlanRow } from './plans.js';

const MATTRESS_PROTOCOL = 'cis_ib_regular_time_v1';
const PILLOW_SIMULATOR_PROTOCOL = 'cis_ip_sim_regular_time_v1';
const PILLOW_SIMULATOR_SN = 'SIM-CISIP-0001';
const READBACK_FRESH_MS = 5 * 60_000;
const READBACK_TIMEOUT_MS = 2 * 60_000;
const LEASE_MS = 30_000;
const WORK_DEADLINE_MS = 24 * 60 * 60_000;

export class WakeScheduleError extends Error {
  constructor(public code: string, public status: 404 | 409 | 422 = 422) { super(code); }
}

export interface WakeTarget { productKey: string; deviceId: string; side: 0 | 1 }
export interface WakeConfig { weekDayTime: number[]; enable: 0 | 1; bedSide: 0 | 1 }
interface Binding { product_key: string; sn: string; model: string | null; bound_at: Date | string }
interface Schedule {
  id: string; user_id: string; plan_id: string | null; cycle_id: number;
  product_key: string; device_id: string; bed_side: 0 | 1; binding_bound_at: Date | string;
  firmware_version: string; protocol_version: string; desired_enabled: boolean; desired_generation: number;
  version: number; plan_revision: number; desired_config_json: WakeConfig; original_config_json: WakeConfig;
  last_sent_config_json: WakeConfig | null; confirmed_config_json: WakeConfig | null;
  last_sent_at: Date | string | null; confirmed_at: Date | string | null;
  status: string; reason: string | null; revoke_reason: string | null;
}
interface Job {
  id: string; schedule_id: string; generation: number; operation: 'write' | 'revoke';
  config_json: WakeConfig; status: string; sent_at: Date | string | null; deadline: Date | string;
}

const iso = (at: Date | string) => new Date(at).toISOString();
const millis = (at: Date | string | null) => at == null ? 0 : new Date(at).getTime();
const sameBinding = (a: Date | string, b: Date | string) => millis(a) === millis(b);
const targetOf = (row: Schedule): WakeTarget => ({ productKey: row.product_key, deviceId: row.device_id, side: row.bed_side });

export function wakeConfigHash(config: WakeConfig): string {
  return createHash('sha256').update(JSON.stringify([config.bedSide, config.enable, ...config.weekDayTime])).digest('hex');
}

function protocolFor({ productKey, deviceId, side }: WakeTarget): string | null {
  if (productKey === 'cis_ib') return MATTRESS_PROTOCOL;
  if (productKey === 'cis_ip' && deviceId === PILLOW_SIMULATOR_SN && side === 0) return PILLOW_SIMULATOR_PROTOCOL;
  return null;
}

export function parseWakeReadback(raw: unknown, side: 0 | 1, productKey = 'cis_ib'): { config: WakeConfig; firmwareVersion: string | null } | null {
  if (!raw || typeof raw !== 'object') return null;
  const root = raw as Record<string, unknown>;
  const params = (root.params ?? root.payload ?? root) as Record<string, unknown>;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const pillow = productKey === 'cis_ip';
  if (pillow && side !== 0) return null;
  if (!pillow && productKey !== 'cis_ib') return null;
  const deviceStatus = params.deviceStatus as Record<string, unknown> | undefined;
  const value = pillow ? deviceStatus?.regularTime : params[side === 0 ? 'LeftRegularTime' : 'RightRegularTime'];
  if (!Array.isArray(value) || value.length !== (pillow ? 15 : 10)) return null;
  if (value.slice(0, 10).some((part) => !Number.isInteger(part))) return null;
  const checked = validateCisServiceCommand('cis_ib', 'setRegularTime', { weekDayTime: value.slice(0, 9), enable: value[9], bedSide: side });
  if (!checked.ok) return null;
  const firmware = params.firmwareVersion ?? params.FirmwareVersion;
  return {
    config: { weekDayTime: value.slice(0, 9), enable: value[9] as 0 | 1, bedSide: side },
    firmwareVersion: typeof firmware === 'string' && firmware.trim() ? firmware.trim() : null,
  };
}

async function loadBinding(q: SqlQuery, userId: string, target: WakeTarget): Promise<Binding | null> {
  const rows = (await q<Binding>('SELECT product_key, sn, model, bound_at FROM iot_device_bindings WHERE user_id = $1 AND sn = $2', [userId, normalizeIotSn(target.deviceId)])).rows;
  return rows.find((row) => (productKeyForCisModel(row.model) ?? row.product_key) === target.productKey) ?? null;
}

async function loadReadback(q: SqlQuery, binding: Binding, side: 0 | 1, now: Date, productKey: string) {
  const { rows } = await q<{ raw_json: unknown; received_at: Date | string }>(
    `SELECT raw_json, received_at FROM iot_messages
     WHERE sn = $1 AND received_at >= $2 AND received_at <= $3 AND product_key = $4
     AND (topic LIKE '%/thing/property/post' OR topic LIKE '%/up/realtime')
     AND CASE WHEN $4 = 'cis_ip'
       THEN COALESCE(raw_json->'params',raw_json->'payload',raw_json)->'deviceStatus'->'regularTime' IS NOT NULL
       ELSE COALESCE(raw_json->'params',raw_json->'payload',raw_json) ? $5::text END
     ORDER BY received_at DESC, id DESC LIMIT 1`,
    [binding.sn, new Date(Math.max(millis(binding.bound_at), now.getTime() - READBACK_FRESH_MS)), now, productKey, side === 0 ? 'LeftRegularTime' : 'RightRegularTime'],
  );
  const row = rows[0];
  if (!row || now.getTime() - millis(row.received_at) > READBACK_FRESH_MS) return null;
  const parsed = parseWakeReadback(row.raw_json, side, productKey);
  return parsed ? { ...parsed, observedAt: iso(row.received_at) } : null;
}

async function capability(q: SqlQuery, binding: Binding, target: WakeTarget, readback: Awaited<ReturnType<typeof loadReadback>>, now: Date) {
  const protocol = protocolFor(target);
  if (!protocol) return { verified: false, reason: 'wake_protocol_unverified' };
  if (!readback) return { verified: false, reason: 'fresh_configuration_required' };
  if (!readback.firmwareVersion) return { verified: false, reason: 'firmware_unverified' };
  const { rows } = await q(
    `SELECT verification_ref FROM cbti_wake_capabilities WHERE product_key = $1 AND device_id = $2
     AND binding_bound_at = $3 AND firmware_version = $4 AND protocol_version = $5
     AND enabled = TRUE AND verified_at <= $6 AND expires_at > $6`,
    [target.productKey, binding.sn, binding.bound_at, readback.firmwareVersion, protocol, now],
  );
  return { verified: rows.length > 0, reason: rows.length ? null : 'device_acceptance_required' };
}

export async function getWakeCandidates(userId: string, now = new Date()) {
  return withTransaction(async (q) => {
    const bindings = (await q<Binding>('SELECT product_key, sn, model, bound_at FROM iot_device_bindings WHERE user_id = $1 ORDER BY sn', [userId])).rows;
    const candidates = [];
    for (const binding of bindings) {
      const productKey = productKeyForCisModel(binding.model) ?? binding.product_key;
      // Enumerate actual bound devices, including ones whose protocol cannot yet perform wake operations.
      for (const side of productKey === 'cis_ib' ? [0, 1] as const : [0] as const) {
        const target: WakeTarget = { productKey, deviceId: binding.sn, side };
        const readback = await loadReadback(q, binding, side, now, productKey);
        const checked = await capability(q, binding, target, readback, now);
        candidates.push({ target, state: checked.verified ? 'verified' : 'pending_verification', reason: checked.reason,
          firmwareVersion: readback?.firmwareVersion ?? null, bindingBoundAt: iso(binding.bound_at),
          currentConfig: readback?.config ?? null, configHash: readback ? wakeConfigHash(readback.config) : null,
          observedAt: readback?.observedAt ?? null });
      }
    }
    return candidates;
  });
}

function view(row: Schedule) {
  return { id: row.id, planId: row.plan_id, cycleId: row.cycle_id, target: targetOf(row),
    status: row.status, reason: row.reason, enabled: row.desired_enabled, version: row.version,
    generation: row.desired_generation, desiredConfig: row.desired_config_json,
    originalConfig: row.original_config_json, confirmedConfig: row.confirmed_config_json,
    confirmedAt: row.confirmed_at ? iso(row.confirmed_at) : null, executionStatus: 'not_reported' as const,
    needsManualCheck: row.status === 'manual_change' || row.status === 'unknown' || row.reason === 'execution_unknown' || row.reason === 'binding_changed' };
}

export async function getWakeSchedule(userId: string) {
  const { rows } = await query<Schedule>('SELECT * FROM cbti_wake_schedules WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1', [userId]);
  return rows[0] ? view(rows[0]) : null;
}

async function enqueue(q: SqlQuery, row: Schedule, operation: 'write' | 'revoke', config: WakeConfig, now: Date) {
  await q(`INSERT INTO cbti_wake_jobs (schedule_id,generation,operation,config_json,run_after,deadline)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (schedule_id,generation,operation) DO NOTHING`,
  [row.id, row.desired_generation, operation, JSON.stringify(config), now, new Date(now.getTime() + WORK_DEADLINE_MS)]);
}

async function activePlan(q: SqlQuery, userId: string, scope?: { planId: string; cycleId: number }) {
  const plan = (await q<PlanRow>(`SELECT * FROM cbti_plans WHERE user_id = $1 AND status <> 'exited' ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [userId])).rows[0];
  if (!plan) throw new WakeScheduleError('no_active_plan', 404);
  if (scope && (plan.id !== scope.planId || plan.cycle_id !== scope.cycleId)) throw new WakeScheduleError('plan_scope_changed', 409);
  return plan;
}

async function writesAllowed(q: SqlQuery, plan: PlanRow) {
  if (!['baseline', 'active'].includes(plan.status) || plan.mode_disabled) return false;
  const flags = (await q<{ key: string; enabled: boolean }>(`SELECT key,enabled FROM cbti_flags WHERE key IN ('hardware_wake_enabled','mode_kill_switch')`)).rows;
  if (!flags.some((flag) => flag.key === 'hardware_wake_enabled' && flag.enabled) || flags.some((flag) => flag.key === 'mode_kill_switch' && flag.enabled)) return false;
  return (await q(`SELECT 1 FROM cbti_consents WHERE user_id = $1 AND plan_id = $2 AND withdrawn_at IS NULL AND consent_version = $3`, [plan.user_id, plan.id, plan.consent_version])).rows.length > 0;
}

function desiredAt(anchor: string, side: 0 | 1): WakeConfig {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(anchor);
  if (!match) throw new WakeScheduleError('invalid_wake_anchor');
  return { weekDayTime: [1,1,1,1,1,1,1,Number(match[1]),Number(match[2])], enable: 1, bedSide: side };
}

export interface ConfigureWakeInput {
  planId: string; cycleId: number; expectedRevision?: number; expectedScheduleVersion?: number;
  enabled: boolean; target?: WakeTarget; takeoverConfirmed?: boolean; expectedDeviceConfigHash?: string;
}

export async function configureWakeSchedule(userId: string, input: ConfigureWakeInput, now = new Date()) {
  return withTransaction(async (q) => {
    const plan = await activePlan(q, userId, input);
    if (input.expectedRevision != null && input.expectedRevision !== plan.version) throw new WakeScheduleError('revision_conflict', 409);
    const existing = (await q<Schedule>(`SELECT * FROM cbti_wake_schedules WHERE user_id = $1 AND status <> 'revoked' ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [userId])).rows[0];
    if (!input.enabled) {
      if (existing && input.expectedScheduleVersion != null && existing.version !== input.expectedScheduleVersion) throw new WakeScheduleError('revision_conflict', 409);
      if (existing) await revoke(q, existing, 'user_disabled', true, now);
      return existing ? view((await q<Schedule>('SELECT * FROM cbti_wake_schedules WHERE id = $1', [existing.id])).rows[0]!) : null;
    }
    if (!await writesAllowed(q, plan)) throw new WakeScheduleError('hardware_wake_not_enabled', 409);
    if (!input.target || ![0,1].includes(input.target.side)) throw new WakeScheduleError('wake_target_required');
    const target = { ...input.target, deviceId: normalizeIotSn(input.target.deviceId) };
    const binding = await loadBinding(q, userId, target);
    if (!binding) throw new WakeScheduleError('device_not_bound', 404);
    const readback = await loadReadback(q, binding, target.side, now, target.productKey);
    const checked = await capability(q, binding, target, readback, now);
    if (!checked.verified || !readback?.firmwareVersion) throw new WakeScheduleError(checked.reason ?? 'device_acceptance_required');
    if (existing && (existing.product_key !== target.productKey || existing.device_id !== target.deviceId || existing.bed_side !== target.side || existing.plan_id !== plan.id || existing.cycle_id !== plan.cycle_id)) {
      throw new WakeScheduleError('previous_wake_revoke_required', 409);
    }
    const occupied = (await q<Schedule>(`SELECT * FROM cbti_wake_schedules WHERE product_key = $1 AND device_id = $2 AND bed_side = $3 AND status <> 'revoked' FOR UPDATE`, [target.productKey,target.deviceId,target.side])).rows[0];
    if (occupied && occupied.id !== existing?.id) throw new WakeScheduleError('wake_target_in_use', 409);
    const config = desiredAt(plan.wake_anchor, target.side);
    if (existing && input.expectedScheduleVersion != null && existing.version !== input.expectedScheduleVersion) throw new WakeScheduleError('revision_conflict', 409);
    if (existing && existing.desired_enabled && wakeConfigHash(config) === wakeConfigHash(existing.desired_config_json)
      && ['pending_publish','awaiting_readback','confirmed'].includes(existing.status)) return view(existing);
    if (!input.takeoverConfirmed || input.expectedDeviceConfigHash !== wakeConfigHash(readback.config)) throw new WakeScheduleError('wake_takeover_confirmation_required', 409);
    if (existing && ['unknown','awaiting_readback','pending_revoke'].includes(existing.status)) throw new WakeScheduleError('wake_configuration_unresolved', 409);
    let row: Schedule;
    if (existing) {
      row = (await q<Schedule>(`UPDATE cbti_wake_schedules SET desired_config_json = $2, desired_enabled = TRUE,
        desired_generation = desired_generation + 1, version = version + 1, status = 'pending_publish', reason = NULL,
        plan_revision = $3, updated_at = $4 WHERE id = $1 RETURNING *`, [existing.id,JSON.stringify(config),plan.version,now])).rows[0]!;
      await q(`UPDATE cbti_wake_jobs SET status = 'canceled', reason = 'superseded' WHERE schedule_id = $1 AND status = 'pending'`, [row.id]);
    } else {
      row = (await q<Schedule>(`INSERT INTO cbti_wake_schedules (user_id,plan_id,cycle_id,product_key,device_id,bed_side,
        binding_bound_at,firmware_version,protocol_version,plan_revision,desired_config_json,original_config_json,status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending_publish') RETURNING *`,
      [userId,plan.id,plan.cycle_id,target.productKey,target.deviceId,target.side,binding.bound_at,readback.firmwareVersion,protocolFor(target),plan.version,JSON.stringify(config),JSON.stringify(readback.config)])).rows[0]!;
    }
    await enqueue(q, row, 'write', config, now);
    return view(row);
  });
}

async function revoke(q: SqlQuery, row: Schedule, reason: string, disable: boolean, now: Date) {
  if (row.status === 'revoked' || row.status === 'pending_revoke') {
    if (disable) await q('UPDATE cbti_wake_schedules SET desired_enabled = FALSE WHERE id = $1', [row.id]);
    return;
  }
  const dispatched = (await q(`SELECT 1 FROM cbti_wake_jobs WHERE schedule_id = $1 AND status IN ('dispatching','awaiting_readback','unknown','succeeded') LIMIT 1`, [row.id])).rows.length > 0;
  await q(`UPDATE cbti_wake_jobs SET status = 'canceled', reason = 'revoked_before_send' WHERE schedule_id = $1 AND status = 'pending'`, [row.id]);
  const updated = (await q<Schedule>(`UPDATE cbti_wake_schedules SET status = $2, revoke_reason = $3,
    desired_enabled = CASE WHEN $4 THEN FALSE ELSE desired_enabled END, desired_generation = desired_generation + 1,
    version = version + 1, reason = NULL, updated_at = $5 WHERE id = $1 RETURNING *`,
  [row.id, dispatched || row.last_sent_at ? 'pending_revoke' : 'revoked',reason,disable,now])).rows[0]!;
  if (updated.status === 'pending_revoke') await enqueue(q, updated, 'revoke', updated.original_config_json, now);
}

/** Optional q is for use inside the plan/consent mutation transaction. */
export async function requestWakeScheduleRevoke(userId: string, reason: string, q?: SqlQuery, now = new Date()) {
  const run = async (tx: SqlQuery) => {
    const rows = (await tx<Schedule>(`SELECT * FROM cbti_wake_schedules WHERE user_id = $1 AND status <> 'revoked' FOR UPDATE`, [userId])).rows;
    for (const row of rows) await revoke(tx, row, reason, !['paused','safety_paused','mode_disabled','kill_switch'].includes(reason), now);
  };
  return q ? run(q) : withTransaction(run);
}

/** Invoke after effective anchor or lifecycle changes; pending anchors never reach hardware. */
export async function reconcileWakeScheduleForPlan(plan: PlanRow, q?: SqlQuery, now = new Date()) {
  const run = async (tx: SqlQuery) => {
    const rows = (await tx<Schedule>(`SELECT * FROM cbti_wake_schedules WHERE user_id = $1 ORDER BY created_at DESC FOR UPDATE`, [plan.user_id])).rows;
    const live = rows.filter((row) => row.status !== 'revoked');
    for (const row of live) {
      if (row.plan_id !== plan.id || row.cycle_id !== plan.cycle_id) { await revoke(tx,row,'plan_scope_changed',true,now); continue; }
      if (!await writesAllowed(tx, plan)) { await revoke(tx,row,plan.status,!['paused','safety_paused'].includes(plan.status),now); continue; }
      if (!row.desired_enabled || row.status === 'pending_revoke' || row.status === 'manual_change') continue;
      const config = desiredAt(plan.wake_anchor,row.bed_side);
      if (wakeConfigHash(config) === wakeConfigHash(row.desired_config_json)) continue;
      // An uncertain earlier write must resolve before replacing or restoring the target.
      if (['unknown','awaiting_readback'].includes(row.status)) continue;
      const next = (await tx<Schedule>(`UPDATE cbti_wake_schedules SET desired_generation = desired_generation + 1,
        desired_config_json = $2, plan_revision = $3, status = 'pending_publish', reason = NULL,
        version = version + 1, updated_at = $4 WHERE id = $1 RETURNING *`, [row.id,JSON.stringify(config),plan.version,now])).rows[0]!;
      await tx(`UPDATE cbti_wake_jobs SET status = 'canceled', reason = 'superseded' WHERE schedule_id = $1 AND status = 'pending'`, [row.id]);
      await enqueue(tx,next,'write',config,now);
    }
    // Resume only after the previous configuration has been authoritatively restored.
    const latest = rows[0];
    if (!live.length && latest?.desired_enabled && latest.plan_id === plan.id && latest.cycle_id === plan.cycle_id && await writesAllowed(tx,plan)) {
      const next = (await tx<Schedule>(`UPDATE cbti_wake_schedules SET desired_generation = desired_generation + 1,
        desired_config_json = $2, plan_revision = $3, status = 'pending_publish', reason = NULL,
        version = version + 1, updated_at = $4 WHERE id = $1 RETURNING *`, [latest.id,JSON.stringify(desiredAt(plan.wake_anchor,latest.bed_side)),plan.version,now])).rows[0]!;
      await enqueue(tx,next,'write',next.desired_config_json,now);
    }
  };
  return q ? run(q) : withTransaction(run);
}

type Publisher = (input: { userId: string; target: WakeTarget; config: WakeConfig; operationId: string }) => Promise<void>;
let publisherOverride: Publisher | null = null;
/** Test injection only; no app or public endpoint can assert a device acknowledgement. */
export function setWakePublisherForTests(publisher: Publisher | null) { publisherOverride = publisher; }

async function publish(row: Schedule, job: Job) {
  if (publisherOverride) return publisherOverride({ userId: row.user_id, target: targetOf(row), config: job.config_json, operationId: job.id });
  const params = row.protocol_version === PILLOW_SIMULATOR_PROTOCOL
    ? { weekDayTime: job.config_json.weekDayTime, enable: job.config_json.enable }
    : job.config_json;
  const validated = validateCisServiceCommand(row.product_key, 'setRegularTime', params);
  if (!validated.ok) throw new Error('wake_command_invalid');
  await publishIotDownlink({ productKey: row.product_key, sn: row.device_id, payload: validated.payload });
}

export async function refreshWakeReadbacks(now = new Date(), limit = 100) {
  const ids = (await query<{ id: string }>(`SELECT id FROM cbti_wake_schedules WHERE status IN ('awaiting_readback','unknown','pending_revoke','confirmed') ORDER BY updated_at LIMIT $1`, [limit])).rows;
  let confirmed = 0;
  for (const { id } of ids) await withTransaction(async (q) => {
    const row = (await q<Schedule>('SELECT * FROM cbti_wake_schedules WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!row || protocolFor(targetOf(row)) !== row.protocol_version) return;
    const binding = await loadBinding(q,row.user_id,targetOf(row));
    if (!binding || !sameBinding(binding.bound_at,row.binding_bound_at)) {
      await q(`UPDATE cbti_wake_schedules SET reason = 'binding_changed', status = 'unknown', updated_at = $2 WHERE id = $1`, [id,now]);
      await q(`UPDATE cbti_wake_jobs SET status = 'canceled', reason = 'binding_changed' WHERE schedule_id = $1 AND status = 'pending'`, [id]);
      return;
    }
    const readback = await loadReadback(q,binding,row.bed_side,now,row.product_key);
    if (!readback || !row.last_sent_at || millis(readback.observedAt) <= millis(row.last_sent_at)) return;
    if (readback.firmwareVersion !== row.firmware_version) {
      await q(`UPDATE cbti_wake_schedules SET reason = 'firmware_changed', status = 'unknown', updated_at = $2 WHERE id = $1`, [id,now]); return;
    }
    const latestJob = (await q<Job>(`SELECT * FROM cbti_wake_jobs WHERE schedule_id = $1 AND sent_at IS NOT NULL ORDER BY sent_at DESC, created_at DESC LIMIT 1`, [id])).rows[0];
    if (!latestJob || millis(readback.observedAt) <= millis(latestJob.sent_at)) return;
    const matches = wakeConfigHash(readback.config) === wakeConfigHash(latestJob.config_json);
    if (!matches) {
      if (row.status === 'confirmed') await q(`UPDATE cbti_wake_schedules SET status = 'manual_change', desired_enabled = FALSE,
        reason = 'device_configuration_changed', version = version + 1, updated_at = $2 WHERE id = $1`, [id,now]);
      return;
    }
    if (latestJob.status === 'succeeded' && row.status === 'confirmed') return;
    await q(`UPDATE cbti_wake_jobs SET status = 'succeeded', lease_until = NULL, reason = NULL, updated_at = $2 WHERE id = $1`, [latestJob.id,now]);
    if (latestJob.generation === row.desired_generation) {
      await q(`UPDATE cbti_wake_schedules SET status = $2, confirmed_config_json = $3, confirmed_at = $4,
        reason = NULL, version = version + 1, updated_at = $5 WHERE id = $1`,
      [id,latestJob.operation === 'revoke' ? 'revoked' : 'confirmed',JSON.stringify(readback.config),readback.observedAt,now]);
      confirmed += 1;
    } else if (row.status === 'pending_revoke') {
      // A retired write was observed; the queued revoke can now safely restore the original value.
      await q(`UPDATE cbti_wake_schedules SET confirmed_config_json = $2, confirmed_at = $3, reason = NULL WHERE id = $1`, [id,JSON.stringify(readback.config),readback.observedAt]);
    }
  });
  return { confirmed };
}

/** Each publication is attempted once. Expired dispatch leases become unknown, never automatic replays. */
export async function runWakeScheduleTick(options: { limit?: number; now?: Date } = {}) {
  const now = options.now ?? new Date();
  const limit = Math.min(100,Math.max(1,options.limit ?? 20));
  await refreshWakeReadbacks(now,limit);
  await withTransaction(async (q) => {
    const lost = (await q<Job>(`UPDATE cbti_wake_jobs SET status = 'unknown', reason = 'execution_unknown', updated_at = $1
      WHERE (status = 'dispatching' AND lease_until <= $1) OR (status = 'awaiting_readback' AND sent_at <= $2)
      RETURNING *`, [now,new Date(now.getTime() - READBACK_TIMEOUT_MS)])).rows;
    for (const job of lost) await q(`UPDATE cbti_wake_schedules SET status = CASE WHEN status = 'pending_revoke' THEN status ELSE 'unknown' END,
      reason = 'execution_unknown', updated_at = $3 WHERE id = $1 AND desired_generation >= $2`, [job.schedule_id,job.generation,now]);
    const expired = (await q<Job>(`UPDATE cbti_wake_jobs SET status = 'failed', reason = 'expired' WHERE status = 'pending' AND deadline <= $1 RETURNING *`, [now])).rows;
    for (const job of expired) await q(`UPDATE cbti_wake_schedules SET status = CASE WHEN status = 'pending_revoke' THEN status ELSE 'failed' END,
      reason = 'expired', updated_at = $3 WHERE id = $1 AND desired_generation = $2`, [job.schedule_id,job.generation,now]);
  });
  let sent = 0;
  let blocked = 0;
  for (let index = 0; index < limit; index += 1) {
    const work = await withTransaction(async (q) => {
      const job = (await q<Job>(`SELECT * FROM cbti_wake_jobs WHERE status = 'pending' AND run_after <= $1 AND deadline > $1
        ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`, [now])).rows[0];
      if (!job) return null;
      const row = (await q<Schedule>('SELECT * FROM cbti_wake_schedules WHERE id = $1 FOR UPDATE', [job.schedule_id])).rows[0];
      const block = async (reason: string, retry = false) => {
        await q(`UPDATE cbti_wake_jobs SET status = $2, reason = $3, run_after = $4 WHERE id = $1`, [job.id,retry ? 'pending' : 'canceled',reason,new Date(now.getTime() + 30_000)]);
        if (row) await q(`UPDATE cbti_wake_schedules SET reason = $2, updated_at = $3 WHERE id = $1`, [row.id,reason,now]);
        blocked += 1; return null;
      };
      if (!row || row.desired_generation !== job.generation) return block('superseded');
      if (protocolFor(targetOf(row)) !== row.protocol_version) {
        await q(`UPDATE cbti_wake_schedules SET status = 'unknown' WHERE id = $1`, [row.id]);
        return block('wake_protocol_unverified');
      }
      const binding = await loadBinding(q,row.user_id,targetOf(row));
      if (!binding || !sameBinding(binding.bound_at,row.binding_bound_at)) {
        await q(`UPDATE cbti_wake_schedules SET status = $2, desired_enabled = FALSE WHERE id = $1`, [row.id,row.last_sent_at ? 'unknown' : 'failed']);
        return block('binding_changed');
      }
      const readback = await loadReadback(q,binding,row.bed_side,now,row.product_key);
      if (!readback || readback.firmwareVersion !== row.firmware_version) return block('fresh_configuration_required',true);
      if (job.operation === 'write') {
        const plan = row.plan_id ? (await q<PlanRow>('SELECT * FROM cbti_plans WHERE id = $1 AND user_id = $2', [row.plan_id,row.user_id])).rows[0] : null;
        if (!plan || plan.cycle_id !== row.cycle_id || !await writesAllowed(q,plan) || wakeConfigHash(desiredAt(plan.wake_anchor,row.bed_side)) !== wakeConfigHash(job.config_json)) return block('plan_changed');
        const checked = await capability(q,binding,targetOf(row),readback,now);
        if (!checked.verified) return block(checked.reason ?? 'device_acceptance_required');
        const expectedCurrent = row.confirmed_config_json ?? row.original_config_json;
        if (wakeConfigHash(readback.config) !== wakeConfigHash(expectedCurrent)) {
          await q(`UPDATE cbti_wake_schedules SET status = 'manual_change', desired_enabled = FALSE WHERE id = $1`, [row.id]);
          return block('device_configuration_changed');
        }
      } else {
        if (!row.last_sent_config_json || !row.last_sent_at || !row.confirmed_at || millis(row.confirmed_at) <= millis(row.last_sent_at)) return block('prior_write_unresolved',true);
        if (wakeConfigHash(readback.config) !== wakeConfigHash(row.last_sent_config_json)) {
          await q(`UPDATE cbti_wake_schedules SET status = 'manual_change', desired_enabled = FALSE WHERE id = $1`, [row.id]);
          return block('device_configuration_changed');
        }
      }
      await q(`UPDATE cbti_wake_jobs SET status = 'dispatching', attempts = attempts + 1, lease_until = $2,
        sent_at = $3, updated_at = $3 WHERE id = $1`, [job.id,new Date(now.getTime()+LEASE_MS),now]);
      await q(`UPDATE cbti_wake_schedules SET last_sent_config_json = $2, last_sent_at = $3, updated_at = $3 WHERE id = $1`, [row.id,JSON.stringify(job.config_json),now]);
      return { row, job };
    });
    if (!work) continue;
    try {
      await publish(work.row,work.job);
      await withTransaction(async (q) => {
        const accepted = await q(`UPDATE cbti_wake_jobs SET status = 'awaiting_readback', lease_until = NULL, updated_at = $2 WHERE id = $1 AND status = 'dispatching' RETURNING id`, [work.job.id,now]);
        if (!accepted.rows.length) return;
        await q(`UPDATE cbti_wake_schedules SET status = CASE WHEN $3 = 'revoke' THEN 'pending_revoke' ELSE 'awaiting_readback' END,
          reason = NULL, updated_at = $4 WHERE id = $1 AND desired_generation = $2 AND status <> 'revoked'`, [work.row.id,work.job.generation,work.job.operation,now]);
      });
      sent += 1;
    } catch {
      // Network failures cannot prove the device did not receive the command.
      await withTransaction(async (q) => {
        await q(`UPDATE cbti_wake_jobs SET status = 'unknown', reason = 'publish_result_unknown', lease_until = NULL, updated_at = $2 WHERE id = $1`, [work.job.id,now]);
        await q(`UPDATE cbti_wake_schedules SET status = CASE WHEN status = 'pending_revoke' THEN status ELSE 'unknown' END,
          reason = 'publish_result_unknown', updated_at = $2 WHERE id = $1`, [work.row.id,now]);
      });
    }
  }
  return { sent, blocked };
}
