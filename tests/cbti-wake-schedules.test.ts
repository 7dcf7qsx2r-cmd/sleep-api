import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { CBTI_WAKE_MIGRATION_STATEMENTS } from '../src/db/cbtiWakeSchema.js';
import type { PlanRow } from '../src/services/cbti/plans.js';

const dataDir = mkdtempSync(join(tmpdir(), 'sleep-api-cbti-wake-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dataDir;
let db: typeof import('../src/db/client.js');
let wake: typeof import('../src/services/cbti/wakeSchedules.js');
const base = new Date('2026-11-17T02:00:00Z');
const time = (seconds: number) => new Date(base.getTime()+seconds*1000);
const original = { weekDayTime: [0,1,1,1,1,1,0,8,15], enable: 0 as const, bedSide: 0 as const };
let sequence = 0;

before(async () => {
  db = await import('../src/db/client.js');
  await (await import('../src/db/migrate.js')).runMigrations();
  for (const statement of CBTI_WAKE_MIGRATION_STATEMENTS) await db.query(statement);
  wake = await import('../src/services/cbti/wakeSchedules.js');
});
after(async () => { wake.setWakePublisherForTests(null); await db.closeDb(); rmSync(dataDir,{recursive:true,force:true}); });

async function seed(options: { kind?: string; deviceId?: string; capability?: boolean; firmware?: string | null } = {}) {
  sequence += 1;
  const userId = `00000000-0000-4000-8000-${String(sequence).padStart(12,'0')}`;
  const deviceId = options.deviceId ?? `WAKEDEVICE${sequence}`;
  const kind = options.kind ?? 'cis_ib';
  await db.query('INSERT INTO users (id,username,password_hash) VALUES ($1,$2,$3)', [userId,userId,'x']);
  const plan = (await db.query<PlanRow>(`INSERT INTO cbti_plans (user_id,status,start_date,wake_anchor,consent_version,engine_version)
    VALUES ($1,'baseline','2026-11-17','07:00','wake-test','test') RETURNING *`, [userId])).rows[0]!;
  await db.query(`INSERT INTO cbti_consents (user_id,plan_id,consent_version,items_json) VALUES ($1,$2,'wake-test','[]')`, [userId,plan.id]);
  await db.query(`INSERT INTO iot_device_bindings (product_key,sn,user_id,model,bound_at) VALUES ($1,$2,$3,$4,$5)`, [kind,deviceId,userId,kind === 'cis_ib' ? 'CIS-IB' : 'CIS-IP',time(-3600)]);
  await db.query(`INSERT INTO cbti_flags (key,enabled) VALUES ('hardware_wake_enabled',true),('mode_kill_switch',false)
    ON CONFLICT (key) DO UPDATE SET enabled = EXCLUDED.enabled`);
  await report(deviceId,original,time(-1),options.firmware === undefined ? '1.0' : options.firmware,kind);
  const protocol = kind === 'cis_ip' ? 'cis_ip_sim_regular_time_v1' : 'cis_ib_regular_time_v1';
  if (options.capability !== false) await db.query(`INSERT INTO cbti_wake_capabilities (product_key,device_id,binding_bound_at,firmware_version,protocol_version,verification_ref,verified_at,expires_at,enabled)
    VALUES ($1,$2,$3,'1.0',$4,'test-proof',$5,$6,true)`, [kind,deviceId,time(-3600),protocol,time(-100),time(3600)]);
  wake.setWakePublisherForTests(async () => {});
  return { userId,deviceId,plan,target: {productKey:kind,deviceId,side:0 as const} };
}

async function report(deviceId: string, config: import('../src/services/cbti/wakeSchedules.js').WakeConfig, at: Date, firmwareVersion: string | null = '1.0', kind = 'cis_ib') {
  const readback = [...config.weekDayTime, config.enable];
  const fields = kind === 'cis_ip'
    ? { deviceStatus: { regularTime: [...readback, 0, 0, 0, 30, 0], TimeRange: [0, 0, 0, 0, 0] } }
    : { LeftRegularTime: readback, RightRegularTime: [...original.weekDayTime, original.enable] };
  await db.query(`INSERT INTO iot_messages (product_key,sn,topic,raw_json,received_at) VALUES ($1,$2,$3,$4,$5)`,
    [kind, deviceId, `/sys/${kind}/${deviceId}/thing/property/post`, JSON.stringify({ params: { ...fields, firmwareVersion } }), at]);
}

async function configure(fixture: Awaited<ReturnType<typeof seed>>, at = base) {
  const candidates = await wake.getWakeCandidates(fixture.userId,at);
  return wake.configureWakeSchedule(fixture.userId,{planId:fixture.plan.id,cycleId:1,expectedRevision:1,enabled:true,target:fixture.target,
    takeoverConfirmed:true,expectedDeviceConfigHash:candidates[0]!.configHash!},at);
}

async function activate(fixture: Awaited<ReturnType<typeof seed>>) {
  const scheduled = await configure(fixture);
  await wake.runWakeScheduleTick({now:time(1)});
  await report(fixture.deviceId,scheduled!.desiredConfig,time(2));
  await wake.refreshWakeReadbacks(time(3));
  return (await wake.getWakeSchedule(fixture.userId))!;
}

test('实际绑定候选仍需独立协议、固件及设备验收；缺任何一项都不开放晨唤', async () => {
  const unsupported = await seed({kind:'cis_ip'});
  const pending = (await wake.getWakeCandidates(unsupported.userId,base))[0]!;
  assert.equal(pending.state,'pending_verification');
  assert.equal(pending.reason,'wake_protocol_unverified');
  await assert.rejects(configure(unsupported),/wake_protocol_unverified/);
  const unverified = await seed({capability:false});
  await assert.rejects(configure(unverified),/device_acceptance_required/);
  const noFirmware = await seed({firmware:null});
  await assert.rejects(configure(noFirmware),/firmware_unverified/);
});

test('默认发布开关、接管确认、配置hash、计划轮次及版本共同控制配置', async () => {
  const fixture = await seed();
  const request = {planId:fixture.plan.id,cycleId:1,expectedRevision:1,enabled:true,target:fixture.target};
  await assert.rejects(wake.configureWakeSchedule(fixture.userId,request,base),/wake_takeover_confirmation_required/);
  await assert.rejects(wake.configureWakeSchedule(fixture.userId,{...request,cycleId:2},base),/plan_scope_changed/);
  await assert.rejects(wake.configureWakeSchedule(fixture.userId,{...request,expectedRevision:9},base),/revision_conflict/);
  await db.query(`UPDATE cbti_flags SET enabled = FALSE WHERE key = 'hardware_wake_enabled'`);
  await assert.rejects(configure(fixture),/hardware_wake_not_enabled/);
});

test('按正确床侧写七天定时；MQTT受理只等待回读，不声称实际执行', async () => {
  const fixture = await seed();
  const commands: unknown[] = [];
  wake.setWakePublisherForTests(async (command) => { commands.push(command); });
  const created = await configure(fixture);
  const repeated = await configure(fixture);
  assert.equal(created!.id,repeated!.id);
  assert.equal(created!.version,repeated!.version);
  assert.deepEqual(created!.originalConfig,original);
  assert.deepEqual(created!.desiredConfig,{weekDayTime:[1,1,1,1,1,1,1,7,0],enable:1,bedSide:0});
  assert.equal((await wake.runWakeScheduleTick({now:time(1)})).sent,1);
  assert.equal(commands.length,1);
  let current = (await wake.getWakeSchedule(fixture.userId))!;
  assert.equal(current.status,'awaiting_readback');
  assert.equal(current.executionStatus,'not_reported');
  // Previously received values and another side's schedule cannot confirm the new write.
  await wake.refreshWakeReadbacks(time(1));
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.status,'awaiting_readback');
  await report(fixture.deviceId,created!.desiredConfig,time(2));
  await wake.refreshWakeReadbacks(time(3));
  current = (await wake.getWakeSchedule(fixture.userId))!;
  assert.equal(current.status,'confirmed');
  assert.equal(current.executionStatus,'not_reported');
  const version = current.version;
  await wake.refreshWakeReadbacks(time(4));
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.version,version);
});

