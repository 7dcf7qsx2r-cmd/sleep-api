import {
  EPOCH_MS,
  QUALITY_MIN_SAMPLES,
  type SleepEpoch,
  type SleepProductKey,
} from './iotSleepEpochMath.js';

export const IN_BED_RATIO = 0.8;
export const ONSET_EPOCHS = 30;
export const WAKE_OFF_BED_EPOCHS = 20;
/** 中途离枕后仍有足够在枕观测时，保留原睡眠会话。 */
export const REENTRY_INBED_EPOCHS = 20;
export const WASO_EPOCHS = 6;
export const MOTION_SLEEP_MAX = 0.2;
export const MOTION_AWAKE = 0.35;
export const MOTION_DEEP_MAX = 0.1;
export const DEEP_STREAK_MAX_EPOCHS = 40;

/**
 * 分期(深/浅/REM)可信门控（仅作用于「体动」旧算法）。
 * 体动单一特征无法可靠区分深睡/浅睡,REM 亦未建模 → 合并为单一「睡眠中」桶。
 * cis_ip 有气压呼吸特征时走 classifyRespiratoryNight，不受此门控影响。
 */
export const STAGING_RELIABLE: Record<SleepProductKey, boolean> = {
  cis_ip: false,
  cis_ib: false,
  cis_iswb: false,
};

// ── 气压呼吸分期（cis_ip）参数 ─────────────────────────────────────────────
/** 呼吸峰显著度 ≥ 该值视为「看得到呼吸」；空枕随机峰 p97 约 10 */
export const RESP_CONTACT_PROM = 20;
/** 相邻 epoch 呼吸率差 ≤ 该值才算稳定呼吸（排除空枕偶发尖峰） */
export const RESP_RATE_TOL = 3;
/** 体动 ≥ 该值（平滑总变差 ≈40Pa）说明有人在枕上动；空枕 p97 ≈19Pa */
export const RESP_CONTACT_MOTION = 0.08;
/**
 * 平均气压高于就近空枕基线 ≥ 该值（Pa）视为头仍压在枕上（侧睡/偏头时固件常误报离枕）。
 * 空枕水平随漏气/补气漂移约 ±40Pa；头压实测抬高 60–600Pa。
 */
export const LEVEL_CONTACT_PA = 80;
export const BASELINE_WINDOW_EPOCHS = 360;
export const BASELINE_MIN_SAMPLES = 20;
export const BASELINE_BLOCK_EPOCHS = 10;
/** 仅凭气压水平（无呼吸/体动/固件在枕佐证）维持在枕的最长时长，防止枕上放物被当成人 */
export const LEVEL_ONLY_MAX_EPOCHS = 180;
/** 气囊动作结束后再屏蔽的 epoch 数（气压回稳） */
export const ACTUATOR_SETTLE_EPOCHS = 2;
export const RESP_ONSET_EPOCHS = 20;
/** 入睡窗口内至少该比例的 epoch 有直接佐证（呼吸可见或固件在枕） */
export const RESP_ONSET_EVIDENCE = 0.3;
export const RESP_MOTION_SLEEP_MAX = 0.1;
export const RESP_MOTION_AWAKE = 0.35;
/** 持续中等体动 ≥ 该 epoch 数判清醒 */
export const RESP_RESTLESS_EPOCHS = 4;
/** 大体动 epoch 之间间隔 ≤ 该数视为同一段动作 */
export const MOVE_CLUSTER_GAP_EPOCHS = 2;
/** 一次动作含大体动 epoch ≥ 该数才算醒来；1～2 个（≤1 分钟）是睡中翻身/挪头 */
export const AWAKE_MOVE_EPOCHS = 3;
/** 大体动后气囊受力改变、气压回稳的时长，期间的中等体动不算持续体动 */
export const POST_MOVE_SETTLE_EPOCHS = 4;
/** 夜醒次数只计 ≥ 该时长的清醒；更短的醒来通常不被记住 */
export const RESP_AWAKENING_EPOCHS = 10;
/** 离枕超过该时长视为两段独立睡眠（如午睡与夜间），取睡得最久的一段 */
export const SESSION_GAP_EPOCHS = 120;
/**
 * 深睡：平滑后呼吸显著度 ≥ 当晚静卧段的 DEEP_QUANTILE 分位（不低于 DEEP_PROM_MIN），
 * 门槛随夜间位置线性升高到 (1 + DEEP_LATE_FACTOR) 倍——深睡集中在前半夜。
 * 显著度受头压位置影响、夜间差异大（实测 p90 54–92），故用夜内相对门槛。
 */
export const DEEP_QUANTILE = 0.8;
export const DEEP_PROM_MIN = 30;
export const DEEP_LATE_FACTOR = 0.5;
export const DEEP_MOTION_MAX = 0.04;
export const DEEP_MIN_EPOCHS = 10;
/** 入睡后至少该时长才可能进入深睡 */
export const DEEP_LATENCY_EPOCHS = 20;
/**
 * REM：入睡 ≥45 分钟后、身体静止、呼吸幅度够（头压实、信号在）但规律性处于当晚低位。
 * 幅度小而无峰是信号弱，不判 REM；大体动后的回稳期不判 REM。
 */
