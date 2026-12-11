import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  REPORTING_MAX_ATTEMPTS,
  assessReportingSamples,
  decideReportingPolicy,
  type ReportingDecisionInput,
  type ReportingSample,
} from '../src/services/iotReportingPolicyEngine.js';

const now = 1_000_000;
const pillowBaseline = { left: 715, right: 1_077 };

function packet(product: string, receivedAtMs: number, params: unknown): ReportingSample {
  return { receivedAtMs, topic: `/sys/${product}/SNDEMO0001/thing/property/post`, raw: { params } };
}

function pillow(atMs: number, options: Record<string, unknown> = {}): ReportingSample {
  return packet('cis_ip', atMs, {
    deviceStatus: {
      person: 0, heart: 0, breathing: 0,
      pressureLeft: pillowBaseline.left, pressureRight: pillowBaseline.right,
      workMode: 0, gasbagStatusLeft: 0, gasbagStatusRight: 0, ...options,
    },
  });
}

function mattress(atMs: number, sides: number[]): ReportingSample {
  return packet('cis_ib', atMs, { airbagsPerson: sides, HR: [0, 0, 0, 0, 0, 0] });
}

function repeat(count: number, stride: number, makePacket: (atMs: number) => ReportingSample): ReportingSample[] {
  return Array.from({ length: count }, (_, index) => makePacket(now - stride * (count - index - 1)));
}

function decide(overrides: Partial<ReportingDecisionInput> = {}) {
  return decideReportingPolicy({
    mode: 'adaptive', productKey: 'cis_ip', connection: 'online', nowMs: now,
    assessment: assessReportingSamples('cis_ip', [], now),
    previousTarget: null, attemptCount: 0, lastAttemptAtMs: null, ...overrides,
  });
}

test('two complete recent windows confirm seconds mode; bursts or one window do not', () => {
  const valid = repeat(60, 1_000, atMs => pillow(atMs, { person: 1 }));
  assert.equal(assessReportingSamples('cis_ip', valid, now).observed, 'high');
  assert.equal(assessReportingSamples('cis_ip', valid.slice(-31), now).observed, 'unknown');
  const burst = repeat(400, 20, pillow);
  assert.equal(assessReportingSamples('cis_ip', burst, now).observed, 'unknown');
  const statusOnly = repeat(60, 1_000, atMs => packet('cis_ip', atMs, { deviceStatus: { workMode: 1 } }));
  assert.equal(assessReportingSamples('cis_ip', statusOnly, now).observed, 'unknown');
  assert.equal(assessReportingSamples('cis_ip', valid, now, { verifyAfterMs: now - 30_000 }).observed, 'unknown');
  assert.equal(assessReportingSamples('cis_ip', valid, now, { verifyAfterMs: now - 59_000 }).observed, 'high');
});

test('minutes mode requires recent, spaced status packets; silence and batched resends are unknown', () => {
  const low = repeat(3, 60_000, pillow);
  assert.equal(assessReportingSamples('cis_ip', low, now).observed, 'low');
  assert.equal(assessReportingSamples('cis_ip', low, now + 100_000).observed, 'unknown');
  assert.equal(assessReportingSamples('cis_ip', low.slice(1), now).observed, 'unknown');
  assert.equal(assessReportingSamples('cis_ip', low.flatMap(sample => Array(20).fill(sample)), now).observed, 'unknown');
});

test('report and downlink packets do not inflate cadence but positive presence can promote', () => {
  const reportOnly = repeat(60, 1_000, atMs => packet('cis_ip', atMs, { SleepReportNew: { person: 1 } }));
  const downlinks = repeat(60, 1_000, atMs => ({
    ...pillow(atMs), topic: '/sys/cis_ip/SNDEMO0001/thing/service/invoke',
  }));
  const assessment = assessReportingSamples('cis_ip', [...reportOnly, ...downlinks], now);
  assert.equal(assessment.observed, 'unknown');
  assert.equal(assessment.occupancy, 'occupied');
  assert.equal(decide({ assessment }).target, 'high');
});

test('absent pillow marker and conflicting pressure or vitals remain unknown and protect cadence', () => {
  const insufficient = assessReportingSamples('cis_ip', [pillow(now)], now);
  assert.equal(insufficient.occupancy, 'unknown');
  assert.equal(decide({ assessment: insufficient }).shouldSend, false);
  for (const options of [{ pressureLeft: 2_000 }, { breathing: 15 }]) {
    const assessment = assessReportingSamples('cis_ip', [pillow(now, options)], now, { pressureBaseline: pillowBaseline });
    assert.equal(assessment.occupancy, 'unknown');
    assert.equal(decide({ assessment, previousTarget: 'low' }).target, 'high');
  }
  const disagreement = assessReportingSamples('cis_ip', [
    packet('cis_ip', now - 1_000, { SleepReportNew: { person: 1 } }),
    pillow(now),
  ], now, { pressureBaseline: pillowBaseline });
  assert.equal(disagreement.occupancy, 'unknown');
  assert.equal(decide({ assessment: disagreement }).target, 'high');
});

