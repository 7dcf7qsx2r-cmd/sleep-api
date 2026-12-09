import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  EPOCH_MS,
  MOTION_CALIBRATION,
  aggregatePillowEpoch,
  respirationFromTicks,
  smoothedMotionPa,
  type PillowTick,
  type SleepEpoch,
} from '../src/services/iotSleepEpochMath.js';
import { classifyPillowNight } from '../src/services/iotSleepEstimate.js';

const T0 = Date.parse('2026-09-09T17:00:00.000Z');

function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648 - 0.5;
  };
}

function pressureTicks(
  startMs: number,
  seconds: number,
  right: (t: number) => number,
  left: (t: number) => number = () => 255,
  extra: Partial<PillowTick> = {},
): PillowTick[] {
  return Array.from({ length: seconds }, (_, t) => ({
    atMs: startMs + t * 1000,
    person: 1,
    heart: 66,
    breathing: 15,
    pressureLeft: Math.round(left(t)),
    pressureRight: Math.round(right(t)),
    actuating: 0 as const,
    ...extra,
  }));
}

describe('气压呼吸提取', () => {
  test('头压气囊上 15 次/分 的呼吸起伏可被检出', () => {
    const noise = seeded(7);
    const ticks = pressureTicks(T0, 120, (t) => 1110 + 12 * Math.sin(2 * Math.PI * 0.25 * t) + 3 * noise());
    const r = respirationFromTicks(ticks, T0 + 120_000);
    assert.ok(r);
    assert.ok(Math.abs(r.rate - 15) < 1, `rate=${r.rate}`);
    assert.ok(r.prom > 50, `prom=${r.prom}`);
  });

  test('空枕（仅 ±1Pa 量化噪声）不应出现显著呼吸峰', () => {
    const noise = seeded(11);
    const ticks = pressureTicks(T0, 120, () => 55 + Math.round(2 * noise()), () => 273 + Math.round(2 * noise()), { person: 0 });
    const r = respirationFromTicks(ticks, T0 + 120_000);
    assert.ok(!r || r.prom < 20, `prom=${r?.prom}`);
  });

  test('呼吸起伏不算体动，翻身算', () => {
    const breathing = pressureTicks(T0, 60, (t) => 1110 + 14 * Math.sin(2 * Math.PI * 0.25 * t));
    const quiet = smoothedMotionPa(breathing, T0 + 30_000)!;
    assert.ok(quiet < 15, `breathing TV=${quiet}`);
    const turn = pressureTicks(T0, 60, (t) => (t < 45 ? 1110 : 300), (t) => (t < 45 ? 255 : 1050));
    const moved = smoothedMotionPa(turn, T0 + 30_000)!;
    assert.ok(moved > 1000, `turn TV=${moved}`);
  });

  test('epoch 聚合带出呼吸特征与左右气压；气囊动作被标记', () => {
    const window = pressureTicks(T0, 120, (t) => 1110 + 12 * Math.sin(2 * Math.PI * 0.25 * t));
    window[100]!.actuating = 1;
    const start = T0 + 90_000;
    const own = window.filter((t) => t.atMs >= start);
    const e = aggregatePillowEpoch(start, own, [], MOTION_CALIBRATION.cis_ip, window);
    assert.ok(e.respRate != null && Math.abs(e.respRate - 15) < 1);
    assert.equal(e.actuating, 1);
    assert.ok(e.pRight != null && Math.abs(e.pRight - 1110) < 15);
    assert.ok(e.motion < 0.05);
  });
});

type Kind = 'sleepRegular' | 'sleep' | 'sideNoFw' | 'levelOnly' | 'airbag' | 'restless' | 'empty';

function epochOf(i: number, kind: Kind, rate = 15): SleepEpoch {
  const base: SleepEpoch = {
    epochStartMs: T0 + i * EPOCH_MS,
    nightDate: '2026-09-10',
    sampleCount: 30,
    inBedRatio: 1,
    hrMean: 66,
    hrMin: 60,
    hrStd: 4,
    brMean: 15,
    brStd: 0.8,
    pMean: 680,
    motion: 0,
    snoreCount: null,
    snoreDbMax: null,
    movingFlag: 1,
    quality: 'ok',
    respRate: rate,
    respProm: 35,
    respAmp: 8,
    actuating: 0,
    pLeft: 255,
    pRight: 1110,
  };
  switch (kind) {
    case 'sleepRegular':
      return { ...base, respProm: 150, respAmp: 10 };
    case 'sleep':
      return base;
    case 'sideNoFw':
      return { ...base, inBedRatio: 0, respProm: 45 };
    case 'levelOnly':
      return { ...base, inBedRatio: 0, respProm: 6, respAmp: 1.5, respRate: 22 };
    case 'airbag':
      return { ...base, motion: 1, actuating: 1, respProm: 4, respAmp: 300 };
    case 'restless':
      return { ...base, motion: 0.6, respProm: 5, respAmp: 120 };
    case 'empty':
      return { ...base, inBedRatio: 0, motion: 0, respProm: 8, respAmp: 1.2, respRate: 20 + (i % 3) * 3, pLeft: 270, pRight: 60, pMean: 165 };
  }
}