export const REM_QUANTILE = 0.5;
export const REM_PROM_MAX = 25;
export const REM_AMP_MIN = 3;
export const REM_MIN_EPOCHS = 6;
export const REM_LATENCY_EPOCHS = 90;
/** 同类分期之间 ≤ 该 epoch 数的浅睡空隙并入（防碎片化） */
export const STAGE_GAP_FILL_EPOCHS = 2;
const PILLOW_MAX_GAP_EPOCHS = 4;
const PILLOW_GAP_CONTACT_EPOCHS = 2;

export type SleepConfidence = 'low' | 'medium' | 'high';
export type EpochStage = 'off' | 'wake' | 'light' | 'deep' | 'rem' | 'unknown';
export const IOT_SLEEP_ALGORITHM_VERSION = 4;
export type PillowContact = 'on' | 'off' | 'unknown';
export type PillowStage = Exclude<EpochStage, 'off'> | 'asleep_unstaged';
export type PillowMinutes = Record<'sleep' | 'awake' | 'offPillow' | 'missing' | 'indeterminate' | 'deep' | 'light' | 'rem' | 'unstaged', number>;

function emptyPillowMinutes(): PillowMinutes {
  return { sleep: 0, awake: 0, offPillow: 0, missing: 0, indeterminate: 0, deep: 0, light: 0, rem: 0, unstaged: 0 };
}

interface SleepSessionEvidence {
  id: string;
  sleepStart: string;
  sleepEnd: string;
  durationMinutes: number;
  ended: boolean;
}

export interface PillowSleepEstimate {
  nightDate: string;
  sleepStart: string | null;
  sleepEnd: string | null;
  durationMinutes: number;
  deepMinutes: number;
  lightMinutes: number;
  remMinutes: number;
  awakeMinutes: number;
  /** 主睡眠会话内无法判定的时长，单位分钟，保留 30 秒粒度。 */
  unknownMinutes?: number;
  pillowMinutes?: PillowMinutes;
  /** 有睡眠会话在不可续接的数据缺口处中断。 */
  hasUnresolvedGap?: boolean;
  awakenings: number;
  avgHeartRate: number | null;
  avgBreathRate: number | null;
  confidence: SleepConfidence;
  source: SleepProductKey;
  algorithmVersion?: number;
  observedMinutes?: number;
  coverage?: number;
  principalSessionId?: string | null;
  sessions?: SleepSessionEvidence[];
  stageAvailability?: 'unavailable' | 'estimated';
}

export interface EpochStagePoint {
  epochStartMs: number;
  stage: EpochStage;
  dataQuality?: 'valid' | 'insufficient' | 'missing';
  pillowContact?: PillowContact;
  sleepStage?: PillowStage;
  unknownReason?: 'missing_data' | 'insufficient_samples' | 'actuator' | 'contact_uncertain' | 'stage_uncertain';
}

export interface PillowNightClassification {
  estimate: PillowSleepEstimate;
  stages: EpochStagePoint[];
  method: 'respiration' | 'motion';
}

function isUsable(epoch: SleepEpoch): boolean {
  return epoch.quality === 'ok' && epoch.sampleCount >= QUALITY_MIN_SAMPLES;
}

export function isInBedEpoch(epoch: SleepEpoch): boolean {
  return isUsable(epoch) && epoch.inBedRatio >= IN_BED_RATIO;
}

function isQuiet(epoch: SleepEpoch): boolean {
  return epoch.motion < MOTION_SLEEP_MAX;
}

function minutesFromEpochs(count: number): number {
  return Math.round((count * EPOCH_MS) / 60_000);
}

function avg(values: number[]): number | null {
  if (!values.length) return null;
  return values.reduce((sum, n) => sum + n, 0) / values.length;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function quantile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(p * (s.length - 1))]!;
}

function emptyEstimate(nightDate: string, source: SleepProductKey): PillowSleepEstimate {
  return {
    nightDate,
    sleepStart: null,
    sleepEnd: null,
    durationMinutes: 0,
    deepMinutes: 0,
    lightMinutes: 0,
    remMinutes: 0,
    awakeMinutes: 0,
    awakenings: 0,
    avgHeartRate: null,
    avgBreathRate: null,
    confidence: 'low',
    source,
  };
}

function findOnsetIndex(epochs: SleepEpoch[], from = 0): number {
  let streak = 0;
  let start = 0;
  for (let i = from; i < epochs.length; i += 1) {
    const epoch = epochs[i]!;
    if (isInBedEpoch(epoch) && isQuiet(epoch)) {
      if (streak === 0) start = i;
      streak += 1;
      if (streak >= ONSET_EPOCHS) return start;
    } else {
      streak = 0;
    }
  }
  return -1;
}

/**
 * 最终起床点。
 * 一段离枕达到 WAKE_OFF_BED_EPOCHS(10min) 只是「候选」：
 *  - 若其后仍有足够的在枕 epoch（如厕/起夜后重新上床）→ 保留在同一会话，清醒另依体动判定
 *  - 若其后再无实质在枕 → 判为最终起床，返回该段离枕起点
 *  - 离枕达到 SESSION_GAP_EPOCHS（1h）一律视为本段睡眠结束（如午睡后到夜里才再上床）
 * 否则整夜在枕（openEnded）返回 epochs.length。
 */
