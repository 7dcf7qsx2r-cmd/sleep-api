import { EPOCH_MS, QUALITY_MIN_SAMPLES, finiteNumber } from './iotSleepEpochMath.js';

export type ReportingMode = 'legacy' | 'adaptive' | 'high_frequency';
export type ReportingTarget = 'high' | 'low';
export type ReportingObserved = ReportingTarget | 'unknown';
export type ReportingOccupancy = 'occupied' | 'empty' | 'unknown';
export type ReportingConnection = 'online' | 'offline' | 'unknown';
export type ReportingState = 'unmanaged' | 'observing' | 'pending' | 'verified' | 'failed';

export interface ReportingSample {
  receivedAtMs: number;
  topic: string;
  raw: unknown;
}

export interface ReportingPressureBaseline {
  left: number;
  right: number;
}

export interface ReportingAssessment {
  observed: ReportingObserved;
  observedAtMs: number | null;
  occupancy: ReportingOccupancy;
  occupancyAtMs: number | null;
  emptySinceMs: number | null;
  lastOccupiedAtMs: number | null;
  monitoringEvidenceAtMs: number | null;
  pressureBaseline: ReportingPressureBaseline | null;
}

export const REPORTING_SAMPLE_WINDOW_MS = 12 * 60_000;
export const REPORTING_EMPTY_BEFORE_LOW_MS = 10 * 60_000;
export const REPORTING_OCCUPANCY_TTL_MS = 90_000;
export const REPORTING_MAX_ATTEMPTS = 4;
const HIGH_FRESH_MS = 6_000;
const HIGH_MAX_GAP_SECONDS = 5;
const LOW_MIN_GAP_MS = 40_000;
const LOW_MAX_GAP_MS = 85_000;
const DIRECT_TELEMETRY = /\/(?:thing\/(?:event\/)?property\/post|up\/(?:realtime|property|telemetry|status))$/;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function paramsOf(raw: unknown): Record<string, unknown> | null {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  const root = record(value);
  return root ? record(root.params) ?? record(root.payload) ?? root : null;
}

function at(array: unknown, index: number): number | null {
  return Array.isArray(array) ? finiteNumber(array[index]) : null;
}

function pressure(left: unknown, right: unknown): ReportingPressureBaseline | null {
  const leftPa = finiteNumber(left);
  const rightPa = finiteNumber(right);
  return leftPa != null && leftPa > 0 && rightPa != null && rightPa > 0
    ? { left: leftPa, right: rightPa }
    : null;
}

function pressureMargin(reference: number): number {
  return Math.max(60, Math.min(180, reference * 0.12));
}

function nearBaseline(value: ReportingPressureBaseline, baseline: ReportingPressureBaseline): boolean {
  return Math.abs(value.left - baseline.left) <= pressureMargin(baseline.left)
    && Math.abs(value.right - baseline.right) <= pressureMargin(baseline.right);
}

function raisedPressure(value: ReportingPressureBaseline, baseline: ReportingPressureBaseline): boolean {
  return value.left - baseline.left > pressureMargin(baseline.left)
    || value.right - baseline.right > pressureMargin(baseline.right);
}

interface Evidence {
  atMs: number;
  live: boolean;
  cadence: boolean;
  /** Empty from an event alone never establishes continuous empty telemetry. */
  reportedPresence: boolean | null;
  livePresence: boolean | null;
  vitalsPresent: boolean;
  vitalsExplicitlyZero: boolean;
  pressure: ReportingPressureBaseline | null;
  actuating: boolean;
}

function presence(value: unknown): boolean | null {
  const marker = finiteNumber(value);
  return marker === 1 ? true : marker === 0 ? false : null;
}

function pairedPresence(left: number | null, right: number | null, empty: number): boolean | null {
  if (left === 1 || right === 1) return true;
  return left === empty && right === empty ? false : null;
}