function night(plan: Array<[Kind, number]>): SleepEpoch[] {
  const out: SleepEpoch[] = [];
  for (const [kind, count] of plan) {
    for (let k = 0; k < count; k += 1) out.push(epochOf(out.length, kind));
  }
  return out;
}

const iso = (i: number) => new Date(T0 + i * EPOCH_MS).toISOString();

describe('气压呼吸分期（cis_ip）', () => {
  test('安静回枕后续接同一晚，3 分钟离枕、接触证据不足和气囊干扰分别计时', () => {
    const epochs = night([['empty', 40], ['sleep', 60], ['empty', 6], ['sleep', 60], ['empty', 40]]);
    // 固件离枕且只有一侧空载。缺少另一侧气压不能确证离枕。
    epochs[85] = { ...epochOf(85, 'empty'), pLeft: null };
    epochs[118] = epochOf(118, 'airbag');
    // 样本充足且固件在枕，但压力与呼吸通道全无，不能推断睡着。
    epochs[140] = { ...epochs[140]!, pMean: null, pLeft: null, pRight: null,
      respProm: null, respRate: null, respAmp: null };
    const { stages, estimate } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
    assert.equal(estimate.sessions?.length, 1);
    assert.equal(estimate.sleepStart, iso(40));
    assert.equal(estimate.sleepEnd, iso(166));
    assert.equal(estimate.awakenings, 0);
    for (const p of stages.slice(100, 106)) {
      assert.deepEqual([p.dataQuality, p.pillowContact, p.sleepStage], ['valid', 'off', 'unknown']);
    }
    assert.equal(stages[106]?.pillowContact, 'on');
    assert.equal(stages[106]?.sleepStage, 'light');
    assert.equal(stages[85]?.unknownReason, 'contact_uncertain');
    assert.deepEqual(stages.slice(118, 121).map(p => [p.dataQuality, p.pillowContact, p.unknownReason]),
      Array.from({ length: 3 }, () => ['valid', 'unknown', 'actuator']));
    assert.equal(stages[140]?.pillowContact, 'on');
    assert.equal(stages[140]?.unknownReason, 'stage_uncertain');
    const m = estimate.pillowMinutes!;
    assert.equal(m.offPillow, 3);
    assert.equal(m.indeterminate, 2.5);
    assert.equal(m.missing, 0);
    assert.equal(m.awake, 0);
    assert.equal(m.sleep, 57.5);
    assert.equal(m.sleep, m.deep + m.light + m.rem + m.unstaged);
    assert.equal(m.sleep + m.awake + m.offPillow + m.indeterminate + m.missing,
      (Date.parse(estimate.sleepEnd!) - Date.parse(estimate.sleepStart!)) / 60_000);
  });

  test('助眠气囊动作不算清醒，也不推迟入睡', () => {
    const epochs = night([['empty', 40], ['airbag', 40], ['sleep', 60], ['empty', 60]]);
    const { estimate, stages } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
    // 气囊停止后再屏蔽 ACTUATOR_SETTLE_EPOCHS(2) 个 epoch 等气压回稳
    assert.equal(estimate.sleepStart, iso(82));
    assert.equal(stages[50]!.stage, 'unknown');
    assert.equal(estimate.durationMinutes, 29);
  });

  test('固件误报离枕（侧睡/偏头）但呼吸仍在 → 不截断这一夜', () => {
    const epochs = night([['empty', 40], ['sleep', 200], ['sideNoFw', 300], ['empty', 80]]);
    const { estimate } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
    assert.equal(estimate.sleepStart, iso(40));
    assert.equal(estimate.sleepEnd, iso(540));
    assert.equal(estimate.durationMinutes, 250);
  });

  test('无呼吸峰但气压明显高于空枕基线 → 仍在枕', () => {
    const epochs = night([['empty', 60], ['sleep', 120], ['levelOnly', 60], ['sleep', 60], ['empty', 60]]);
    const { estimate, stages } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
    assert.equal(estimate.sleepEnd, iso(300));
    assert.notEqual(stages[200]!.stage, 'off');
  });

  test('午睡与夜间睡眠离枕 >1h 分为两段，取更长的夜间段', () => {
    const epochs = night([['empty', 20], ['sleep', 80], ['empty', 300], ['sleep', 400], ['empty', 60]]);
    const { estimate } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
    assert.equal(estimate.sleepStart, iso(400));
    assert.equal(estimate.durationMinutes, 200);
  });

  test('超过一小时未能确认在枕，交替离枕和接触未知不能拼接两次睡眠', () => {
    const epochs = night([['empty', 40], ['sleep', 100], ['empty', 130], ['sleep', 150], ['empty', 40]]);
    for (let i = 140; i < 270; i++) {
      if ((i - 140) % 4 === 2) epochs[i]!.pLeft = null;
    }
    const { estimate } = classifyPillowNight(epochs);
    assert.deepEqual(estimate.sessions?.map(s => [s.sleepStart, s.sleepEnd, s.ended]),
      [[iso(40), iso(140), false], [iso(270), iso(420), true]]);
    assert.equal(estimate.hasUnresolvedGap, true);
    assert.equal(estimate.sleepStart, iso(270));
    assert.equal(estimate.pillowMinutes?.sleep, 75);
  });

  test('前半夜规律呼吸 → 深睡；入睡 1h 后不规律但信号在 → REM；不输出固件心率', () => {
    const epochs = night([
      ['empty', 20],
      ['sleep', 40],
      ['sleepRegular', 40],
      ['sleep', 100],
      ['restless', 2],
      ['sleep', 20],
      ['empty', 0],
    ]);
    const remStart = epochs.length;
    for (let k = 0; k < 30; k += 1) epochs.push({ ...epochOf(remStart + k, 'sleep'), respProm: 5, respAmp: 6 });
    const tail = epochs.length;
    for (let k = 0; k < 60; k += 1) epochs.push(epochOf(tail + k, 'sleep'));
    const end = epochs.length;
    for (let k = 0; k < 60; k += 1) epochs.push(epochOf(end + k, 'empty'));

    const { estimate, stages } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
    assert.equal(stages[80]!.stage, 'deep');
    assert.equal(stages[remStart + 15]!.stage, 'rem');
    assert.ok(estimate.deepMinutes >= 15, `deep=${estimate.deepMinutes}`);
    assert.ok(estimate.remMinutes >= 10, `rem=${estimate.remMinutes}`);
    assert.equal(estimate.avgHeartRate, null);
    assert.equal(estimate.avgBreathRate, 15);
  });

  test('睡中单次翻身不算醒；几分钟内反复翻动算一次夜醒', () => {
    const tossing: Array<[Kind, number]> = [];
    for (const kind of 'RSSRSSRSSRSR') tossing.push([kind === 'R' ? 'restless' : 'sleep', 1]);
    const epochs = night([['empty', 20], ['sleep', 150], ['restless', 2], ['sleep', 60], ...tossing, ['sleep', 60], ['empty', 60]]);
    const { estimate, stages } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
    assert.equal(stages[170]!.stage, 'light');
    assert.equal(stages[173]!.stage, 'light');
    for (let i = 232; i < 244; i += 1) assert.equal(stages[i]!.stage, 'wake', `epoch ${i}`);
    assert.equal(estimate.awakenings, 1);
    assert.equal(estimate.awakeMinutes, 6);
  });

  test('无呼吸特征的旧 epoch 仍走体动算法', () => {
    const epochs = night([['empty', 10], ['sleep', 60], ['empty', 30]]).map((e) => ({
      ...e,
      respProm: null,
      respRate: null,
      respAmp: null,
    }));
    const { method, estimate } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
    assert.equal(method, 'motion');
    assert.equal(estimate.durationMinutes, 30);
  });
});