function findWakeIndex(ordered: SleepEpoch[], inBed: (boolean | null)[], onsetIdx: number): number {
  const inBedAfter = new Array<number>(inBed.length + 1).fill(0);
  for (let i = inBed.length - 1; i >= 0; i -= 1) {
    inBedAfter[i] = inBedAfter[i + 1]! + (inBed[i] && isUsable(ordered[i]!) ? 1 : 0);
  }
  let i = onsetIdx;
  while (i < inBed.length) {
    if (inBed[i] === true) {
      i++;
      continue;
    }
    const start = i;
    while (i < inBed.length && inBed[i] !== true) i++;
    const absence = i - start;
    if (absence < WAKE_OFF_BED_EPOCHS) continue;
    if (absence < SESSION_GAP_EPOCHS && inBedAfter[i]! >= REENTRY_INBED_EPOCHS) continue;

    // #2 持续没有在枕佐证时，即使未知与离枕标志交替，也不能把两段睡眠无限续接。
    // 边沿少数格不确定时，尽量保留到第一段可确认的离枕；无可靠边界则以记录中断处理。
    let consecutiveOff = 0;
    for (let k = start; k < i && k < start + 2 * WAKE_OFF_BED_EPOCHS - 1; k++) {
      consecutiveOff = inBed[k] === false ? consecutiveOff + 1 : 0;
      if (consecutiveOff >= WAKE_OFF_BED_EPOCHS) return k + 1 - consecutiveOff;
    }
    return start;
  }
  return inBed.length;
}

function markBouts(
  flags: boolean[],
  from: number,
  to: number,
  pred: (i: number) => boolean,
  minLen: number,
): number {
  let awakenings = 0;
  let i = from;
  while (i < to) {
    if (!pred(i)) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < to && pred(j)) j += 1;
    if (j - i >= minLen) {
      awakenings += 1;
      for (let k = i; k < j; k += 1) flags[k] = true;
    }
    i = j;
  }
  return awakenings;
}

function confidenceOf(openEnded: boolean, durationMinutes: number): SleepConfidence {
  const hours = durationMinutes / 60;
  if (!openEnded && hours >= 3 && hours <= 12) return 'medium';
  if (openEnded && durationMinutes >= 30) return 'medium';
  return 'low';
}

function sleepEndIso(ordered: SleepEpoch[], onsetIdx: number, wakeIdx: number): string {
  const openEnded = wakeIdx === ordered.length;
  const lastSleep = ordered[Math.max(onsetIdx, wakeIdx - 1)]!;
  const endMs = openEnded
    ? lastSleep.epochStartMs + EPOCH_MS
    : ordered[wakeIdx]?.epochStartMs ?? lastSleep.epochStartMs + EPOCH_MS;
  return new Date(endMs).toISOString();
}

/** 旧算法：仅体动 + 固件在枕标志 */
function classifyMotionNight(
  ordered: SleepEpoch[],
  date: string,
  source: SleepProductKey,
): PillowNightClassification {
  const stages: EpochStagePoint[] = ordered.map((e) => ({
    epochStartMs: e.epochStartMs,
    stage: !isUsable(e) ? 'unknown' : isInBedEpoch(e) ? 'wake' : 'off',
  }));
  // 合格的短缺口保留会话连续性，实际阶段仍为 unknown。
  const inBed = ordered.map((e) => !isUsable(e) || isInBedEpoch(e));
  const candidates: Array<{ estimate: PillowSleepEstimate; ended: boolean }> = [];
  let from = 0;
  while (from < ordered.length) {
    const onsetIdx = findOnsetIndex(ordered, from);
    if (onsetIdx < 0) break;
    const wakeIdx = findWakeIndex(ordered, inBed, onsetIdx);
    candidates.push({ estimate: classifyMotionSession(ordered, date, source, stages, inBed, onsetIdx, wakeIdx), ended: wakeIdx < ordered.length });
    from = Math.max(wakeIdx, onsetIdx + 1);
  }
  return { estimate: selectPrincipal(candidates, date, source), stages, method: 'motion' };
}