function extractEvidence(productKey: string, sample: ReportingSample): Evidence | null {
  if (!DIRECT_TELEMETRY.test(sample.topic)) return null;
  const params = paramsOf(sample.raw);
  if (!params) return null;
  const report = record(params.SleepReportNew) ?? record(params.sleepReportNew);
  switch (productKey) {
    case 'cis_ip': {
      const status = record(params.deviceStatus);
      const livePresence = presence(status?.person);
      const reportedPresence = presence(report?.person);
      const heart = finiteNumber(status?.heart);
      const breathing = finiteNumber(status?.breathing);
      return status || reportedPresence === true ? {
        atMs: sample.receivedAtMs,
        live: status != null,
        cadence: livePresence != null,
        livePresence,
        reportedPresence,
        vitalsPresent: (heart ?? 0) > 0 || (breathing ?? 0) > 0,
        vitalsExplicitlyZero: heart === 0 && breathing === 0,
        pressure: pressure(status?.pressureLeft, status?.pressureRight),
        actuating: [status?.gasbagStatusLeft, status?.gasbagStatusRight, status?.workMode]
          .some(value => (finiteNumber(value) ?? 0) !== 0),
      } : null;
    }
    case 'cis_ib': {
      const sides = params.airbagsPerson;
      const vitals = params.HR ?? params.hr;
      const ibReport = report?.ibNew ?? params.ibNew;
      const live = Array.isArray(sides) || Array.isArray(vitals) || Array.isArray(params.airbagsPressure);
      const cadence = [0, 1].some(index => at(sides, index) != null)
        || [0, 1, 3, 4].some(index => at(vitals, index) != null)
        || (Array.isArray(params.airbagsPressure)
          && params.airbagsPressure.some(value => finiteNumber(value) != null));
      const reportedPresence = pairedPresence(at(ibReport, 0), at(ibReport, 6), 0);
      return live || reportedPresence === true ? {
        atMs: sample.receivedAtMs,
        live,
        cadence,
        livePresence: pairedPresence(at(sides, 0), at(sides, 1), 2),
        reportedPresence,
        vitalsPresent: [0, 1, 3, 4].some(index => (at(vitals, index) ?? 0) > 0),
        vitalsExplicitlyZero: false,
        pressure: null,
        actuating: false,
      } : null;
    }
    case 'cis_iswb': {
      const vitals = params.heartData;
      const iswbReport = report?.ISWBSleepReport ?? report?.iswbSleepReport
        ?? params.ISWBSleepReport ?? params.iswbSleepReport;
      const pressureValue = pressure(params.pressureLeft, params.pressureRight);
      const cadence = [0, 1, 3, 4].some(index => at(vitals, index) != null)
        || finiteNumber(params.pressureLeft) != null
        || finiteNumber(params.pressureRight) != null;
      const live = cadence || Array.isArray(vitals);
      const reportedPresence = pairedPresence(at(iswbReport, 0), at(iswbReport, 5), 0);
      return live || reportedPresence != null ? {
        atMs: sample.receivedAtMs,
        live,
        cadence,
        livePresence: null,
        reportedPresence,
        vitalsPresent: [0, 1, 3, 4].some(index => (at(vitals, index) ?? 0) > 0),
        vitalsExplicitlyZero: [0, 1, 3, 4].every(index => at(vitals, index) === 0),
        pressure: pressureValue,
        actuating: [params.airbagsMode, params.airbagStatusLeft, params.airbagStatusRight]
          .some(value => (finiteNumber(value) ?? 0) !== 0),
      } : null;
    }
    default:
      return null;
  }
}

function occupancyEvidence(
  productKey: string,
  packet: Evidence,
  recentPresence: boolean | null,
  baseline: ReportingPressureBaseline | null,
): { occupancy: ReportingOccupancy; monitoring: boolean } {
  const report = packet.reportedPresence ?? recentPresence;
  const loaded = packet.pressure != null && baseline != null && raisedPressure(packet.pressure, baseline);
  // #5 Opposed sources and apparent physiology must protect the monitoring session.
  if ((packet.livePresence === false && (report === true || packet.vitalsPresent || loaded))
    || (packet.livePresence === true && packet.reportedPresence === false)) {
    return { occupancy: 'unknown', monitoring: true };
  }
  if (packet.livePresence === true || report === true || (productKey === 'cis_iswb' && packet.vitalsPresent)) {
    return { occupancy: 'occupied', monitoring: true };
  }
  if (productKey === 'cis_ib' && packet.livePresence === false) {
    return { occupancy: 'empty', monitoring: false };
  }
  if (((productKey === 'cis_ip' && packet.livePresence === false)
    || (productKey === 'cis_iswb' && report === false))
    && packet.vitalsExplicitlyZero && !packet.actuating && packet.pressure && baseline
    && nearBaseline(packet.pressure, baseline)) {
    return { occupancy: 'empty', monitoring: false };
  }
  return { occupancy: 'unknown', monitoring: packet.vitalsPresent || loaded };
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2;
}

