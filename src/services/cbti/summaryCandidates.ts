import { createHash } from 'node:crypto';
import { query, withTransaction, type SqlQuery } from '../../db/client.js';
import { shanghaiToday } from '../../utils/civilDate.js';
import { findFactBinding, type BoundFactDevice } from './factDevices.js';

export type CandidateRejection = 'source_unverified' | 'binding_changed' | 'missing_metrics' | 'invalid_metrics'
  | 'coverage_low' | 'session_open' | 'ambiguous_person' | 'no_eligible_device_session';

export interface DeviceSummaryCandidate {
  userId: string;
  bindingId: string;
  deviceKind: string;
  deviceId: string;
  radarNumber?: number;
  productKey?: string;
  nightDate: string;
  adapterId: string;
  algorithmVersion: string;
  sessionId: string;
  summaryRevision: number;
  mainSleep: boolean;
  sessionClosed: boolean;
  personConfirmed: boolean;
  side?: 'left' | 'right' | 'center';
  bedAt: string | null;
  finalRiseAt: string | null;
  tibMin: number | null;
  tstMin: number | null;
  solMin?: number | null;
  wasoMin?: number | null;
  emaMin?: number | null;
  sleepOnsetAt?: string | null;
  finalWakeAt?: string | null;
  observedIntervals: Array<{ startAt: string; endAt: string }>;
  evidenceRef: string;
}

export interface CandidateQuality {
  coverageRatio: number | null;
  observedMinutes: number | null;
  windowMinutes: number | null;
}

export interface SummaryAdapterPolicy {
  adapter_id: string;
  algorithm_version: string;
  verified: boolean;
  min_coverage: number;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}

