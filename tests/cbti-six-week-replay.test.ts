import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { addCivilDays, shanghaiToday } from '../src/utils/civilDate.js';

const dataDir = mkdtempSync(join(tmpdir(), 'sleep-api-cbti-replay-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dataDir;
process.env.JWT_SECRET ??= 'dev-only-jwt-secret-change-me';

const pillowUser = '00000000-0000-4000-8000-00000000f601';
const diaryUser = '00000000-0000-4000-8000-00000000f602';
const primary = 'SIM-CISIP-REPLAY-PRIMARY';
const vitals = 'SIM-CISIP-REPLAY-VITALS';
const adapterId = 'cis_ip';
const algorithmVersion = 'cis-ip-sleep-v1.0.0';
const start = addCivilDays(shanghaiToday(), -49);
const day = (planDay: number) => addCivilDays(start, planDay - 1);

let db: typeof import('../src/db/client.js');
let plans: typeof import('../src/services/cbti/plans.js');
let summaries: typeof import('../src/services/cbti/summaryCandidates.js');
let app: ReturnType<typeof import('../src/app.js').createApp>;
let signToken: typeof import('../src/lib/jwt.js').signToken;

before(async () => {
  db = await import('../src/db/client.js');
  await (await import('../src/db/migrate.js')).runMigrations();
  plans = await import('../src/services/cbti/plans.js');
  summaries = await import('../src/services/cbti/summaryCandidates.js');
  app = (await import('../src/app.js')).createApp();
  ({ signToken } = await import('../src/lib/jwt.js'));
  for (const id of [pillowUser, diaryUser]) {
    await db.query("INSERT INTO users (id, username, password_hash) VALUES ($1, $2, 'x')", [id, id]);
    await db.query('INSERT INTO energy_accounts (user_id) VALUES ($1)', [id]);
  }
  await plans.setFlag('device_facts_enabled', true);
  await summaries.setSummaryAdapterPolicy({ adapterId, algorithmVersion, verified: true, verificationRef: 'six-week-test-fixture', verifiedBy: 'replay-test' });
});

after(async () => {
  await db.closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

function joinPlan(userId: string, devices: import('../src/services/cbti/plans.js').CbtiDevice[]) {
  return plans.joinPlan(userId, {
    intake: { frequency: 'gte3', duration: 'gte3m', isAdult: true, safety: {} },
    consent: {
      version: plans.CBTI_CONSENT_VERSION,
      items: plans.REQUIRED_CONSENT_ITEMS.map((key) => ({ key, checkedAt: `${start}T12:00:00+08:00` })),
      archiveOptIn: false, deviceInfo: {},
    },
    wakeAnchor: '07:00', devices,
  }, start);
}

async function baselineAnswers(userId: string) {
  await plans.submitQuestionnaire(userId, { kind: 'isi', phase: 'baseline', answers: [3, 3, 3, 3, 3, 3, 2] }, day(7));
  await plans.submitQuestionnaire(userId, { kind: 'ess', phase: 'baseline', answers: [1, 1, 1, 1, 1, 0, 0, 0] }, day(7));
}

function sample(planDay: number) {
  if (planDay <= 7) return { bed: '23:30', prevDay: true, tib: 450, tst: 360, sol: 45 };
  if (planDay <= 14) return { bed: '01:00', prevDay: false, tib: 360, tst: 330, sol: 15 };
  if (planDay <= 21) return { bed: '00:30', prevDay: false, tib: 390, tst: 350, sol: 20 };
  return { bed: '00:15', prevDay: false, tib: 405, tst: planDay <= 28 ? 330 : 320, sol: 25 };
}

async function readReplay(userId: string, planId: string) {
  const headers = { Authorization: `Bearer ${await signToken({ sub: userId, type: 'user' })}` };
  const nights = await app.request(`/cbti/nights?from=${start}&to=${day(42)}&planId=${planId}&cycleId=1`, { headers });
  const settlements = await app.request(`/cbti/settlements?planId=${planId}&cycleId=1`, { headers });
  assert.equal(nights.status, 200);
  assert.equal(settlements.status, 200);
  return {
    ...(await nights.json() as Awaited<ReturnType<typeof plans.listNightFacts>>),
    ...(await settlements.json() as { settlements: Awaited<ReturnType<typeof plans.listSettlements>> }),
  };
}

test('模拟枕与无设备日记各回放 42 晚，验证初始窗口、四次周结、结课及资料来源', async () => {
  const boundAt = `${day(0)}T12:00:00+08:00`;
  await db.query(`INSERT INTO iot_device_bindings (product_key, sn, user_id, model, bound_at)
    VALUES ('cis_ip', $1, $3, 'CIS-IP', $4), ('cis_ip', $2, $3, 'CIS-IP', $4)`, [primary, vitals, pillowUser, boundAt]);
  const { listBoundFactDevices } = await import('../src/services/cbti/factDevices.js');
  const bindings = await listBoundFactDevices(pillowUser, db.query);
  const pillowPlan = (await joinPlan(pillowUser, [
    { kind: 'cis_ip', id: primary, role: 'primary_sleep' }, { kind: 'cis_ip', id: vitals, role: 'primary_vitals' },
  ])).plan;
  const diaryPlan = (await joinPlan(diaryUser, [])).plan;
  assert.equal(pillowPlan.factPolicyVersion, 2);
  assert.equal(diaryPlan.factPolicyVersion, 2);

  function candidate(planDay: number, deviceId: string, revision = 1) {
    const { bed, prevDay, tib, tst, sol } = sample(planDay);
    const bedAt = `${day(planDay - Number(prevDay))}T${bed}:00+08:00`;
    const finalRiseAt = `${day(planDay)}T07:00:00+08:00`;
    const observedIntervals = [{ startAt: bedAt, endAt: finalRiseAt }];
    if (planDay === 16) observedIntervals.splice(0, 1, { startAt: bedAt, endAt: `${day(planDay)}T01:00:00+08:00` });
    return {
      userId: pillowUser, bindingId: bindings.find((device) => device.id === deviceId)!.bindingId,
      deviceKind: 'cis_ip', deviceId, productKey: 'cis_ip', nightDate: day(planDay), adapterId,
      algorithmVersion, sessionId: `${deviceId}-${day(planDay)}`, summaryRevision: revision,
      mainSleep: true, sessionClosed: true, personConfirmed: true, bedAt, finalRiseAt,
      tibMin: tib, tstMin: tst, solMin: sol, wasoMin: tib - tst - sol, emaMin: 0,
      observedIntervals, evidenceRef: `synthetic:six-week:${planDay}`,
    };
  }

  for (let planDay = 1; planDay <= 42; planDay += 1) {
    const night = day(planDay);
    const { bed, tib, tst, sol } = sample(planDay);
    const sleepiness = planDay > 28 && planDay <= 35 ? null : 1;
    const special = planDay === 18 ? 'travel' as const : null;
    const clientUpdatedAt = `${night}T09:00:00+08:00`;
    await plans.upsertDiary(pillowUser, night, {
      bedTime: null, wakeTime: null, solMin: null, wasoMin: null, emaMin: null, sleepiness, special, clientUpdatedAt,
    }, night);
    if (planDay !== 3) await plans.upsertDiary(diaryUser, night, {
      bedTime: bed, wakeTime: '07:00', solMin: sol, wasoMin: tib - tst - sol, emaMin: 0, sleepiness, special, clientUpdatedAt,
    }, night);

    if (planDay === 14) {
      const waiting = await plans.runDueSettlement(pillowUser, null, night);
      assert.equal(waiting.outcome, 'awaiting_device_sync');
      assert.equal(waiting.settlement, null);
    }
    if (planDay !== 3 && planDay !== 25) await summaries.upsertTrustedDeviceSummary(candidate(planDay, primary));
    if (planDay === 24 || planDay === 25) await summaries.upsertTrustedDeviceSummary(candidate(planDay, vitals));

    if (planDay === 7) {
      for (const userId of [pillowUser, diaryUser]) {
        assert.equal((await plans.runDueSettlement(userId, null, night)).outcome, 'awaiting_questionnaire');
        await baselineAnswers(userId);
        const result = await plans.runDueSettlement(userId, null, night);
        assert.equal(result.outcome, 'initial_window');
        assert.equal(result.plan.prescribedTibMin, 360);
        assert.equal(result.plan.baselineTstMin, 360);
      }
    } else if ([14, 21, 28, 35].includes(planDay)) {
      for (const userId of [pillowUser, diaryUser]) {
        assert.equal((await plans.runDueSettlement(userId, null, night)).outcome, 'settled');
        assert.equal((await plans.runDueSettlement(userId, null, night)).outcome, 'none');
      }
    } else if (planDay === 42) {
      for (const userId of [pillowUser, diaryUser]) {
        assert.equal((await plans.runDueSettlement(userId, null, day(41))).plan.status, 'active');
        assert.equal((await plans.runDueSettlement(userId, null, night)).outcome, 'completed');
        await plans.submitQuestionnaire(userId, { kind: 'ess', phase: 'final', answers: Array(8).fill(0) }, night);
        const result = await plans.submitQuestionnaire(userId, { kind: 'isi', phase: 'final', answers: Array(7).fill(1) }, night);
        assert.equal(result.plan.status, 'maintenance');
      }
    }
  }

  const pillow = await readReplay(pillowUser, pillowPlan.planId);
  const diary = await readReplay(diaryUser, diaryPlan.planId);
  for (const replay of [pillow, diary]) {
    assert.deepEqual(replay.nights.map((night) => night.nightDate), Array.from({ length: 42 }, (_, index) => day(index + 1)));
    assert.deepEqual(replay.settlements.map((record) => [record.planDay, record.reason, record.newTibMin]), [
      [7, 'from_avg_sleep', 360], [14, 'se_high', 390], [21, 'se_good', 405], [28, 'se_ok', 405], [35, 'missing_sleepiness', 405],
    ]);
    for (const record of replay.settlements) {
      assert.equal(record.inputSnapshot?.nights.length, 7);
      assert.equal(record.inputSnapshot?.windowStart, day(record.planDay - 6));
      assert.equal(record.inputSnapshot?.windowEnd, day(record.planDay));
    }
  }
  assert.equal(pillow.nights.filter((night) => night.state === 'included').length, 39);
  assert.deepEqual(pillow.nights.filter((night) => night.state !== 'included').map((night) => [night.nightDate, night.reason]), [
    [day(3), 'device_summary_unverified'], [day(16), 'coverage_low'], [day(18), 'special_night'],
  ]);
  assert.deepEqual(pillow.nights.slice(23, 25).map((night) => night.source?.role), ['primary_sleep', 'primary_vitals']);
  assert.equal(pillow.settlements[2]?.inputSnapshot?.nights.find((night) => night.nightDate === day(16))?.tstMin, null);
  assert.equal(diary.nights.filter((night) => night.state === 'included').length, 40);
  assert.ok(diary.nights.every((night) => night.mode === 'diary'));

  const lateCorrection = { ...candidate(14, primary, 2), tstMin: 320 };
  await summaries.upsertTrustedDeviceSummary(lateCorrection);
  const corrected = await readReplay(pillowUser, pillowPlan.planId);
  assert.equal(corrected.nights[13]?.metrics?.tstMin, 320);
  assert.equal(corrected.nights[13]?.sourceEvidence?.summaryRevision, 2);
  assert.deepEqual(corrected.settlements, pillow.settlements);
});
