import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { periodStats, type CbtiDiaryCore } from '../src/services/cbti/engine.js';
import { addCivilDays, shanghaiToday } from '../src/utils/civilDate.js';

const dataDir = mkdtempSync(join(tmpdir(), 'sleep-api-cbti-facts-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dataDir;
process.env.JWT_SECRET ??= 'dev-only-jwt-secret-change-me';

let db: typeof import('../src/db/client.js');
let plans: typeof import('../src/services/cbti/plans.js');
let deriveNightFact: typeof import('../src/services/cbti/nightFacts.js').deriveNightFact;
let app: ReturnType<typeof import('../src/app.js').createApp>;
let signToken: typeof import('../src/lib/jwt.js').signToken;
const today = shanghaiToday();
const start = addCivilDays(today, -7);
const USER = '00000000-0000-4000-8000-00000000f101';
const OTHER = '00000000-0000-4000-8000-00000000f102';
const LEGACY = '00000000-0000-4000-8000-00000000f103';
const NO_DEVICE = '00000000-0000-4000-8000-00000000f104';

before(async () => {
  db = await import('../src/db/client.js');
  await (await import('../src/db/migrate.js')).runMigrations();
  plans = await import('../src/services/cbti/plans.js');
  ({ deriveNightFact } = await import('../src/services/cbti/nightFacts.js'));
  app = (await import('../src/app.js')).createApp();
  ({ signToken } = await import('../src/lib/jwt.js'));
  for (const userId of [USER, OTHER, LEGACY, NO_DEVICE]) {
    await db.query('INSERT INTO users (id, username, password_hash) VALUES ($1, $2, $3)', [userId, userId, 'x']);
    await db.query('INSERT INTO energy_accounts (user_id) VALUES ($1)', [userId]);
  }
  await db.query(`INSERT INTO iot_device_bindings (product_key, sn, user_id, model) VALUES
    ('cis_ib', 'FACTBED001', $1, 'CIS-IB'), ('cis_ip', 'FACTPILLOW2', $2, 'CIS-IP')`, [USER, OTHER]);
});

after(async () => {
  await db.closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

function input(devices: import('../src/services/cbti/plans.js').CbtiDevice[] = []) {
  return {
    intake: { frequency: 'gte3' as const, duration: 'gte3m' as const, isAdult: true, safety: {} },
    consent: {
      version: plans.CBTI_CONSENT_VERSION,
      items: plans.REQUIRED_CONSENT_ITEMS.map((key) => ({ key, checkedAt: `${start}T12:00:00+08:00` })),
      archiveOptIn: false, deviceInfo: {},
    },
    wakeAnchor: '07:00', devices,
  };
}

const core = (nightDate: string): CbtiDiaryCore => ({
  nightDate, bedTime: '23:00', wakeTime: '07:00', solMin: 20, wasoMin: 30, emaMin: 10, sleepiness: 1,
});
const diary = (nightDate: string) => ({ ...core(nightDate), clientUpdatedAt: `${nightDate}T09:00:00+08:00` });

test('无设备沿用原日记算法，特殊夜及不完整日记的原统计保留', () => {
  const entries = [core(start), { ...core(today), special: 'travel' as const }, { ...core(today), solMin: null }];
  const facts = entries.map((entry) => deriveNightFact(entry.nightDate, entry, [], 2, today));
  assert.deepEqual(facts.map((fact) => fact.reason), [null, 'special_night', 'invalid_diary']);
  assert.deepEqual(facts[0]?.metrics, { tibMin: 480, tstMin: 420, solMin: 20, wasoMin: 30 });
  assert.deepEqual(periodStats(facts.flatMap((fact) => fact.core ? [fact.core] : []), { wakeAnchor: '07:00', earliestBedTime: null }),
    periodStats(entries, { wakeAnchor: '07:00', earliestBedTime: null }));
});

test('设备主角色选择明确，缺测和未配置多设备不退回日记', () => {
  const devices = [
    { kind: 'radar', id: 'AABBCCDDEEFF', role: 'primary_vitals' as const },
    { kind: 'cis_ib', id: 'FACTBED001', role: 'primary_sleep' as const },
  ];
  const fact = deriveNightFact(start, core(start), devices, 2, today);
  assert.equal(fact.mode, 'device');
  assert.equal(fact.source?.deviceId, 'FACTBED001');
  assert.equal(fact.reason, 'device_summary_unverified');
  assert.equal(fact.metrics, null);
  assert.equal(fact.core, null);
  assert.equal(deriveNightFact(today, core(today), [devices[0]!], 2, today).source?.role, 'primary_vitals');
  assert.equal(deriveNightFact(today, core(today), devices.map(({ role, ...device }) => device), 2, today).reason, 'role_unconfigured');
  assert.equal(deriveNightFact(today, core(today), [devices[1]!], 2, today).state, 'waiting');
  assert.equal(deriveNightFact(today, core(today), devices, 1, today).mode, 'diary');
});

test('灰度只影响新计划，漏传实际绑定仍为设备夜，跨用户设备不能配置', async () => {
  const legacy = await plans.joinPlan(LEGACY, input([{ kind: 'wearable', id: 'legacy-ring' }]), start);
  assert.equal(legacy.plan.factPolicyVersion, 1);
  await plans.setFlag('device_facts_enabled', true);
  const joined = await plans.joinPlan(USER, input(), start);
  assert.equal(joined.plan.factPolicyVersion, 2);
  assert.deepEqual(joined.plan.devices.map(({ kind, id }) => ({ kind, id })), [{ kind: 'cis_ib', id: 'FACTBED001' }]);
  assert.match(joined.plan.devices[0]?.bindingId ?? '', /^[0-9a-f]{64}$/);
  await assert.rejects(plans.applyPlanAction(USER, {
    action: 'update_devices', devices: [{ kind: 'cis_ip', id: 'FACTPILLOW2' }],
  }, start), /device_not_bound_or_duplicate/);
  await plans.joinPlan(NO_DEVICE, input(), start);
  await plans.setFlag('device_facts_enabled', false);
  assert.equal((await plans.getCurrentPlan(USER, today)).plan?.factPolicyVersion, 2);
  assert.equal((await plans.getCurrentPlan(LEGACY, today)).plan?.factPolicyVersion, 1);
  await plans.upsertDiary(LEGACY, start, diary(start), start);
  assert.equal((await plans.listNightFacts(LEGACY, start, start, {}, today)).nights[0]?.state, 'included');
  await plans.upsertDiary(NO_DEVICE, start, diary(start), start);
  assert.equal((await plans.listNightFacts(NO_DEVICE, start, start, {}, today)).nights[0]?.metrics?.tstMin, 420);
});

test('设备夜拒绝时间写入，感受可保存且不会变成结算有效夜', async () => {
  await assert.rejects(plans.upsertDiary(USER, start, diary(start), start), /device_managed_fields/);
  await plans.upsertDiary(USER, start, {
    bedTime: null, wakeTime: null, solMin: null, wasoMin: null, emaMin: null,
    sleepiness: 3, special: 'sick', clientUpdatedAt: `${start}T10:00:00+08:00`,
  }, start);
  const facts = await plans.listNightFacts(USER, start, start, {}, today);
  assert.equal(facts.nights[0]?.mode, 'device');
  assert.equal(facts.nights[0]?.metrics, null);
  assert.equal('core' in facts.nights[0]!, false);
  const baselineEnd = addCivilDays(start, 6);
  assert.equal((await plans.runDueSettlement(USER, null, baselineEnd)).outcome, 'awaiting_device_sync');
  assert.equal((await plans.runDueSettlement(USER, null, baselineEnd, { asOfDate: addCivilDays(baselineEnd, 1) })).outcome, 'extend');
});

test('设备配置次夜生效，重复配置幂等，删除后不改写历史来源', async () => {
  const changedOn = addCivilDays(start, 1);
  const updated = await plans.applyPlanAction(USER, {
    action: 'update_devices', devices: [{ kind: 'cis_ib', id: 'factbed001', role: 'primary_vitals' }],
  }, changedOn);
  const repeat = await plans.applyPlanAction(USER, { action: 'update_devices', devices: updated.devices }, changedOn);
  assert.equal(updated.version, repeat.version);
  const facts = await plans.listNightFacts(USER, start, addCivilDays(start, 2), {}, today);
  assert.deepEqual(facts.nights.map((fact) => fact.source?.role), ['primary_sleep', 'primary_sleep', 'primary_vitals']);
  await db.query('DELETE FROM iot_device_bindings WHERE user_id = $1', [USER]);
  await plans.applyPlanAction(USER, { action: 'update_devices', devices: [] }, addCivilDays(start, 3));
  const next = await plans.listNightFacts(USER, start, addCivilDays(start, 4), {}, today);
  assert.deepEqual(next.nights.map((fact) => fact.mode), ['device', 'device', 'device', 'device', 'diary']);
  assert.equal(next.nights[0]?.source?.deviceId, 'FACTBED001');
  await assert.rejects(plans.upsertDiary(USER, addCivilDays(start, 2), diary(addCivilDays(start, 2)), addCivilDays(start, 2)), /device_managed_fields/);
});

test('单晚查询验证日期、身份、轮次与范围，HTTP 契约可直接供 Android 使用', async () => {
  const current = (await plans.getCurrentPlan(USER, today)).plan!;
  await assert.rejects(plans.listNightFacts(USER, '2026-02-30', today, {}, today), /night_date_out_of_range/);
  await assert.rejects(plans.listNightFacts(USER, addCivilDays(start, -1), today, {}, today), /night_date_out_of_range/);
  await assert.rejects(plans.listNightFacts(USER, start, today, { cycleId: 2 }, today), /plan_scope_changed/);
  const token = await signToken({ sub: USER, type: 'user' });
  const params = new URLSearchParams({ from: start, to: today, planId: current.planId, cycleId: '1' });
  const response = await app.request(`/cbti/nights?${params}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const body = await response.json() as Awaited<ReturnType<typeof plans.listNightFacts>>;
  assert.equal(body.policyVersion, 2);
  assert.equal(body.nights.length, 8);
  assert.equal(body.nights[0]?.source?.deviceId, 'FACTBED001');
  assert.equal(body.nights.at(-1)?.reason, 'missing_diary');
  const otherToken = await signToken({ sub: OTHER, type: 'user' });
  const denied = await app.request(`/cbti/nights?${params}`, { headers: { Authorization: `Bearer ${otherToken}` } });
  assert.equal(denied.status, 404);
});

test('设备夜混入的旧日记不进入新结算，快照保留逐晚排除理由', async () => {
  const current = (await plans.getCurrentPlan(USER, today)).plan!;
  const oldNight = addCivilDays(start, 2);
  // 模拟升级前已保存的手填时间；新版事实不能把它升格为设备指标。
  await db.query(`INSERT INTO cbti_diary_entries (plan_id, user_id, cycle_id, night_date, bed_time, wake_time,
    sol_min, waso_min, ema_min, client_updated_at) VALUES ($1, $2, 1, $3, '23:00', '07:00', 0, 0, 0, NOW())`, [current.planId, USER, oldNight]);
  for (let offset = 4; offset <= 8; offset += 1) {
    const night = addCivilDays(start, offset);
    await plans.upsertDiary(USER, night, diary(night), night);
  }
  const end = addCivilDays(start, 8);
  await plans.submitQuestionnaire(USER, { kind: 'isi', phase: 'baseline', answers: [3, 3, 3, 3, 3, 3, 2] }, end);
  await plans.submitQuestionnaire(USER, { kind: 'ess', phase: 'baseline', answers: Array(8).fill(0) }, end);
  const result = await plans.runDueSettlement(USER, null, end);
  assert.equal(result.outcome, 'initial_window');
  assert.equal(result.settlement?.inputSnapshot?.source, 'mixed');
  assert.equal(result.settlement?.inputSnapshot?.nights.filter((night) => night.exclusion == null).length, 5);
  assert.equal(result.settlement?.inputSnapshot?.nights[2]?.exclusion, 'device_summary_unverified');
  assert.equal(result.settlement?.inputSnapshot?.nights[2]?.tstMin, null);
  assert.equal(result.plan.baselineTstMin, 420);
  await (await import('../src/db/migrate.js')).runMigrations();
  assert.deepEqual((await plans.listSettlements(USER))[0]?.inputSnapshot, result.settlement?.inputSnapshot);
});