function classifyMotionSession(
  ordered: SleepEpoch[], date: string, source: SleepProductKey, stages: EpochStagePoint[], inBed: boolean[],
  onsetIdx: number, wakeIdx: number,
): PillowSleepEstimate {
  const awake = ordered.map(() => false);
  const offBedAwakenings = markBouts(awake, onsetIdx, wakeIdx, (i) => !inBed[i], WASO_EPOCHS);
  const motionAwakenings = markBouts(
    awake,
    onsetIdx,
    wakeIdx,
    (i) => isUsable(ordered[i]!) && inBed[i]! && ordered[i]!.motion >= MOTION_AWAKE,
    WASO_EPOCHS,
  );

  const stagingReliable = STAGING_RELIABLE[source] ?? false;
  let deep = 0;
  let light = 0;
  let awakeCount = 0;
  let deepStreak = 0;
  const hearts: number[] = [];
  const breaths: number[] = [];

  for (let i = onsetIdx; i < wakeIdx; i += 1) {
    const epoch = ordered[i]!;
    if (!isUsable(epoch)) {
      deepStreak = 0;
      continue;
    }
    if (awake[i] || !inBed[i] || epoch.motion >= MOTION_AWAKE) {
      awakeCount += 1;
      deepStreak = 0;
      stages[i]!.stage = inBed[i] ? 'wake' : 'off';
      continue;
    }
    if (epoch.hrMean != null) hearts.push(epoch.hrMean);
    if (epoch.brMean != null) breaths.push(epoch.brMean);
    if (epoch.motion < MOTION_DEEP_MAX && deepStreak < DEEP_STREAK_MAX_EPOCHS) {
      deep += 1;
      deepStreak += 1;
      stages[i]!.stage = stagingReliable ? 'deep' : 'light';
    } else {
      light += 1;
      if (epoch.motion >= MOTION_DEEP_MAX) deepStreak = 0;
      stages[i]!.stage = 'light';
    }
  }

  // 分期可信门控:不可信时把深睡并入「睡眠中」(light),避免向用户呈现虚高深睡;总睡眠 epoch 数不变
  if (!stagingReliable) {
    light = deep + light;
    deep = 0;
  }

  const durationMinutes = minutesFromEpochs(deep + light);
  return {
    nightDate: date || ordered[onsetIdx]!.nightDate,
    sleepStart: new Date(ordered[onsetIdx]!.epochStartMs).toISOString(),
    sleepEnd: sleepEndIso(ordered, onsetIdx, wakeIdx),
    durationMinutes,
    deepMinutes: minutesFromEpochs(deep),
    lightMinutes: minutesFromEpochs(light),
    remMinutes: 0,
    awakeMinutes: minutesFromEpochs(awakeCount),
    awakenings: offBedAwakenings + motionAwakenings,
    avgHeartRate: avg(hearts),
    avgBreathRate: avg(breaths),
    confidence: confidenceOf(wakeIdx === ordered.length, durationMinutes),
    source,
  };
}

function selectPrincipal(candidates: Array<{ estimate: PillowSleepEstimate; ended: boolean }>, date: string, source: SleepProductKey) {
  const tracked = candidates.flatMap(({ estimate, ended }) => estimate.sleepStart && estimate.sleepEnd && estimate.durationMinutes > 0
    ? [{ estimate, session: { id: `${source}:${estimate.sleepStart}`, sleepStart: estimate.sleepStart, sleepEnd: estimate.sleepEnd, durationMinutes: estimate.durationMinutes, ended } }]
    : []);
  const best = [...tracked].sort((a, b) => (b.estimate.pillowMinutes?.sleep ?? b.session.durationMinutes) -
    (a.estimate.pillowMinutes?.sleep ?? a.session.durationMinutes) ||
    Number(b.session.ended) - Number(a.session.ended) || a.session.sleepStart.localeCompare(b.session.sleepStart))[0];
  return {
    ...(best?.estimate ?? emptyEstimate(date, source)),
    principalSessionId: best?.session.id ?? null,
    sessions: tracked.map((item) => item.session),
  };
}

function hasRespirationFeatures(epochs: SleepEpoch[]): boolean {
  return epochs.some((e) => isUsable(e) && e.respProm != null);
}

/** 呼吸峰可信：显著度够，且与相邻 epoch 的呼吸率一致（真实呼吸连续，空枕尖峰孤立） */
function breathingSeen(epochs: SleepEpoch[], i: number, actuator?: boolean[]): boolean {
  const e = epochs[i]!;
  if (!isUsable(e) || e.respProm == null || e.respRate == null || e.respProm < RESP_CONTACT_PROM) return false;
  for (const j of [i - 1, i + 1]) {
    const n = epochs[j];
    if (!n || actuator?.[j] || n.actuating || !isUsable(n) || n.respProm == null || n.respRate == null || n.respProm < RESP_CONTACT_PROM) continue;
    if (Math.abs(n.epochStartMs - e.epochStartMs) !== EPOCH_MS) continue;
    if (Math.abs(n.respRate - e.respRate) <= RESP_RATE_TOL) return true;
  }
  return false;
}

function smoothedProm(epochs: SleepEpoch[], i: number, eligible: boolean[], from: number, to: number): number {
  const vals = [epochs[i]!.respProm!];
  for (const direction of [-1, 1]) {
    for (let step = 1; step <= 2; step++) {
      const k = i + direction * step;
      if (k < from || k >= to || !eligible[k]) break;
      vals.push(epochs[k]!.respProm!);
    }
  }
  return median(vals);
}

/** 大体动按间隔聚成一次次动作，只有持续够长的动作标为清醒 */
function markMovementWake(
  awake: boolean[], from: number, to: number, moving: (i: number) => boolean, missing: boolean[],
): void {
  let i = from;
  while (i < to) {
    if (!moving(i)) {
      i += 1;
      continue;
    }
    let last = i;
    let count = 0;
    for (let j = i; j < to && !missing[j] && j - last <= MOVE_CLUSTER_GAP_EPOCHS + 1; j += 1) {
      if (!moving(j)) continue;
      last = j;
      count += 1;
    }
    if (count >= AWAKE_MOVE_EPOCHS) for (let k = i; k <= last; k += 1) awake[k] = true;
    i = last + 1;
  }
}