test('模拟枕只用 regularTime 确认晨唤和撤销，超时后接受匹配的回读', async () => {
  const { setIotDownlinkPublisher } = await import('../src/services/iotDownlink.js');
  const fixture = await seed({ kind: 'cis_ip', deviceId: 'SIM-CISIP-0001' });
  const sent: unknown[] = [];
  wake.setWakePublisherForTests(null);
  setIotDownlinkPublisher(async ({ payload }) => { sent.push(payload); return { topic: 'test' }; });
  try {
    const pending = (await configure(fixture))!;
    await wake.runWakeScheduleTick({ now: time(1) });
    const command = (config: typeof pending.desiredConfig) => ({ method: 'thing.service.invoke', params: {
      setRegularTime: { weekDayTime: config.weekDayTime, enable: config.enable },
    } });
    assert.deepEqual(sent, [command(pending.desiredConfig)]);
    await db.query(`INSERT INTO iot_messages (product_key,sn,topic,raw_json,received_at) VALUES ('cis_ip',$1,$2,$3,$4)`, [fixture.deviceId,
      `/sys/cis_ip/${fixture.deviceId}/thing/property/post`, JSON.stringify({ params: { firmwareVersion: '1.0', deviceStatus: { TimeRange: [1, 7, 0, 7, 0] } } }), time(2)]);
    await wake.runWakeScheduleTick({ now: time(122) });
    assert.equal((await wake.getWakeSchedule(fixture.userId))!.status, 'unknown');
    await report(fixture.deviceId, pending.desiredConfig, time(123), '1.0', 'cis_ip');
    await wake.refreshWakeReadbacks(time(124));
    const confirmed = (await wake.getWakeSchedule(fixture.userId))!;
    assert.equal(confirmed.status, 'confirmed');
    await wake.configureWakeSchedule(fixture.userId, { planId: fixture.plan.id, cycleId: 1, enabled: false,
      expectedScheduleVersion: confirmed.version }, time(125));
    await wake.runWakeScheduleTick({ now: time(126) });
    assert.deepEqual(sent, [command(pending.desiredConfig), command(original)]);
    await report(fixture.deviceId, pending.desiredConfig, time(127), '1.0', 'cis_ip');
    await wake.runWakeScheduleTick({ now: time(247) });
    assert.equal((await wake.getWakeSchedule(fixture.userId))!.status, 'pending_revoke');
    assert.equal((await wake.getWakeSchedule(fixture.userId))!.needsManualCheck, true);
    await report(fixture.deviceId, original, time(248), '1.0', 'cis_ip');
    await wake.refreshWakeReadbacks(time(249));
    assert.equal((await wake.getWakeSchedule(fixture.userId))!.status, 'revoked');
  } finally {
    setIotDownlinkPublisher(null);
  }
});

