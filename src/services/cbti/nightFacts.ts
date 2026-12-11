import { addCivilDays, shanghaiToday, toDateOnly } from '../../utils/civilDate.js';
import type { SqlQuery } from '../../db/client.js';
import { nightMetrics, type CbtiDiaryCore } from './engine.js';
import { factDeviceKey, listBoundFactDevices, type BoundFactDevice } from './factDevices.js';
import {
  factInputFingerprint, validateSummaryCandidate, type CandidateQuality, type CandidateRejection,
  type DeviceSummaryCandidate, type SummaryAdapterPolicy,
} from './summaryCandidates.js';

export type NightFactReason = 'missing_diary' | 'invalid_diary' | 'special_night' | 'role_unconfigured'
  | 'device_summary_unverified' | 'awaiting_sync' | 'paused' | 'ambiguous_session' | CandidateRejection | null;

export interface NightFact {
  nightDate: string;
  mode: 'device' | 'diary';
  state: 'included' | 'waiting' | 'excluded';
  reason: NightFactReason;
  source: { kind: string; deviceId: string; role: 'primary_sleep' | 'primary_vitals' } | null;
  metrics: { tibMin: number; tstMin: number; solMin: number | null; wasoMin: number | null; bedTime?: string | null; wakeTime?: string | null; emaMin?: number | null } | null;
  quality?: CandidateQuality;
  sourceEvidence?: {
    summaryId: string; sessionId: string; summaryRevision: number; adapterId: string; algorithmVersion: string;
    bindingId: string; bedAt: string; finalRiseAt: string;
  } | null;
  factRevision?: number;
  inputFingerprint?: string;
  /** 设备指标只由可信且已准入的同一会话提供，日记仅补主观感受。 */
  core: CbtiDiaryCore | null;
}

export interface FactDevice {
  kind: string;
  id: string;
  role?: 'primary_sleep' | 'primary_vitals';
  radarNumber?: number;
  productKey?: string;
  bindingId?: string;
  boundAt?: string;
  side?: 'left' | 'right' | 'center';
  sharedBed?: boolean;
}

interface FactPlan {
  id: string;
  user_id: string;
  cycle_id: number;
  devices_json: FactDevice[];
  fact_policy_version: number;
}

interface FactCandidate {
  summaryId: string;
  candidate: DeviceSummaryCandidate;
  validation: { reason: CandidateRejection | null; quality: CandidateQuality };
}

const EMPTY_QUALITY: CandidateQuality = { coverageRatio: null, observedMinutes: null, windowMinutes: null };

function hm(at: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at));
}

/** 旧轮保留日记口径。新设备夜始终禁止以手填时间补齐设备缺测。 */
export function deriveNightFact(
  nightDate: string,
  diary: CbtiDiaryCore | undefined,
  devices: FactDevice[],
  policyVersion: number,
  today: string,
  candidates: FactCandidate[] = [],
  diagnostics: ReadonlyMap<string, NightFactReason> = new Map(),
): NightFact {
  if (policyVersion < 2 || devices.length === 0) {
    const metrics = diary ? nightMetrics(diary) : null;
    const reason = !diary ? 'missing_diary' : diary.special ? 'special_night' : !metrics ? 'invalid_diary' : null;
    return { nightDate, mode: 'diary', state: reason ? 'excluded' : 'included', reason, source: null,
      metrics: reason || !metrics ? null : { tibMin: metrics.tibMin, tstMin: metrics.tstMin, solMin: diary!.solMin, wasoMin: diary!.wasoMin },
      core: diary ?? null };
  }
  const primary = devices.find((device) => device.role === 'primary_sleep')
    ?? (devices.length === 1 ? devices[0] : undefined);
  const vitals = devices.find((device) => device.role === 'primary_vitals');
  const ordered = [primary, vitals].filter((device): device is FactDevice => !!device)
    .filter((device, index, list) => list.findIndex((other) => factDeviceKey(other) === factDeviceKey(device)) === index);
  const first = ordered[0];
  const sourceOf = (device: FactDevice): NonNullable<NightFact['source']> => ({ kind: device.kind, deviceId: device.id, role: device.role ?? 'primary_sleep' });
  const rejected = (reason: NightFactReason, device = first, quality = EMPTY_QUALITY): NightFact => ({
    nightDate, mode: 'device', state: reason === 'awaiting_sync' || reason === 'session_open' ? 'waiting' : 'excluded', reason,
    source: device ? sourceOf(device) : null, metrics: null, quality, sourceEvidence: null, core: null,
  });
  if (!first) return rejected('role_unconfigured');
  let firstFailure: NightFact | null = null;
  for (const device of ordered) {
    const matches = candidates.filter((row) => row.candidate.nightDate === nightDate
      && factDeviceKey({ kind: row.candidate.deviceKind, id: row.candidate.deviceId, radarNumber: row.candidate.radarNumber, productKey: row.candidate.productKey }) === factDeviceKey(device));
    const eligible = matches.filter((row) => row.validation.reason == null
      && (!device.sharedBed || (device.side != null && row.candidate.side === device.side)));
    if (eligible.length > 1) {
      firstFailure ??= rejected('ambiguous_session', device);
      continue;
    }
    const selected = eligible[0];
    if (selected) {
      const c = selected.candidate;
      const bedTime = hm(c.bedAt!);
      const wakeTime = hm(c.finalRiseAt!);
      return {
        nightDate, mode: 'device', state: diary?.special ? 'excluded' : 'included', reason: diary?.special ? 'special_night' : null,
        source: sourceOf(device), quality: selected.validation.quality,
        sourceEvidence: { summaryId: selected.summaryId, sessionId: c.sessionId, summaryRevision: c.summaryRevision,
          adapterId: c.adapterId, algorithmVersion: c.algorithmVersion, bindingId: c.bindingId, bedAt: c.bedAt!, finalRiseAt: c.finalRiseAt! },
        metrics: diary?.special ? null : { tibMin: c.tibMin!, tstMin: c.tstMin!, solMin: c.solMin ?? null, wasoMin: c.wasoMin ?? null,
          emaMin: c.emaMin ?? null, bedTime, wakeTime },
        core: { nightDate, bedTime, wakeTime, solMin: c.solMin ?? null, wasoMin: c.wasoMin ?? null, emaMin: c.emaMin ?? null,
          sleepiness: diary?.sleepiness ?? null, special: diary?.special ?? null, deviceMetrics: { tibMin: c.tibMin!, tstMin: c.tstMin! } },
      };
    }
    const failed = matches[0];
    const reason = device.sharedBed && (device.side == null || matches.some((row) => row.validation.reason == null)) ? 'ambiguous_person'
      : failed?.validation.reason ?? diagnostics.get(factDeviceKey(device))
        ?? (device.kind === 'unknown' ? 'source_unverified' : nightDate >= today ? 'awaiting_sync' : 'device_summary_unverified');
    firstFailure ??= rejected(reason, device, failed?.validation.quality);
  }
  if (diary?.special) return rejected('special_night');
  return firstFailure!;
}