/** 把短于 minLen 的 target 段改成 fallback */
function dropShortRuns(stages: PillowStage[], from: number, to: number, target: PillowStage, minLen: number, fallback: PillowStage): void {
  let i = from;
  while (i < to) {
    if (stages[i] !== target) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < to && stages[j] === target) j += 1;
    if (j - i < minLen) for (let k = i; k < j; k += 1) stages[k] = fallback;
    i = j;
  }
}

/** target 段之间夹着的 ≤ maxGap 个浅睡 epoch 并入 target */
function fillShortGaps(stages: PillowStage[], from: number, to: number, target: PillowStage, maxGap: number): void {
  let lastEnd = -1;
  for (let i = from; i < to; i += 1) {
    if (stages[i] !== target) continue;
    if (lastEnd >= 0 && i - lastEnd - 1 > 0 && i - lastEnd - 1 <= maxGap) {
      let allLight = true;
      for (let k = lastEnd + 1; k < i; k += 1) if (stages[k] !== 'light') allLight = false;
      if (allLight) for (let k = lastEnd + 1; k < i; k += 1) stages[k] = target;
    }
    lastEnd = i;
  }
}

type PressureChannel = (e: SleepEpoch) => number | null | undefined;

const CHANNELS: PressureChannel[] = [
  (e) => e.pLeft,
  (e) => e.pRight,
];

/**
 * 就近空枕基线（左右气囊分别求）：固件离枕、无呼吸、气压平稳且非气囊动作的 epoch 是「疑似空枕」，
 * 但头静压在枕上且呼吸弱时也满足这些条件。头压只会抬高气压，故取 ±3h 内疑似空枕
 * 气压的低位（p10）作基线；附近无样本时退回整夜 p10，整夜都无则返回 null。
 */
function emptyBaselines(ordered: SleepEpoch[], actuator: boolean[]): Array<Array<number | null>> {
  const flat: number[] = [];
  ordered.forEach((e, i) => {
    if (
      !actuator[i] && isUsable(e) && e.inBedRatio === 0 && e.motion === 0 &&
      (e.respProm ?? 0) < RESP_CONTACT_PROM
    ) flat.push(i);
  });
  return CHANNELS.map((channel) => {
    const usable = flat.filter((k) => channel(ordered[k]!) != null);
    if (usable.length < BASELINE_MIN_SAMPLES) return ordered.map(() => null);
    const low = (idx: number[]) => {
      const s = idx.map((k) => channel(ordered[k]!)!).sort((a, b) => a - b);
      return s[Math.floor(0.1 * (s.length - 1))]!;
    };
    const nightLow = low(usable);
    // 基线变化缓慢：每 BASELINE_BLOCK_EPOCHS 个 epoch 算一次，块内共用
    const blocks = new Map<number, number>();
    return ordered.map((_, i) => {
      const block = Math.floor(i / BASELINE_BLOCK_EPOCHS);
      const cached = blocks.get(block);
      if (cached != null) return cached;
      const center = block * BASELINE_BLOCK_EPOCHS + BASELINE_BLOCK_EPOCHS / 2;
      const near = usable.filter((k) => Math.abs(k - center) <= BASELINE_WINDOW_EPOCHS);
      const value = near.length >= BASELINE_MIN_SAMPLES ? low(near) : nightLow;
      blocks.set(block, value);
      return value;
    });
  });
}

function aboveEmpty(e: SleepEpoch, i: number, baselines: Array<Array<number | null>>): boolean {
  return CHANNELS.some((channel, c) => {
    const v = channel(e);
    const base = baselines[c]![i];
    return v != null && base != null && v - base >= LEVEL_CONTACT_PA;
  });
}

interface RespSignals {
  actuator: boolean[];
  breathing: boolean[];
  contact: PillowContact[];
}

function respSignals(ordered: SleepEpoch[]): RespSignals {
  let settleThrough = -1;
  const actuator = ordered.map((e, i) => {
    if (e.actuating) settleThrough = i + ACTUATOR_SETTLE_EPOCHS;
    return i <= settleThrough;
  });
  const breathing = ordered.map((_, i) => !actuator[i] && breathingSeen(ordered, i, actuator));
  const baselines = emptyBaselines(ordered, actuator);
  let lastEvidence = -Infinity;
  let lastEmpty = -2;
  const contact: PillowContact[] = ordered.map(() => 'unknown');
  for (const [i, e] of ordered.entries()) {
    if (!isUsable(e) || actuator[i]) continue;
    const elevated = aboveEmpty(e, i, baselines);
    if (e.inBedRatio >= IN_BED_RATIO || breathing[i] || (elevated && e.motion >= RESP_CONTACT_MOTION)) {
      lastEvidence = i;
      contact[i] = 'on';
    } else if (elevated && i - lastEvidence <= LEVEL_ONLY_MAX_EPOCHS) {
      contact[i] = 'on';
    } else if (e.inBedRatio === 0 && e.motion < RESP_CONTACT_MOTION && (e.respProm ?? 0) < RESP_CONTACT_PROM &&
      CHANNELS.every((channel, c) => {
        const pressure = channel(e);
        const baseline = baselines[c]![i];
        return pressure != null && baseline != null && Math.abs(pressure - baseline) < LEVEL_CONTACT_PA;
      })) {
      // #2 两侧均回到空枕基线并连续两格才确认离枕；单格脱离保持未知。
      if (lastEmpty === i - 1) {
        contact[i - 1] = contact[i] = 'off';
        lastEvidence = -Infinity;
      }
      lastEmpty = i;
    }
  }
  return { actuator, breathing, contact };
}