function learnPillowBaseline(packets: readonly Evidence[], nowMs: number): ReportingPressureBaseline | null {
  let tail: Evidence[] = [];
  let lastLive = Number.NEGATIVE_INFINITY;
  let lastPresence = Number.NEGATIVE_INFINITY;
  for (const packet of packets) {
    if (packet.reportedPresence === true || packet.livePresence === true || packet.vitalsPresent) {
      lastPresence = packet.atMs;
      tail = [];
    }
    if (!packet.live) continue;
    if (packet.atMs - lastLive > REPORTING_OCCUPANCY_TTL_MS) tail = [];
    lastLive = packet.atMs;
    if (packet.livePresence !== false || !packet.vitalsExplicitlyZero || packet.actuating || !packet.pressure
      || packet.atMs - lastPresence <= REPORTING_OCCUPANCY_TTL_MS) {
      tail = [];
      continue;
    }
    tail.push(packet);
  }
  // #5 Learn each side from a continuous quiet interval, never an absolute pressure cutoff or a single person=0.
  if (tail.length < 8 || nowMs - lastLive > REPORTING_OCCUPANCY_TTL_MS
    || lastLive - tail[0]!.atMs < REPORTING_EMPTY_BEFORE_LOW_MS) return null;
  const medianPressure = {
    left: median(tail.map(packet => packet.pressure!.left)),
    right: median(tail.map(packet => packet.pressure!.right)),
  };
  return tail.every(packet => nearBaseline(packet.pressure!, medianPressure)) ? medianPressure : null;
}

function inferCadence(
  packets: readonly Evidence[], nowMs: number, verifyAfterMs: number | null,
): { observed: ReportingObserved; observedAtMs: number | null } {
  const seconds = new Map<number, number>();
  const counts = new Map<number, number>();
  for (const packet of packets) {
    if (packet.cadence && (verifyAfterMs == null || packet.atMs >= verifyAfterMs)) {
      const second = Math.floor(packet.atMs / 1_000);
      seconds.set(second, packet.atMs);
      counts.set(second, (counts.get(second) ?? 0) + 1);
    }
  }
  const latest = [...seconds.values()].at(-1);
  if (latest == null || nowMs - latest > LOW_MAX_GAP_MS) {
    return { observed: 'unknown', observedAtMs: latest ?? null };
  }
  if (nowMs - latest <= HIGH_FRESH_MS) {
    const latestSecond = Math.floor(latest / 1_000);
    const epochSeconds = EPOCH_MS / 1_000;
    const firstSecond = latestSecond - epochSeconds * 2 + 1;
    let high = true;
    for (let start = firstSecond; start <= latestSecond; start += epochSeconds) {
      let count = 0;
      let gap = 0;
      for (let second = start; second < start + epochSeconds; second++) {
        if (seconds.has(second)) {
          count++;
          gap = 0;
        } else if (++gap > HIGH_MAX_GAP_SECONDS) {
          high = false;
        }
      }
      if (count < QUALITY_MIN_SAMPLES) high = false;
    }
    // #1 Each second contributes at most once and the two full windows must follow the latest command or reconnect.
    if (high && (verifyAfterMs == null || firstSecond * 1_000 >= Math.floor(verifyAfterMs / 1_000) * 1_000)) {
      return { observed: 'high', observedAtMs: latest };
    }
  }
  const lowSamples = [...seconds.values()].slice(-3);
  if (lowSamples.length === 3 && lowSamples.every(atMs => (counts.get(Math.floor(atMs / 1_000)) ?? 0) <= 2)
    && lowSamples.slice(1).every((atMs, index) => {
    const gap = atMs - lowSamples[index]!;
    return gap >= LOW_MIN_GAP_MS && gap <= LOW_MAX_GAP_MS;
  })) {
    return { observed: 'low', observedAtMs: latest };
  }
  return { observed: 'unknown', observedAtMs: latest };
}

