import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { addCivilDays } from '../src/utils/civilDate.js';

const dataDir = mkdtempSync(join(tmpdir(), 'sleep-api-cbti-cycle-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dataDir;

let db: typeof import('../src/db/client.js');
let plans: typeof import('../src/services/cbti/plans.js');

const USER = '00000000-0000-4000-8000-00000000c101';
const PAUSE_USER = '00000000-0000-4000-8000-00000000c102';
const day = (offset: number) => addCivilDays('2026-09-01', offset);

before(async () => {
  db = await import('../src/db/client.js');
  await (await import('../src/db/migrate.js')).runMigrations();
  plans = await import('../src/services/cbti/plans.js');
  for (const userId of [USER, PAUSE_USER]) {
    await db.query('INSERT INTO users (id, username, password_hash) VALUES ($1, $2, $3)', [userId, userId, 'x']);
    await db.query('INSERT INTO energy_accounts (user_id) VALUES ($1)', [userId]);
  }
});

after(async () => {
  await db.closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

function diary(night: string, baseline = false) {
  return {
    bedTime: baseline ? '23:30' : '01:00', wakeTime: '07:00',
    solMin: baseline ? 45 : 10, wasoMin: baseline ? 45 : 20, emaMin: 0,
    clientUpdatedAt: `${night}T08:00:00+08:00`,
  };
}

async function joinAndFinishBaseline(userId: string, startOffset = 0) {
  const start = day(startOffset);
  if (startOffset === 0) {
    await plans.joinPlan(userId, {
      intake: { frequency: 'gte3', duration: 'gte3m', isAdult: true, safety: {} },
      consent: {
        version: plans.CBTI_CONSENT_VERSION,
        items: plans.REQUIRED_CONSENT_ITEMS.map((key) => ({ key, checkedAt: `${start}T12:00:00+08:00` })),
        archiveOptIn: false,
        deviceInfo: {},
      },
      wakeAnchor: '07:00',
      devices: [],
    }, start);
  }
  const baselineEnd = day(startOffset + 6);
  for (let offset = startOffset; offset <= startOffset + 6; offset += 1) {
    const night = day(offset);
    await plans.upsertDiary(userId, night, diary(night, true), night);
  }
  await plans.submitQuestionnaire(userId, { kind: 'isi', phase: 'baseline', answers: [3, 3, 3, 3, 3, 3, 2] }, baselineEnd);
  await plans.submitQuestionnaire(userId, { kind: 'ess', phase: 'baseline', answers: [1, 1, 1, 1, 1, 0, 0, 0] }, baselineEnd);
  const baseline = await plans.runDueSettlement(userId, null, baselineEnd);
  assert.equal(baseline.outcome, 'initial_window');
  return baseline;
}

test('延迟周结固定日期，重复请求不调整两次，晚改日记保留原快照', async () => {
  const baseline = await joinAndFinishBaseline(USER);
  assert.equal(baseline.settlement?.periodKey, 'baseline');
  assert.equal(baseline.settlement?.cycleId, 1);
  for (let offset = 7; offset <= 13; offset += 1) {
    const night = day(offset);
    await plans.upsertDiary(USER, night, diary(night), night);
  }
  await plans.upsertDiary(USER, day(14), { ...diary(day(14)), solMin: 120 }, day(14));
  const attempts = await Promise.all([
    plans.runDueSettlement(USER, null, day(15)),
    plans.runDueSettlement(USER, null, day(15)),
  ]);
  assert.deepEqual(attempts.map((attempt) => attempt.outcome).sort(), ['none', 'settled']);
  const settled = attempts.find((attempt) => attempt.outcome === 'settled')!.settlement!;
  assert.equal(settled.periodKey, 'weekly:14');
  assert.equal(settled.nightDate, day(13));
  assert.equal(settled.newTibMin, 375);
  assert.equal(settled.inputSnapshot?.windowStart, day(7));
  assert.equal(settled.inputSnapshot?.windowEnd, day(13));
  assert.equal(settled.inputSnapshot?.nights.at(-1)?.tstMin, 330);

  await plans.upsertDiary(USER, day(13), { ...diary(day(13)), special: 'travel', clientUpdatedAt: `${day(15)}T09:00:00+08:00` }, day(15));
  const history = await plans.listSettlements(USER);
  assert.equal(history.length, 2);
  assert.deepEqual(history[1]?.inputSnapshot, settled.inputSnapshot);
  assert.equal((await plans.getCurrentPlan(USER, day(15))).plan?.prescribedTibMin, 375);
});

test('重走计划后同一计划日可结算，旧日记、事件和命令不能跨轮写入', async () => {
  const completed = await plans.runDueSettlement(USER, null, day(41));
  assert.equal(completed.plan.status, 'completed');
  const finalEss = await plans.submitQuestionnaire(USER, { kind: 'ess', phase: 'final', answers: Array(8).fill(0) }, day(41));
  assert.equal(finalEss.plan.essBaseline, 5);
  assert.equal(finalEss.plan.essFinal, 0);
  const maintenance = await plans.submitQuestionnaire(USER, { kind: 'isi', phase: 'final', answers: Array(7).fill(0) }, day(41));
  assert.equal(maintenance.plan.status, 'maintenance');
  const next = await plans.applyPlanAction(USER, { action: 'relapse_restart' }, day(42), maintenance.plan.version);
  assert.equal(next.cycleId, 2);
  assert.equal(next.isiBaseline, null);
  assert.deepEqual(await plans.listDiary(USER), []);
  assert.deepEqual(await plans.listSettlements(USER), []);
  assert.equal((await plans.listSettlements(USER, 1)).length, 2);
  await assert.rejects(plans.upsertDiary(USER, day(42), { ...diary(day(42)), planId: next.planId, cycleId: 1 }, day(42)), /plan_scope_changed/);
  await assert.rejects(plans.recordNightEvents(USER, [{
    eventId: 'past-cycle-leave', nightDate: day(42), kind: 'leave_bed', occurredAt: `${day(42)}T03:00:00+08:00`, source: 'button',
  }], { planId: next.planId, cycleId: 1 }), /plan_scope_changed/);
  await assert.rejects(plans.applyPlanAction(USER, { action: 'pause' }, day(42), maintenance.plan.version), /revision_conflict/);
  await assert.rejects(plans.submitQuestionnaire(USER, {
    kind: 'isi', phase: 'baseline', answers: Array(7).fill(3), planId: next.planId, cycleId: 1,
  }, day(42)), /plan_scope_changed/);
  await assert.rejects(plans.submitQuestionnaire(USER, {
    kind: 'isi', phase: 'final', answers: Array(7).fill(3), planId: next.planId, cycleId: 2,
  }, day(42)), /questionnaire_phase_invalid/);
  const baseline = await joinAndFinishBaseline(USER, 42);
  assert.equal(baseline.settlement?.cycleId, 2);
  assert.equal(baseline.settlement?.planDay, 7);
  assert.equal((await plans.listSettlements(USER)).length, 1);
});

test('结算到期日后的暂停不挪动已有周回顾窗口', async () => {
  await joinAndFinishBaseline(PAUSE_USER);
  await plans.applyPlanAction(PAUSE_USER, { action: 'pause' }, day(15));
  const resumed = await plans.applyPlanAction(PAUSE_USER, { action: 'resume' }, day(17));
  assert.equal(resumed.pausedDaysTotal, 2);
  const result = await plans.runDueSettlement(PAUSE_USER, null, day(18));
  assert.equal(result.settlement?.periodKey, 'weekly:14');
  assert.equal(result.settlement?.inputSnapshot?.windowEnd, day(13));
  assert.equal(result.settlement?.reason, 'insufficient_nights');
});