function hasSleepSignal(e: SleepEpoch): boolean {
  return e.pMean != null || e.pLeft != null || e.pRight != null || (e.respRate != null && e.respProm != null);
}

function findPillowOnset(ordered: SleepEpoch[], sig: RespSignals, from: number, respiration: boolean): number {
  const window = respiration ? RESP_ONSET_EPOCHS : ONSET_EPOCHS;
  const motionLimit = respiration ? RESP_MOTION_SLEEP_MAX : MOTION_SLEEP_MAX;
  let streak = 0;
  let witnesses = 0;
  const observed = (i: number) => Number(sig.breathing[i] || isInBedEpoch(ordered[i]!));
  for (let i = from; i < ordered.length; i++) {
    if (sig.contact[i] !== 'on' || !hasSleepSignal(ordered[i]!) || ordered[i]!.motion >= motionLimit) {
      streak = witnesses = 0;
      continue;
    }
    streak++;
    witnesses += observed(i);
    if (streak > window) witnesses -= observed(i - window);
    if (streak >= window && witnesses >= RESP_ONSET_EVIDENCE * window) return i - window + 1;
  }
  return -1;
}

function pillowPoint(e: SleepEpoch, contact: PillowContact, stage: PillowStage, actuator: boolean): EpochStagePoint {
  const dataQuality = isUsable(e) ? 'valid' : e.sampleCount > 0 ? 'insufficient' : 'missing';
  const unknownReason = dataQuality === 'missing' ? 'missing_data' : dataQuality === 'insufficient' ? 'insufficient_samples'
    : actuator ? 'actuator' : contact === 'unknown' ? 'contact_uncertain'
    : contact === 'on' && stage === 'unknown' ? 'stage_uncertain' : undefined;
  // #3 旧客户端只识别旧枚举。精确状态与半分钟汇总使用独立字段。
  const legacy = contact === 'off' ? 'off' : stage === 'asleep_unstaged' ? 'light' : stage;
  return { epochStartMs: e.epochStartMs, stage: legacy, dataQuality, pillowContact: contact, sleepStage: stage,
    ...(unknownReason ? { unknownReason } : {}) };
}

function classifyRespiratoryNight(ordered: SleepEpoch[], date: string, source: SleepProductKey): PillowNightClassification {
  const respiration = hasRespirationFeatures(ordered);
  const sig = respSignals(ordered);
  const presence = sig.contact.map(c => c === 'unknown' ? null : c === 'on');
  const stages: PillowStage[] = ordered.map(() => 'unknown');
  const candidates: Array<{ estimate: PillowSleepEstimate; ended: boolean }> = [];
  let from = 0;
  while (from < ordered.length) {
    const onset = findPillowOnset(ordered, sig, from, respiration);
    if (onset < 0) break;
    const end = findWakeIndex(ordered, presence, onset);
    const ended = end + WAKE_OFF_BED_EPOCHS <= ordered.length &&
      sig.contact.slice(end, end + WAKE_OFF_BED_EPOCHS).every(contact => contact === 'off');
    const estimate = classifyRespSession(ordered, sig, onset, end, stages, date, source, ended);
    candidates.push({ estimate, ended });
    from = Math.max(end, onset + 1);
  }
  return { estimate: selectPrincipal(candidates, date, source), method: respiration ? 'respiration' : 'motion',
    stages: ordered.map((e, i) => pillowPoint(e, sig.contact[i]!, stages[i]!, sig.actuator[i]!)) };
}