describe('智能枕短缺测续接', () => {
  test('连续缺测 2 分钟后延续原主会话，缺测格不计睡眠或清醒', () => {
    const epochs = night([['empty', 20], ['sleep', 80], ['sleep', 4], ['sleep', 100], ['empty', 60]])
      .map((e, i) => {
        if (i === 101 || i === 103) return { ...e, quality: 'low' as const, sampleCount: 19 };
        // Constraint #2: intermittent movement prevents a new onset, but each movement alone does not mark wake.
        return i >= 110 && i < 204 && (i - 110) % 12 === 0 ? { ...e, motion: 0.12 } : e;
      })
      .filter((e) => e.epochStartMs !== T0 + 100 * EPOCH_MS && e.epochStartMs !== T0 + 102 * EPOCH_MS);

    const { estimate, stages } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
    assert.equal(estimate.sleepStart, iso(20));
    assert.equal(estimate.sleepEnd, iso(204));
    assert.equal(estimate.sessions?.length, 1);
    assert.equal(estimate.durationMinutes, 90);
    assert.equal(estimate.unknownMinutes, 2);
    assert.equal(estimate.awakeMinutes, 0);
    assert.equal(estimate.awakenings, 0);
    const byTime = new Map(stages.map((point) => [point.epochStartMs, point]));
    for (let i = 100; i < 104; i += 1) {
      const p = byTime.get(T0 + i * EPOCH_MS)!;
      assert.equal(p.pillowContact, 'unknown');
      assert.equal(p.sleepStage, 'unknown');
      assert.equal(p.dataQuality, i % 2 ? 'insufficient' : 'missing');
      assert.equal(p.unknownReason, i % 2 ? 'insufficient_samples' : 'missing_data');
    }
    assert.equal(byTime.get(T0 + 104 * EPOCH_MS)?.stage, 'light');
    assert.equal(estimate.pillowMinutes?.missing, 2);
    assert.equal(estimate.pillowMinutes?.indeterminate, 0);
  });

  test('短缺测前未达到入睡窗口，则恢复后仍需独立判定入睡', () => {
    const epochs = night([['empty', 20], ['sleep', 18], ['sleep', 2], ['sleep', 40], ['empty', 60]])
      .filter((_, i) => i < 38 || i >= 40);
    const { estimate } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
    assert.equal(estimate.sleepStart, iso(40));
    assert.equal(estimate.durationMinutes, 20);
    assert.equal(estimate.sessions?.length, 1);
  });

  test('短缺测后为有效离枕或只有单格直接在枕佐证，则保留不同会话', () => {
    for (const recovered of ['empty', 'levelOnly'] as const) {
      const epochs = night([['empty', 20], ['sleep', 80], ['sleep', 2], [recovered, 40], ['sleep', 100], ['empty', 60]])
        .map((e, i) => i === 102 && recovered === 'levelOnly' ? epochOf(i, 'sleep') : e)
        .filter((_, i) => i < 100 || i >= 102);
      const { estimate, stages } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
      assert.equal(estimate.sessions?.length, 2, recovered);
      assert.ok(estimate.sleepStart && estimate.sleepStart > iso(100), recovered);
      if (recovered === 'empty') {
        assert.equal(estimate.sleepStart, iso(142));
        assert.equal(estimate.durationMinutes, 50);
        assert.equal(stages.find((point) => point.epochStartMs === T0 + 102 * EPOCH_MS)?.stage, 'off');
      }
    }
  });

  test('超出短缺测门槛时保留独立会话，其他设备不应用智能枕续接', () => {
    for (const [source, gap] of [['cis_ip', 5], ['cis_ib', 2], ['cis_iswb', 2]] as const) {
      const epochs = night([['empty', 20], ['sleep', 80], ['sleep', gap], ['sleep', 100], ['empty', 60]])
        .filter((_, i) => i < 100 || i >= 100 + gap);
      const { estimate } = classifyPillowNight(epochs, '2026-09-10', source);
      assert.equal(estimate.sessions?.length, 2, source);
      assert.equal(estimate.sleepStart, iso(100 + gap), source);
      assert.equal(estimate.durationMinutes, 50, source);
      assert.equal(estimate.hasUnresolvedGap, source === 'cis_ip' ? true : undefined, source);
    }
  });

  test('空枕的短缺测不会生成睡眠会话', () => {
    const epochs = night([['empty', 180]]).filter((_, i) => i < 80 || i >= 83);
    const { estimate } = classifyPillowNight(epochs, '2026-09-10', 'cis_ip');
    assert.equal(estimate.sleepStart, null);
    assert.equal(estimate.durationMinutes, 0);
    assert.deepEqual(estimate.sessions, []);
  });
});
