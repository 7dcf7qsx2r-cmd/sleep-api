import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { IOT_MIGRATION_STATEMENTS } from '../src/db/iotSchema.js';

const dir = mkdtempSync(join(tmpdir(), 'iot-device-history-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = join(dir, 'db');
process.env.JWT_SECRET = 'local-device-history-test-secret';
const owner = '00000000-0000-4000-8000-000000006001';
const other = '00000000-0000-4000-8000-000000006002';
const sn = 'HISTORYCIS01';
const fixedNow = new Date('2026-12-14T12:00:00+08:00');
let db: typeof import('../src/db/client.js');
let iot: typeof import('../src/services/iot.js');
let sleep: typeof import('../src/services/iotSleepEpochs.js');
let app: Hono;
let signToken: typeof import('../src/lib/jwt.js').signToken;

before(async () => {
  db = await import('../src/db/client.js');
  iot = await import('../src/services/iot.js');
  sleep = await import('../src/services/iotSleepEpochs.js');
  ({ signToken } = await import('../src/lib/jwt.js'));
  app = new Hono().route('/iot', (await import('../src/routes/iot.js')).iotRoutes);
  await db.query(`CREATE TABLE users (id UUID PRIMARY KEY, username TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', deleted_at TIMESTAMPTZ)`);
  for (const sql of IOT_MIGRATION_STATEMENTS) await db.query(sql);
  await db.query("INSERT INTO users (id, username) VALUES ($1,'owner'),($2,'other')", [owner, other]);
  await db.query("INSERT INTO iot_products (product_key,name) VALUES ('cis_ip','枕头')");
  await iot.bindIotDevice({ userId: owner, sn, model: 'CIS-IP' });
  await db.query("UPDATE iot_device_bindings SET bound_at='2026-06-01 00:00+08' WHERE sn=$1", [sn]);
  // #3 Reproduce the verified conditions of 12–13 Dec without copying production health records.
  await epochs(sn, '2026-12-13', '2026-12-12T23:00:00+08:00', 30);
  await epochs(sn, '2026-12-14', '2026-12-13T23:00:00+08:00', 1);
  await db.query(`INSERT INTO iot_sleep_sessions (sn,night_date,product_key,sleep_start,sleep_end,duration_minutes,source)
    VALUES($1,'2026-08-20','cis_ip','2026-08-19 23:00+08','2026-08-20 07:00+08',450,'cis_ip')`, [sn]);
});

after(async () => {
  await db?.closeDb();
  rmSync(dir, { recursive: true, force: true });
});

async function epochs(id: string, nightDate: string, start: string, samples: number) {
  await db.query(`INSERT INTO iot_sleep_epochs (sn,night_date,product_key,epoch_start,sample_count,in_bed_ratio,quality)
    SELECT $1,$2::date,'cis_ip',$3::timestamptz + n * interval '30 seconds',$4,0,
      CASE WHEN $4 >= 20 THEN 'ok' ELSE 'low' END
    FROM generate_series(0,119) n`, [id, nightDate, start, samples]);
}

async function request(path: string, user: string | null = owner, type: 'user' | 'guest' = 'user', device = sn) {
  const headers = new Headers();
  if (user) headers.set('Authorization', `Bearer ${await signToken({ sub: user, type })}`);
  return app.request(`/iot/devices/${device}/${path}`, { headers });
}

test('Dec 13 has dense sampling but no detected sleep; the adjacent date stays separate', async () => {
  const response = await request('sleep-history/2026-12-13');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const result = await response.json();
  assert.equal(result.nightDate, '2026-12-13');
  assert.equal(result.status, 'no_sleep_detected');
  assert.equal(result.summary.durationMinutes, 0);
  assert.equal(result.detailStatus, 'available');
  assert.ok(result.epochs.every((epoch: { nightDate: string }) => epoch.nightDate === '2026-12-13'));
  const next = await (await request('sleep-history/2026-12-14')).json();
  assert.equal(next.status, 'insufficient_samples');
  const empty = await (await request('sleep-history/2026-12-12')).json();
  assert.deepEqual([empty.status, empty.detailStatus, empty.summary, empty.epochs], ['no_data', 'none', null, []]);
});

test('older retained report is queryable with no invented timeline and appears in the history list', async () => {
  const archived = await (await request('sleep-history/2026-08-20')).json();
  assert.deepEqual([archived.status, archived.detailStatus, archived.summary.durationMinutes, archived.epochs],
    ['sleep_detected', 'summary_only', 450, []]);
  const list = await sleep.listOwnedSleepHistory(owner, sn, '2026-08-22', 3, fixedNow);
  assert.deepEqual(list.nights.find((night) => night.nightDate === '2026-08-20'),
    { nightDate: '2026-08-20', status: 'sleep_detected', durationMinutes: 450, summaryOnly: true });
});

test('listing uses an exclusive cursor and the same wake date across Shanghai noon and New Year', async () => {
  const p = await sleep.listOwnedSleepHistory(owner, sn, undefined, 2, fixedNow);
  assert.deepEqual(p.nights.map((night) => night.nightDate), ['2026-12-14', '2026-12-13']);
  assert.equal(p.nextBefore, '2026-12-13');
  assert.deepEqual((await sleep.listOwnedSleepHistory(owner, sn, p.nextBefore!, 2, fixedNow)).nights.map((night) => night.nightDate),
    ['2026-12-12', '2026-12-11']);
  for (const time of ['2026-12-31T23:59:59Z', '2027-01-01T04:00:00Z']) {
    const page = await sleep.listOwnedSleepHistory(owner, sn, undefined, 2, new Date(time));
    assert.deepEqual(page.nights.map((night) => night.nightDate), ['2027-01-01', '2026-12-31']);
  }
  assert.equal((await request('sleep-history/2026-02-30')).status, 400);
  assert.equal((await request('sleep-history?before=2026-12-32')).status, 400);
  assert.equal((await request('sleep-history?limit=99')).status, 400);
});

test('unbind and transfer revoke list, detail, and legacy history; new owner sees only their part of the night', async () => {
  assert.equal((await request('sleep-history', null)).status, 401);
  assert.equal((await request('sleep-history', owner, 'guest')).status, 403);
  assert.equal((await request('sleep-history/2026-12-13', other)).status, 404);
  await iot.unbindIotDevice(owner, sn);
  assert.equal((await request('sleep-history')).status, 404);
  await iot.bindIotDevice({ userId: other, sn, model: 'CIS-IP' });
  await db.query("UPDATE iot_device_bindings SET bound_at='2026-12-12 23:30+08' WHERE sn=$1", [sn]);
  for (const path of ['sleep-history', 'sleep-history/2026-12-13', 'sleep-summary?nightDate=2026-12-13', 'sleep-epochs?nightDate=2026-12-13']) {
    assert.equal((await request(path)).status, 404);
  }
  assert.equal((await (await request('sleep-history/2026-08-20', other)).json()).status, 'no_data');
  const partial = await (await request('sleep-history/2026-12-13', other)).json();
  assert.ok(partial.epochs.length > 0);
  assert.ok(partial.epochs.every((epoch: {epochStart: string}) => Date.parse(epoch.epochStart) >= Date.parse('2026-12-12T23:31:30+08:00')));
  const list = await sleep.listOwnedSleepHistory(other, sn, undefined, 7, fixedNow);
  assert.deepEqual(list.nights.map((night) => night.nightDate), ['2026-12-14', '2026-12-13']);
});