function classifyRespSession(
  ordered: SleepEpoch[], sig: RespSignals, onset: number, end: number, stages: PillowStage[],
  date: string, source: SleepProductKey, ended: boolean,
): PillowSleepEstimate {
  const barrier = sig.contact.map(c => c !== 'on');
  const awake = ordered.map(() => false);
  const moving = (i: number) => !barrier[i] && ordered[i]!.motion >= RESP_MOTION_AWAKE;
  const settling = ordered.map(() => false);
  for (let i = onset; i < end; i++) {
    if (!moving(i)) continue;
    for (let k = i + 1; k < end && k <= i + POST_MOVE_SETTLE_EPOCHS && !barrier[k]; k++) settling[k] = true;
  }
  markMovementWake(awake, onset, end, moving, barrier);
  markBouts(awake, onset, end, i => !barrier[i] && !settling[i] && ordered[i]!.motion >= RESP_MOTION_SLEEP_MAX, RESP_RESTLESS_EPOCHS);

  const stageable = ordered.map((e, i) => !barrier[i] && !awake[i] && e.respProm != null &&
    e.respRate != null && (e.respAmp ?? 0) >= REM_AMP_MIN);
  const restingProms = ordered.slice(onset, end).flatMap((e, j) => stageable[onset + j] ? [e.respProm!] : []);
  const deepBase = Math.max(DEEP_PROM_MIN, quantile(restingProms, DEEP_QUANTILE));
  const remGate = Math.min(REM_PROM_MAX, quantile(restingProms, REM_QUANTILE));
  for (let i = onset; i < end; i++) {
    if (barrier[i]) continue;
    const e = ordered[i]!;
    if (awake[i]) stages[i] = 'wake';
    else if (!hasSleepSignal(e)) stages[i] = 'unknown';
    else if (!stageable[i]) stages[i] = 'asleep_unstaged';
    else {
      const prom = smoothedProm(ordered, i, stageable, onset, end);
      const deepGate = deepBase * (1 + DEEP_LATE_FACTOR * (i - onset) / (end - onset));
      if (i - onset >= DEEP_LATENCY_EPOCHS && prom >= deepGate && e.motion < DEEP_MOTION_MAX) stages[i] = 'deep';
      else if (i - onset >= REM_LATENCY_EPOCHS && !settling[i] && prom < remGate && e.motion < RESP_MOTION_SLEEP_MAX) stages[i] = 'rem';
      else stages[i] = 'light';
    }
  }
  fillShortGaps(stages, onset, end, 'deep', STAGE_GAP_FILL_EPOCHS);
  fillShortGaps(stages, onset, end, 'rem', STAGE_GAP_FILL_EPOCHS);
  dropShortRuns(stages, onset, end, 'deep', DEEP_MIN_EPOCHS, 'light');
  dropShortRuns(stages, onset, end, 'rem', REM_MIN_EPOCHS, 'light');

  const minutes = emptyPillowMinutes();
  const breaths: number[] = [];
  const slot = EPOCH_MS / 60_000;
  for (let i = onset; i < end; i++) {
    const e = ordered[i]!;
    const stage = stages[i]!;
    // #1 每格只进一个互斥桶，睡眠总时长从明细求和，避免离枕和缺测重复计时。
    if (!isUsable(e)) minutes.missing += slot;
    else if (sig.contact[i] === 'off') minutes.offPillow += slot;
    else if (stage === 'unknown') minutes.indeterminate += slot;
    else if (stage === 'wake') minutes.awake += slot;
    else {
      minutes[stage === 'asleep_unstaged' ? 'unstaged' : stage] += slot;
      if (sig.breathing[i] && e.respRate != null) breaths.push(e.respRate);
    }
  }
  minutes.sleep = minutes.deep + minutes.light + minutes.rem + minutes.unstaged;
  const awakenings = markBouts(awake, onset, end, i => stages[i] === 'wake', RESP_AWAKENING_EPOCHS);
  return { nightDate: date, sleepStart: new Date(ordered[onset]!.epochStartMs).toISOString(),
    sleepEnd: sleepEndIso(ordered, onset, end), pillowMinutes: minutes,
    durationMinutes: Math.round(minutes.sleep), deepMinutes: Math.round(minutes.deep),
    lightMinutes: Math.round(minutes.light + minutes.unstaged), remMinutes: Math.round(minutes.rem),
    awakeMinutes: Math.round(minutes.awake), unknownMinutes: minutes.missing + minutes.indeterminate, awakenings,
    avgHeartRate: null, avgBreathRate: breaths.length ? median(breaths) : null,
    confidence: confidenceOf(!ended, minutes.sleep), source };
}

function canBridgePillowGap(usable: SleepEpoch[], nextIndex: number, gapEpochs: number): boolean {
  if (!Number.isInteger(gapEpochs) || gapEpochs < 1 || gapEpochs > PILLOW_MAX_GAP_EPOCHS) return false;
  const [left, right] = [usable[nextIndex - 1]!, usable[nextIndex]!];
  for (let step = 0; step < PILLOW_GAP_CONTACT_EPOCHS; step += 1) {
    const beforeIndex = nextIndex - 1 - step;
    const afterIndex = nextIndex + step;
    const before = usable[beforeIndex];
    const after = usable[afterIndex];
    if (!before || !after || before.actuating || after.actuating) return false;
    if (left.epochStartMs - before.epochStartMs !== step * EPOCH_MS
        || after.epochStartMs - right.epochStartMs !== step * EPOCH_MS) return false;
    if (!(isInBedEpoch(before) || breathingSeen(usable, beforeIndex))
        || !(isInBedEpoch(after) || breathingSeen(usable, afterIndex))) return false;
  }
  return true;
}

function unknownSlot(epochStartMs: number, nightDate: string): SleepEpoch {
  // In-memory time slot only. No measurement is interpolated or written to storage.
  return {
    epochStartMs, nightDate, sampleCount: 0, quality: 'low', inBedRatio: 0, motion: 0,
    hrMean: null, hrMin: null, hrStd: null, brMean: null, brStd: null, pMean: null,
    snoreCount: null, snoreDbMax: null, movingFlag: 0,
  };
}