async function sourceDiagnostics(devices: FactDevice[], from: string, to: string, q: SqlQuery) {
  const byNight = new Map<string, Map<string, NightFactReason>>();
  const add = (date: string, device: FactDevice) => {
    const reasons = byNight.get(date) ?? new Map<string, NightFactReason>();
    reasons.set(factDeviceKey(device), 'missing_metrics');
    byNight.set(date, reasons);
  };
  const iot = devices.filter((device) => ['cis_ib', 'cis_iswb', 'cis_ip'].includes(device.kind));
  if (iot.length) {
    const { rows } = await q<{ sn: string; product_key: string; night_date: Date | string }>(
      `SELECT sn, product_key, night_date FROM iot_sleep_sessions WHERE sn = ANY($1::text[]) AND night_date >= $2 AND night_date <= $3`,
      [[...new Set(iot.map((device) => device.id))], from, to]);
    // 现有 CIS 摘要只有睡眠边界/区间内部覆盖，缺乏整夜卧床边界证明，不能直接准入。
    for (const row of rows) {
      const night = toDateOnly(row.night_date);
      if (!night) continue;
      const windowStart = Date.parse(`${addCivilDays(night, -1)}T12:00:00+08:00`);
      for (const device of iot) {
        if (device.id === row.sn && device.kind === row.product_key && Date.parse(device.boundAt ?? '') <= windowStart - 90_000) {
          add(night, device);
        }
      }
    }
  }
  const radars = devices.filter((device) => device.kind === 'radar');
  if (radars.length) {
    const { rows } = await q<{ mac: string; radar_number: number; night_date: Date | string; sdate: Date | null }>(
      `SELECT mac, radar_number, sdate, (edate AT TIME ZONE 'Asia/Shanghai')::date AS night_date FROM radar_sleep_reports
       WHERE mac = ANY($1::text[]) AND (edate AT TIME ZONE 'Asia/Shanghai')::date >= $2 AND (edate AT TIME ZONE 'Asia/Shanghai')::date <= $3`,
      [[...new Set(radars.map((device) => device.id))], from, to]);
    // 正式报告原始字段未完成厂家语义/覆盖率核验；不把空值转换为零或将睡眠起止当成卧床。
    for (const row of rows) for (const device of radars.filter((device) => device.id === row.mac &&
      (device.radarNumber ?? 1) === row.radar_number && row.sdate != null &&
      Number(new Date(row.sdate)) >= Date.parse(device.boundAt ?? ''))) add(toDateOnly(row.night_date)!, device);
  }
  return byNight;
}