export function factInputFingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function instant(value: string | null | undefined): number {
  return typeof value === 'string' && /(Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
}

function qualityFor(candidate: DeviceSummaryCandidate): CandidateQuality {
  const from = instant(candidate.bedAt);
  const to = instant(candidate.finalRiseAt);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return { coverageRatio: null, observedMinutes: null, windowMinutes: null };
  const intervals = candidate.observedIntervals.map((interval) => ({ from: Math.max(from, instant(interval.startAt)), to: Math.min(to, instant(interval.endAt)) }))
    .filter((interval) => Number.isFinite(interval.from) && Number.isFinite(interval.to) && interval.to > interval.from)
    .sort((a, b) => a.from - b.from || a.to - b.to);
  let observedMs = 0;
  let right = from;
  for (const interval of intervals) {
    observedMs += Math.max(0, interval.to - Math.max(interval.from, right));
    right = Math.max(right, interval.to);
  }
  return { coverageRatio: observedMs / (to - from), observedMinutes: observedMs / 60_000, windowMinutes: (to - from) / 60_000 };
}

/** 该校验只认可同一会话的已证明边界；首末收到采样不能充当卧床/起床时刻。 */
export function validateSummaryCandidate(
  candidate: DeviceSummaryCandidate,
  binding: Pick<BoundFactDevice, 'bindingId' | 'boundAt'> | null,
  policy: SummaryAdapterPolicy | null,
  now = new Date(),
): { reason: CandidateRejection | null; quality: CandidateQuality } {
  const quality = qualityFor(candidate);
  const result = (reason: CandidateRejection | null) => ({ reason, quality });
  if (!binding || binding.bindingId !== candidate.bindingId) return result('binding_changed');
  if (!policy?.verified || policy.adapter_id !== candidate.adapterId || policy.algorithm_version !== candidate.algorithmVersion) return result('source_unverified');
  if (!candidate.mainSleep) return result('no_eligible_device_session');
  if (!candidate.sessionClosed) return result('session_open');
  if (!candidate.personConfirmed) return result('ambiguous_person');
  if (candidate.bedAt == null || candidate.finalRiseAt == null || candidate.tibMin == null || candidate.tstMin == null) return result('missing_metrics');
  const from = instant(candidate.bedAt);
  const to = instant(candidate.finalRiseAt);
  const tib = candidate.tibMin;
  const tst = candidate.tstMin;
  if (![from, to, tib, tst].every(Number.isFinite) || tib < 60 || tib > 1080 || tst < 0 || tst > tib || to <= from
    || to > now.getTime() + 120_000 || Math.abs((to - from) / 60_000 - tib) > 1
    || shanghaiToday(new Date(to)) !== candidate.nightDate) return result('invalid_metrics');
  if (from < Date.parse(binding.boundAt)) return result('binding_changed');
  const durations = [candidate.solMin, candidate.wasoMin, candidate.emaMin];
  if (durations.some((value) => value != null && (!Number.isFinite(value) || value < 0))
    || durations.reduce<number>((sum, value) => sum + (value ?? 0), 0) > tib - tst + 1) return result('invalid_metrics');
  const onset = candidate.sleepOnsetAt == null ? null : instant(candidate.sleepOnsetAt);
  const wake = candidate.finalWakeAt == null ? null : instant(candidate.finalWakeAt);
  if ((onset != null && (!Number.isFinite(onset) || onset < from || onset > to))
    || (wake != null && (!Number.isFinite(wake) || wake < from || wake > to))
    || (onset != null && wake != null && onset > wake)
    || (wake != null && candidate.emaMin != null && Math.abs((to - wake) / 60_000 - candidate.emaMin) > 1)) return result('invalid_metrics');
  if (candidate.observedIntervals.some((interval) => !Number.isFinite(instant(interval.startAt)) || !Number.isFinite(instant(interval.endAt))
    || instant(interval.endAt) <= instant(interval.startAt))) return result('invalid_metrics');
  const beginsAtBoundary = candidate.observedIntervals.some((interval) => instant(interval.startAt) <= from && instant(interval.endAt) > from);
  const endsAtBoundary = candidate.observedIntervals.some((interval) => instant(interval.endAt) >= to && instant(interval.startAt) < to);
  if (!beginsAtBoundary || !endsAtBoundary || quality.coverageRatio == null || quality.coverageRatio < policy.min_coverage) return result('coverage_low');
  return result(null);
}

/** 仅由部署配置/可信服务端验收流程调用，未暴露给普通 App API。 */
export async function setSummaryAdapterPolicy(
  input: { adapterId: string; algorithmVersion: string; verified: boolean; verificationRef: string; verifiedBy: string; minCoverage?: number },
  q: SqlQuery = query,
): Promise<void> {
  const coverage = input.minCoverage ?? 0.9;
  if (![input.adapterId, input.algorithmVersion, input.verificationRef, input.verifiedBy].every((value) => value.trim().length > 0)
    || !Number.isFinite(coverage) || coverage <= 0 || coverage > 1) throw new Error('invalid_summary_adapter_policy');
  await q(`INSERT INTO cbti_summary_adapter_policies (adapter_id, algorithm_version, verified, verification_ref, verified_by, min_coverage)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (adapter_id, algorithm_version) DO UPDATE SET verified = EXCLUDED.verified,
    verification_ref = EXCLUDED.verification_ref, verified_by = EXCLUDED.verified_by, min_coverage = EXCLUDED.min_coverage, updated_at = NOW()`,
  [input.adapterId, input.algorithmVersion, input.verified, input.verificationRef, input.verifiedBy, coverage]);
}

/** 只能由已校验来源的服务端适配器调用；普通同步与普通客户端没有此写入口。 */
export async function upsertTrustedDeviceSummary(candidate: DeviceSummaryCandidate, connection?: SqlQuery) {
  const save = async (q: SqlQuery) => {
    if (!candidate.userId || !candidate.bindingId || !candidate.sessionId || !candidate.adapterId || !candidate.algorithmVersion || !candidate.evidenceRef
      || !Number.isInteger(candidate.summaryRevision) || candidate.summaryRevision < 1 || !Array.isArray(candidate.observedIntervals)
      || !/^\d{4}-\d{2}-\d{2}$/.test(candidate.nightDate)
      || !Number.isFinite(Date.parse(`${candidate.nightDate}T00:00:00Z`))
      || new Date(`${candidate.nightDate}T00:00:00Z`).toISOString().slice(0, 10) !== candidate.nightDate) throw new Error('invalid_summary_identity');
    if (candidate.deviceKind === 'radar') {
      await q('SELECT mac FROM radar_device_bindings WHERE user_id = $1 AND mac = $2 AND radar_number = $3 FOR SHARE',
        [candidate.userId, candidate.deviceId, candidate.radarNumber ?? 1]);
    } else {
      const owners = await q<{ user_id: string }>('SELECT user_id FROM iot_device_bindings WHERE sn = $1 FOR SHARE', [candidate.deviceId]);
      if (owners.rows.some((row) => row.user_id !== candidate.userId)) throw new Error('device_not_bound');
    }
    const binding = await findFactBinding(candidate.userId, {
      kind: candidate.deviceKind, id: candidate.deviceId, radarNumber: candidate.radarNumber, productKey: candidate.productKey,
    }, q);
    if (!binding || binding.bindingId !== candidate.bindingId) throw new Error('device_not_bound');
    const fingerprint = factInputFingerprint(candidate);
    const result = await q<{ id: string; input_fingerprint: string }>(`INSERT INTO cbti_device_source_summaries
      (user_id, binding_id, device_kind, device_id, device_channel, night_date, adapter_id, algorithm_version, session_id, summary_revision, candidate_json, input_fingerprint)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT (user_id, binding_id, adapter_id, algorithm_version, session_id, summary_revision)
      DO UPDATE SET input_fingerprint = cbti_device_source_summaries.input_fingerprint RETURNING id, input_fingerprint`,
    [candidate.userId, candidate.bindingId, binding.kind, binding.id, binding.kind === 'radar' ? String(binding.radarNumber) : binding.productKey ?? '',
      candidate.nightDate, candidate.adapterId, candidate.algorithmVersion, candidate.sessionId, candidate.summaryRevision, JSON.stringify(candidate), fingerprint]);
    if (result.rows[0]!.input_fingerprint !== fingerprint) throw new Error('summary_revision_conflict');
    return { summaryId: result.rows[0]!.id, inputFingerprint: fingerprint };
  };
  return connection ? save(connection) : withTransaction(save);
}