test('两个worker不会重复发布，网络结果未知也不自动重放', async () => {
  const fixture = await seed();
  await configure(fixture);
  let calls = 0;
  wake.setWakePublisherForTests(async () => { calls += 1; throw new Error('response lost after publish'); });
  await Promise.all([wake.runWakeScheduleTick({now:time(1)}),wake.runWakeScheduleTick({now:time(1)})]);
  assert.equal(calls,1);
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.status,'unknown');
  await wake.runWakeScheduleTick({now:time(40)});
  assert.equal(calls,1);
});

test('暂停恢复原设置，回读确认撤销后再恢复计划；关闭发布开关仍能撤销', async () => {
  const fixture = await seed();
  const current = await activate(fixture);
  const commands: import('../src/services/cbti/wakeSchedules.js').WakeConfig[] = [];
  wake.setWakePublisherForTests(async ({config}) => { commands.push(config); });
  const paused = (await db.query<PlanRow>(`UPDATE cbti_plans SET status = 'paused', version = version + 1 WHERE id = $1 RETURNING *`, [fixture.plan.id])).rows[0]!;
  await wake.reconcileWakeScheduleForPlan(paused,undefined,time(4));
  await db.query(`UPDATE cbti_flags SET enabled = FALSE WHERE key = 'hardware_wake_enabled'`);
  await wake.runWakeScheduleTick({now:time(5)});
  assert.deepEqual(commands,[original]);
  await report(fixture.deviceId,original,time(6));
  await wake.refreshWakeReadbacks(time(7));
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.status,'revoked');
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.enabled,true);
  const resumed = (await db.query<PlanRow>(`UPDATE cbti_plans SET status = 'baseline', version = version + 1 WHERE id = $1 RETURNING *`, [fixture.plan.id])).rows[0]!;
  await db.query(`UPDATE cbti_flags SET enabled = TRUE WHERE key = 'hardware_wake_enabled'`);
  await wake.reconcileWakeScheduleForPlan(resumed,undefined,time(8));
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.status,'pending_publish');
  await wake.runWakeScheduleTick({now:time(9)});
  assert.deepEqual(commands[1],current.desiredConfig);
});