test('pillow baseline is only learned during a sustained and quiet explicitly-empty interval', () => {
  const quiet = repeat(11, 60_000, pillow);
  const learned = assessReportingSamples('cis_ip', quiet, now);
  assert.deepEqual(learned.pressureBaseline, pillowBaseline);
  assert.equal(learned.occupancy, 'empty');
  assert.equal(decide({ assessment: learned, previousTarget: 'high' }).target, 'low');
  assert.equal(assessReportingSamples('cis_ip', quiet.slice(1), now).pressureBaseline, null);
  const activeGasbag = [...quiet.slice(0, -1), pillow(now, { gasbagStatusLeft: 1 })];
  assert.equal(assessReportingSamples('cis_ip', activeGasbag, now).pressureBaseline, null);
  const mixedPressure = [...quiet.slice(0, -1), pillow(now, { pressureLeft: 2_241 })];
  assert.equal(assessReportingSamples('cis_ip', mixedPressure, now).pressureBaseline, null);
  const relink = assessReportingSamples('cis_ip', quiet, now, {
    previousTarget: 'high', verifyAfterMs: now - 200_000,
  });
  assert.equal(relink.pressureBaseline, null);
});

test('either bed side can start monitoring and only continuous confirmed emptiness can lower cadence', () => {
  const assessment = (...packets: ReportingSample[]) => assessReportingSamples('cis_ib', packets, now);
  assert.equal(assessment(mattress(now, [0, 1])).occupancy, 'occupied');
  assert.equal(assessment(mattress(now, [1, 2])).occupancy, 'occupied');
  assert.equal(assessment(mattress(now, [0, 2])).occupancy, 'unknown');
  const empty = repeat(11, 60_000, atMs => mattress(atMs, [2, 2]));
  assert.equal(decide({ productKey: 'cis_ib', assessment: assessment(...empty), previousTarget: 'high' }).target, 'low');
  for (const interrupted of [
    empty.filter((_, index) => index !== 8),
    [...empty.slice(0, 8), mattress(now - 120_000, [0, 2]), ...empty.slice(-2)],
    [...empty.slice(0, 8), mattress(now - 120_000, [1, 2]), ...empty.slice(-2)],
  ]) {
    assert.equal(decide({
      productKey: 'cis_ib', assessment: assessment(...interrupted), previousTarget: 'high',
    }).target, 'high');
  }
});

test('ISWB cannot enter adaptive mode; zero heart data alone never means empty', () => {
  const assessment = assessReportingSamples('cis_iswb', [
    packet('cis_iswb', now, { heartData: [0, 0, 0, 0, 0], pressureLeft: 500, pressureRight: 480 }),
  ], now);
  assert.equal(assessment.occupancy, 'unknown');
  assert.equal(decide({ productKey: 'cis_iswb', assessment }).shouldSend, false);
  assert.equal(decide({ productKey: 'cis_iswb', mode: 'adaptive', previousTarget: 'high' }).target, null);
  assert.equal(decide({ productKey: 'cis_iswb', mode: 'high_frequency' }).target, 'high');
});

test('background startup observes, explicit enrollment may probe, and unavailable devices get no commands', () => {
  assert.equal(decide().state, 'observing');
  assert.equal(decide({ probeUntilMs: now + 5_000 }).target, 'high');
  assert.equal(decide({ probeUntilMs: now - 1 }).target, null);
  assert.equal(decide({ mode: 'legacy', previousTarget: 'high' }).state, 'unmanaged');
  assert.equal(decide({ productKey: 'br_mattress', mode: 'high_frequency' }).shouldSend, false);
  const offline = decide({ connection: 'offline', previousTarget: 'high' });
  assert.equal(offline.target, 'high');
  assert.equal(offline.shouldSend, false);
});

test('command attempts back off, wait for post-command evidence, and stop after the budget', () => {
  const pending = decide({
    previousTarget: 'high', attemptCount: 1, lastAttemptAtMs: now - 20_000,
  });
  assert.equal(pending.state, 'pending');
  assert.equal(pending.shouldSend, false);
  assert.equal(pending.nextAttemptAtMs, now + 55_000);
  assert.equal(decide({ previousTarget: 'high', attemptCount: 1, lastAttemptAtMs: now - 80_000 }).shouldSend, true);
  assert.equal(decide({
    previousTarget: 'high', attemptCount: REPORTING_MAX_ATTEMPTS, lastAttemptAtMs: now - 900_000,
  }).state, 'failed');
  assert.equal(decide({
    previousTarget: 'high', attemptCount: REPORTING_MAX_ATTEMPTS, lastAttemptAtMs: now,
  }).shouldSend, false);
  const low = decide({ previousTarget: 'low', attemptCount: 1, lastAttemptAtMs: now - 150_000 });
  assert.equal(low.shouldSend, false);
  assert.equal(low.nextAttemptAtMs, now + 60_000);
  const healthy = assessReportingSamples('cis_ip', repeat(60, 1_000, atMs => pillow(atMs, { person: 1 })), now);
  assert.equal(decide({ previousTarget: 'high', assessment: healthy }).state, 'verified');
});