export function assessReportingSamples(
  productKey: string,
  samples: readonly ReportingSample[],
  nowMs: number,
  options: {
    pressureBaseline?: ReportingPressureBaseline | null;
    previousTarget?: ReportingTarget | null;
    verifyAfterMs?: number | null;
  } = {},
): ReportingAssessment {
  const packets = samples
    .filter(sample => Number.isFinite(sample.receivedAtMs)
      && sample.receivedAtMs <= nowMs && sample.receivedAtMs >= nowMs - REPORTING_SAMPLE_WINDOW_MS)
    .flatMap(sample => extractEvidence(productKey, sample) ?? [])
    .sort((a, b) => a.atMs - b.atMs);
  const verifyAfter = options.verifyAfterMs ?? null;
  const baseline = pressure(options.pressureBaseline?.left, options.pressureBaseline?.right)
    ?? (productKey === 'cis_ip'
      ? learnPillowBaseline(
        options.previousTarget === 'high' && verifyAfter != null
          ? packets.filter(packet => packet.atMs >= verifyAfter)
          : packets,
        nowMs,
      )
      : null);

  let occupancy: ReportingOccupancy = 'unknown';
  let occupancyAtMs: number | null = null;
  let emptySinceMs: number | null = null;
  let lastEmptyAtMs: number | null = null;
  let lastOccupiedAtMs: number | null = null;
  let monitoringEvidenceAtMs: number | null = null;
  let report: { occupied: boolean; atMs: number } | null = null;

  for (const packet of packets) {
    if (packet.reportedPresence != null) report = { occupied: packet.reportedPresence, atMs: packet.atMs };
    const reportFresh = report && packet.atMs - report.atMs <= REPORTING_OCCUPANCY_TTL_MS ? report.occupied : null;
    if (!packet.live && packet.reportedPresence !== true) continue;
    const classification = occupancyEvidence(productKey, packet, reportFresh, baseline);
    occupancy = classification.occupancy;
    occupancyAtMs = packet.atMs;
    if (classification.monitoring) monitoringEvidenceAtMs = packet.atMs;
    if (occupancy === 'occupied') lastOccupiedAtMs = packet.atMs;
    if (occupancy === 'empty') {
      if (lastEmptyAtMs == null || packet.atMs - lastEmptyAtMs > REPORTING_OCCUPANCY_TTL_MS) emptySinceMs = packet.atMs;
      lastEmptyAtMs = packet.atMs;
    } else {
      emptySinceMs = null;
      lastEmptyAtMs = null;
    }
  }
  if (occupancyAtMs == null || nowMs - occupancyAtMs > REPORTING_OCCUPANCY_TTL_MS) {
    occupancy = 'unknown';
    emptySinceMs = null;
  }
  return {
    ...inferCadence(packets, nowMs, verifyAfter),
    occupancy, occupancyAtMs, emptySinceMs, lastOccupiedAtMs, monitoringEvidenceAtMs, pressureBaseline: baseline,
  };
}

export interface ReportingDecisionInput {
  mode: ReportingMode;
  productKey: string;
  connection: ReportingConnection;
  assessment: ReportingAssessment;
  previousTarget: ReportingTarget | null;
  nowMs: number;
  attemptCount: number;
  lastAttemptAtMs: number | null;
  probeUntilMs?: number | null;
}

export interface ReportingDecision {
  target: ReportingTarget | null;
  state: ReportingState;
  shouldSend: boolean;
  nextAttemptAtMs: number | null;
}

export function decideReportingPolicy(input: ReportingDecisionInput): ReportingDecision {
  const inactive = { target: null, state: 'unmanaged', shouldSend: false, nextAttemptAtMs: null } as const;
  if (input.mode === 'legacy' || !['cis_ip', 'cis_ib', 'cis_iswb'].includes(input.productKey)) return inactive;
  // #2 ISWB's cloud-side occupancy signals need separate validation before adaptive control.
  if (input.mode === 'adaptive' && input.productKey === 'cis_iswb') {
    return { ...inactive, state: 'observing' };
  }
  const { assessment, nowMs, previousTarget } = input;
  let target = previousTarget;
  if (input.mode === 'high_frequency') {
    target = 'high';
  } else if (assessment.occupancy === 'occupied' || (assessment.occupancy === 'unknown'
    && assessment.monitoringEvidenceAtMs != null
    && nowMs - assessment.monitoringEvidenceAtMs <= REPORTING_OCCUPANCY_TTL_MS)) {
    target = 'high';
  } else if (assessment.occupancy === 'empty' && assessment.emptySinceMs != null
    && assessment.occupancyAtMs != null
    && assessment.occupancyAtMs - assessment.emptySinceMs >= REPORTING_EMPTY_BEFORE_LOW_MS) {
    target = 'low';
  } else if (target == null && input.probeUntilMs != null && nowMs < input.probeUntilMs) {
    // #4 An explicit activation may probe. Background startup alone never promotes idle or unknown devices.
    target = 'high';
  }
  if (target == null) return { ...inactive, state: 'observing' };
  if (input.connection !== 'online') return { target, state: 'pending', shouldSend: false, nextAttemptAtMs: null };
  if (assessment.observed === target) {
    return { target, state: 'verified', shouldSend: false, nextAttemptAtMs: null };
  }
  const attempts = target === previousTarget ? Math.max(0, input.attemptCount) : 0;
  const lastAttemptAt = attempts > 0 ? input.lastAttemptAtMs : null;
  // #4 Give minute-mode up to three packets to prove cadence before retrying. An outage is never proof of low.
  const verificationMs = target === 'high' ? 75_000 : 210_000;
  const due = lastAttemptAt == null ? nowMs
    : lastAttemptAt + Math.min(15 * 60_000, verificationMs * 2 ** (attempts - 1));
  if (attempts >= REPORTING_MAX_ATTEMPTS && nowMs >= due) {
    return { target, state: 'failed', shouldSend: false, nextAttemptAtMs: null };
  }
  return { target, state: 'pending', shouldSend: nowMs >= due, nextAttemptAtMs: due };
}