test('设备端手改定时受到保护，退出不会覆盖用户的新时间', async () => {
  const fixture = await seed();
  await activate(fixture);
  let calls = 0;
  wake.setWakePublisherForTests(async () => { calls += 1; });
  const manual = {...original,enable:1 as const,weekDayTime:[1,1,1,1,1,1,1,9,30]};
  await report(fixture.deviceId,manual,time(4));
  await wake.refreshWakeReadbacks(time(5));
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.status,'manual_change');
  await wake.requestWakeScheduleRevoke(fixture.userId,'exit',undefined,time(6));
  await wake.runWakeScheduleTick({now:time(7)});
  assert.equal(calls,0);
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.status,'manual_change');
});

test('未发送前退出取消任务；已发送但未知时不盲目恢复或换目标', async () => {
  const first = await seed();
  await configure(first);
  let calls = 0;
  wake.setWakePublisherForTests(async () => { calls += 1; });
  await wake.requestWakeScheduleRevoke(first.userId,'withdraw',undefined,time(1));
  await wake.runWakeScheduleTick({now:time(2)});
  assert.equal(calls,0);
  assert.equal((await wake.getWakeSchedule(first.userId))!.status,'revoked');
  const second = await seed();
  await configure(second);
  wake.setWakePublisherForTests(async () => { calls += 1; throw new Error('unknown'); });
  await wake.runWakeScheduleTick({now:time(1)});
  await wake.requestWakeScheduleRevoke(second.userId,'withdraw',undefined,time(2));
  await wake.runWakeScheduleTick({now:time(3)});
  assert.equal(calls,1);
  const row = (await wake.getWakeSchedule(second.userId))!;
  assert.equal(row.status,'pending_revoke');
  assert.equal(row.reason,'prior_write_unresolved');
  await assert.rejects(wake.configureWakeSchedule(second.userId,{planId:second.plan.id,cycleId:1,enabled:true,target:{...second.target,side:1},takeoverConfirmed:true},time(4)),/previous_wake_revoke_required/);
});

test('解绑或重新绑定后，旧任务不向新归属发送；固件变化不确认旧命令', async () => {
  const unbound = await seed();
  await configure(unbound);
  await db.query('DELETE FROM iot_device_bindings WHERE user_id = $1',[unbound.userId]);
  let calls = 0;
  wake.setWakePublisherForTests(async () => { calls += 1; });
  await wake.runWakeScheduleTick({now:time(1)});
  assert.equal(calls,0);
  assert.equal((await wake.getWakeSchedule(unbound.userId))!.reason,'binding_changed');
  const fixture = await seed();
  const configured = await configure(fixture);
  await wake.runWakeScheduleTick({now:time(1)});
  await report(fixture.deviceId,configured!.desiredConfig,time(2),'2.0');
  await wake.refreshWakeReadbacks(time(3));
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.status,'unknown');
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.reason,'firmware_changed');
});

test('已生效起床时间改变才重配，待生效时间和单独改变上床窗口不会重配', async () => {
  const fixture = await seed();
  await activate(fixture);
  const pending = (await db.query<PlanRow>(`UPDATE cbti_plans SET pending_wake_anchor = '07:30', prescribed_tib_min = 360, version = version + 1 WHERE id = $1 RETURNING *`,[fixture.plan.id])).rows[0]!;
  await wake.reconcileWakeScheduleForPlan(pending,undefined,time(4));
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.status,'confirmed');
  const effective = (await db.query<PlanRow>(`UPDATE cbti_plans SET wake_anchor = '07:30', pending_wake_anchor = NULL, version = version + 1 WHERE id = $1 RETURNING *`,[fixture.plan.id])).rows[0]!;
  await wake.reconcileWakeScheduleForPlan(effective,undefined,time(5));
  const row = (await wake.getWakeSchedule(fixture.userId))!;
  assert.equal(row.status,'pending_publish');
  assert.deepEqual(row.desiredConfig.weekDayTime,[1,1,1,1,1,1,1,7,30]);
});

test('崩溃后过期租约转未知，迟到受理响应不能恢复可重试状态', async () => {
  const fixture = await seed();
  await configure(fixture);
  let release!: () => void;
  let begin!: () => void;
  const started = new Promise<void>((resolve) => { begin = resolve; });
  let calls = 0;
  wake.setWakePublisherForTests(async ({ target }) => {
    if (target.deviceId !== fixture.deviceId) return;
    calls += 1;
    begin();
    await new Promise<void>((resolve) => { release = resolve; });
  });
  const running = wake.runWakeScheduleTick({now:time(1)});
  await started;
  await wake.runWakeScheduleTick({now:time(40)});
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.status,'unknown');
  release();
  await running;
  assert.equal(calls,1);
  assert.equal((await wake.getWakeSchedule(fixture.userId))!.status,'unknown');
});