export function classifyPillowNight(
  epochs: SleepEpoch[],
  nightDate?: string,
  source: SleepProductKey = 'cis_ip',
): PillowNightClassification {
  const byTime = new Map<number, SleepEpoch>();
  for (const epoch of epochs) {
    if (!Number.isSafeInteger(epoch.epochStartMs) || Math.abs(epoch.epochStartMs) > 8_640_000_000_000_000) continue;
    const prior = byTime.get(epoch.epochStartMs);
    if (!prior || (isUsable(epoch) && !isUsable(prior)) ||
      (isUsable(epoch) === isUsable(prior) && epoch.sampleCount > prior.sampleCount)) {
      byTime.set(epoch.epochStartMs, epoch);
    }
  }
  const ordered = [...byTime.values()].sort((a, b) => a.epochStartMs - b.epochStartMs);
  const date = nightDate ?? ordered[0]?.nightDate ?? '';
  const blocks: SleepEpoch[][] = [];
  let block: SleepEpoch[] = [];
  const stageByTime = new Map<number, EpochStagePoint>();
  const usable = ordered.filter((epoch) => {
    if (isUsable(epoch)) return true;
    stageByTime.set(epoch.epochStartMs, source === 'cis_ip' ? pillowPoint(epoch, 'unknown', 'unknown', false)
      : { epochStartMs: epoch.epochStartMs, stage: 'unknown' });
    return false;
  });
  for (const [i, epoch] of usable.entries()) {
    const prev = usable[i - 1];
    if (prev && epoch.epochStartMs - prev.epochStartMs !== EPOCH_MS) {
      const gapEpochs = (epoch.epochStartMs - prev.epochStartMs) / EPOCH_MS - 1;
      if (source === 'cis_ip' && canBridgePillowGap(usable, i, gapEpochs)) {
        for (let time = prev.epochStartMs + EPOCH_MS; time < epoch.epochStartMs; time += EPOCH_MS) {
          block.push(byTime.get(time) ?? unknownSlot(time, date));
        }
      } else {
        blocks.push(block);
        block = [];
      }
    }
    block.push(epoch);
  }
  if (block.length) blocks.push(block);

  const parts = blocks.map((segment) => source === 'cis_ip'
    ? classifyRespiratoryNight(segment, date, source)
    : classifyMotionNight(segment, date, source));
  for (const part of parts) for (const stage of part.stages) stageByTime.set(stage.epochStartMs, stage);
  const primary = parts.filter((part) => part.estimate.durationMinutes > 0).sort((a, b) =>
    (b.estimate.pillowMinutes?.sleep ?? b.estimate.durationMinutes) - (a.estimate.pillowMinutes?.sleep ?? a.estimate.durationMinutes) ||
    Number(b.estimate.sessions?.find((s) => s.id === b.estimate.principalSessionId)?.ended ?? false) -
    Number(a.estimate.sessions?.find((s) => s.id === a.estimate.principalSessionId)?.ended ?? false) ||
    String(a.estimate.sleepStart).localeCompare(String(b.estimate.sleepStart)))[0];
  const first = ordered[0]?.epochStartMs;
  const last = ordered[ordered.length - 1]?.epochStartMs;
  const expected = first != null && last != null ? 1 + Math.floor((last - first) / EPOCH_MS) : 0;
  const coverage = expected > 0 ? Math.min(1, usable.length / expected) : 0;
  const estimate = primary?.estimate ?? emptyEstimate(date, source);
  const stages = [...stageByTime.values()].sort((a, b) => a.epochStartMs - b.epochStartMs);
  const pillowGapEvidence = source === 'cis_ip' ? {
    pillowMinutes: estimate.pillowMinutes ?? emptyPillowMinutes(),
    unknownMinutes: estimate.unknownMinutes ?? 0,
    hasUnresolvedGap: parts.some(part => part.estimate.sessions?.some(session =>
      !session.ended && last != null && Date.parse(session.sleepEnd) <= last)),
  } : {};
  return {
    method: primary?.method ?? 'motion', stages,
    estimate: { ...estimate, algorithmVersion: source === 'cis_ip' ? IOT_SLEEP_ALGORITHM_VERSION : 2,
      coverage, observedMinutes: usable.length * EPOCH_MS / 60_000,
      ...pillowGapEvidence,
      confidence: coverage < 0.9 ? 'low' : estimate.confidence,
      stageAvailability: estimate.pillowMinutes && estimate.pillowMinutes.sleep > estimate.pillowMinutes.unstaged ? 'estimated' : 'unavailable',
      principalSessionId: estimate.principalSessionId ?? null,
      sessions: parts.flatMap((part) => part.estimate.sessions ?? []),
    },
  };
}

export function estimatePillowSleep(
  epochs: SleepEpoch[],
  nightDate?: string,
  source: SleepProductKey = 'cis_ip',
): PillowSleepEstimate {
  return classifyPillowNight(epochs, nightDate, source).estimate;
}
