import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { diaryTimelineError, isValidNight, nightMetrics, periodStats, settleWeek } from '../src/services/cbti/engine.js';

const here = dirname(fileURLToPath(import.meta.url));
const serverEngine = join(here, '../src/services/cbti/engine.ts');
const appEngine = join(here, '../../sleep-app-rn/src/data/cbti/engine.ts');

test('服务端规则引擎与 App 逐字一致', { skip: !existsSync(appEngine) && 'sleep-app-rn 不在同级目录' }, () => {
  assert.equal(readFileSync(serverEngine, 'utf8'), readFileSync(appEngine, 'utf8'));
});

test('设备事实使用独立TIB/TST，缺少可选清醒字段不会补零或损失有效夜', () => {
  const a = { nightDate: '2026-11-15', bedTime: '23:00', wakeTime: '07:00', solMin: null, wasoMin: null, emaMin: null, deviceMetrics: { tibMin: 480, tstMin: 360 } };
  const b = { ...a, nightDate: '2026-11-16', bedTime: '01:00', solMin: 0, deviceMetrics: { tibMin: 360, tstMin: 330 } };
  const stats = periodStats([a, b], { wakeAnchor: '07:00', earliestBedTime: null });
  assert.equal(stats.validNights, 2);
  assert.equal(stats.se, 690 / 840);
  assert.equal(stats.avgSolMin, 0);
  assert.equal(stats.solSamples, 1);
  assert.equal(stats.avgWasoMin, null);
  assert.equal(stats.wasoSamples, 0);
  assert.equal(isValidNight({ ...a, deviceMetrics: { tibMin: 480, tstMin: 481 } }), false);
  assert.equal(isValidNight({ ...a, solMin: 130 }), false);
  const result = settleWeek({ entries: Array.from({ length: 5 }, (_, index) => ({ ...b, nightDate: `2026-11-${12 + index}` })),
    settlementNightDate: '2026-11-16', prescribedTibMin: 360, baselineTibMin: 480, wakeAnchor: '07:00', requireSleepiness: true });
  assert.equal(result.reason, 'missing_sleepiness');
  assert.equal(result.newTibMin, 360);
});

test('清醒时间超过卧床上限无效，整夜未睡仍是有效记录', () => {
  const awakeNight = { nightDate: '2026-11-16', bedTime: '23:00', wakeTime: '07:00', solMin: 480, wasoMin: 0, emaMin: 0 };
  assert.deepEqual(nightMetrics(awakeNight), { tibMin: 480, tstMin: 0, se: 0 });
  assert.equal(isValidNight(awakeNight), true);
  const impossible = { ...awakeNight, preLightsMin: 1 };
  assert.equal(diaryTimelineError(impossible), 'awake_exceeds_time_in_bed');
  assert.equal(isValidNight(impossible), false);
});