async function persistFact(plan: FactPlan, fact: NightFact, q: SqlQuery): Promise<NightFact> {
  const fingerprint = factInputFingerprint(fact);
  const saved = await q<{ fact_revision: number }>(`INSERT INTO cbti_night_facts
    (plan_id, cycle_id, night_date, input_fingerprint, fact_json) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (plan_id, cycle_id, night_date) DO UPDATE SET
      fact_revision = CASE WHEN cbti_night_facts.input_fingerprint = EXCLUDED.input_fingerprint THEN cbti_night_facts.fact_revision ELSE cbti_night_facts.fact_revision + 1 END,
      input_fingerprint = EXCLUDED.input_fingerprint, fact_json = EXCLUDED.fact_json,
      updated_at = CASE WHEN cbti_night_facts.input_fingerprint = EXCLUDED.input_fingerprint THEN cbti_night_facts.updated_at ELSE NOW() END
    RETURNING fact_revision`, [plan.id, plan.cycle_id, fact.nightDate, fingerprint, JSON.stringify(fact)]);
  const revision = saved.rows[0]!.fact_revision;
  await q(`INSERT INTO cbti_night_fact_revisions (plan_id, cycle_id, night_date, fact_revision, input_fingerprint, fact_json)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [plan.id, plan.cycle_id, fact.nightDate, revision, fingerprint, JSON.stringify(fact)]);
  return { ...fact, factRevision: revision, inputFingerprint: fingerprint };
}

export async function loadNightFacts(
  plan: FactPlan,
  entries: CbtiDiaryCore[],
  from: string,
  to: string,
  today: string,
  q: SqlQuery,
  options: { asOf?: Date; persist?: boolean } = {},
): Promise<NightFact[]> {
  const { rows } = await q<{ effective_night_date: Date | string; devices_json: FactDevice[] }>(
    `SELECT effective_night_date, devices_json FROM cbti_plan_device_history
     WHERE plan_id = $1 AND cycle_id = $2 AND effective_night_date <= $3 ORDER BY effective_night_date`,
    [plan.id, plan.cycle_id, to]);
  const history = rows.map((row) => ({ date: toDateOnly(row.effective_night_date)!, devices: row.devices_json }));
  const byNight = new Map(entries.map((entry) => [entry.nightDate, entry]));
  const now = options.asOf ?? new Date();
  const bindings = plan.fact_policy_version >= 2 ? await listBoundFactDevices(plan.user_id, q) : [];
  const summaries = plan.fact_policy_version >= 2 ? await q<{
    id: string; candidate_json: DeviceSummaryCandidate; adapter_id: string; algorithm_version: string; verified: boolean | null; min_coverage: number | null;
  }>(`SELECT DISTINCT ON (s.binding_id, s.device_kind, s.device_id, s.device_channel, s.adapter_id, s.session_id)
      s.id, s.candidate_json, s.adapter_id, s.algorithm_version, p.verified, p.min_coverage
     FROM cbti_device_source_summaries s LEFT JOIN cbti_summary_adapter_policies p
       ON p.adapter_id = s.adapter_id AND p.algorithm_version = s.algorithm_version
     WHERE s.user_id = $1 AND s.night_date >= $2 AND s.night_date <= $3 AND s.received_at <= $4
     ORDER BY s.binding_id, s.device_kind, s.device_id, s.device_channel, s.adapter_id, s.session_id, s.summary_revision DESC, s.received_at DESC`,
  [plan.user_id, from, to, now]) : { rows: [] };
  const allDevices = history.length ? history.flatMap((row) => row.devices) : plan.devices_json;
  const diagnostics = plan.fact_policy_version >= 2 ? await sourceDiagnostics(allDevices, from, to, q) : new Map<string, Map<string, NightFactReason>>();
  const facts: NightFact[] = [];
  let historyIndex = 0;
  let devices: FactDevice[] = history.length > 0 ? [] : plan.devices_json;
  for (let nightDate = from; nightDate <= to; nightDate = addCivilDays(nightDate, 1)) {
    while (historyIndex < history.length && history[historyIndex]!.date <= nightDate) devices = history[historyIndex++]!.devices;
    const candidates: FactCandidate[] = summaries.rows.filter((row) => row.candidate_json.nightDate === nightDate).map((row) => {
      const candidate = row.candidate_json;
      const device = devices.find((item) => factDeviceKey(item) === factDeviceKey({ kind: candidate.deviceKind, id: candidate.deviceId, radarNumber: candidate.radarNumber, productKey: candidate.productKey }));
      // 已归档且属于当晚原绑定的候选可供原用户查看；换绑后的新候选不能混入旧夜。
      const binding = device?.bindingId && device.boundAt
        ? { bindingId: device.bindingId, boundAt: device.boundAt }
        : bindings.find((item) => factDeviceKey(item) === factDeviceKey({ kind: candidate.deviceKind, id: candidate.deviceId, radarNumber: candidate.radarNumber, productKey: candidate.productKey })) ?? null;
      const policy: SummaryAdapterPolicy | null = row.verified == null ? null : { adapter_id: row.adapter_id, algorithm_version: row.algorithm_version,
        verified: row.verified, min_coverage: Number(row.min_coverage) };
      return { summaryId: row.id, candidate, validation: validateSummaryCandidate(candidate, binding, policy, now) };
    });
    const fact = deriveNightFact(nightDate, byNight.get(nightDate), devices, plan.fact_policy_version, today, candidates, diagnostics.get(nightDate));
    facts.push(options.persist === false ? fact : await persistFact(plan, fact, q));
  }
  return facts;
}
