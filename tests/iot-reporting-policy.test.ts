import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import { IOT_MIGRATION_STATEMENTS } from '../src/db/iotSchema.js';

const directory = mkdtempSync(join(tmpdir(), 'sleep-api-iot-reporting-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = directory;
const originalAllowlist = process.env.IOT_REPORTING_MANAGED_SNS;

const owner = '00000000-0000-4000-8000-0000000000a0';
const otherUser = '00000000-0000-4000-8000-0000000000b0';
const productKey = 'cis_ip';

let query: typeof import('../src/db/client.js').query;
let closeDb: typeof import('../src/db/client.js').closeDb;
let iot: typeof import('../src/services/iot.js');
let reporting: typeof import('../src/services/iotReportingPolicy.js');
let publisher: typeof import('../src/services/iotDownlink.js').setIotDownlinkPublisher;
let signToken: typeof import('../src/lib/jwt.js').signToken;
let app: Hono;
const published: Array<{ sn: string; productKey: string; payload: unknown }> = [];

const fastCommand = { method: 'thing.service.invoke', params: { socketStatus: { status: 1 } } };

before(async () => {
  ({ query, closeDb } = await import('../src/db/client.js'));
  iot = await import('../src/services/iot.js');
  reporting = await import('../src/services/iotReportingPolicy.js');
  ({ setIotDownlinkPublisher: publisher } = await import('../src/services/iotDownlink.js'));
  ({ signToken } = await import('../src/lib/jwt.js'));
  const { iotRoutes } = await import('../src/routes/iot.js');
  app = new Hono().route('/iot', iotRoutes);
  await query(`CREATE TABLE users (
    id UUID PRIMARY KEY, username TEXT NOT NULL, deleted_at TIMESTAMPTZ, status TEXT NOT NULL DEFAULT 'active'
  )`);
  for (const sql of IOT_MIGRATION_STATEMENTS) await query(sql);
  await query("INSERT INTO users (id, username) VALUES ($1, 'owner'), ($2, 'other')", [owner, otherUser]);
  await query(`INSERT INTO iot_products (product_key, name) VALUES ('cis_ip', '枕头'), ('cis_ib', '床垫'), ('cis_iswb', '撑腰床垫')`);
});

beforeEach(() => {
  published.length = 0;
  publisher(async input => {
    published.push(input);
    return { topic: `/sys/${input.productKey}/${input.sn}/thing/service/invoke` };
  });
});

afterEach(() => {
  delete process.env.IOT_REPORTING_MANAGED_SNS;
  publisher(null);
});

after(async () => {
  await closeDb();
  rmSync(directory, { recursive: true, force: true });
  if (originalAllowlist == null) delete process.env.IOT_REPORTING_MANAGED_SNS;
  else process.env.IOT_REPORTING_MANAGED_SNS = originalAllowlist;
});

async function makeDevice(sn: string, atMs: number, product = productKey) {
  await query("INSERT INTO iot_devices (sn, product_key, device_secret) VALUES ($1, $2, 'test')", [sn, product]);
  await iot.bindIotDevice({ userId: owner, sn, productKey: product });
  await query('UPDATE iot_device_bindings SET bound_at = $2 WHERE sn = $1', [sn, new Date(atMs - 300_000)]);
}

async function setConnection(sn: string, clock: number, connectionAt: number, connected: boolean, heartbeat = clock) {
  await query(`INSERT INTO iot_monitor_ingest (id, heartbeat_at, continuous_since, broker_started_at)
     VALUES (1, $1, NOW(), $2) ON CONFLICT (id) DO UPDATE SET
       heartbeat_at = EXCLUDED.heartbeat_at, broker_started_at = EXCLUDED.broker_started_at`,
  [new Date(heartbeat), new Date(connectionAt - 10_000)]);
  await query(`INSERT INTO iot_monitor_state (sn, connection_at, connected) VALUES ($1, $2, $3)
      ON CONFLICT (sn) DO UPDATE SET connection_at = EXCLUDED.connection_at, connected = EXCLUDED.connected`,
  [sn, new Date(connectionAt), connected]);
}

async function makeDue(sn: string, clock: number) {
  await query('UPDATE iot_reporting_policies SET next_check_at = $2 WHERE sn = $1', [sn, new Date(clock)]);
}

async function addSeconds(sn: string, start: number, count: number,
  raw: unknown = { params: { deviceStatus: { person: 1, heart: 60, breathing: 14 } } },
  product = productKey, secondsApart = 1,
) {
  await query(`INSERT INTO iot_messages (product_key, sn, topic, raw_json, received_at)
      SELECT $6, $1, $2, $3::jsonb, $4::timestamptz + (ordinal * $7::int * INTERVAL '1 second')
      FROM generate_series(0, $5::int - 1) AS samples(ordinal)`,
  [sn, `/sys/${product}/${sn}/thing/property/post`, JSON.stringify(raw), new Date(start), count, product, secondsApart]);
}

async function request(
  sn: string, user: string | null, mode?: string, type: 'user' | 'guest' = 'user',
) {
  const headers = new Headers();
  if (user) headers.set('Authorization', `Bearer ${await signToken({ sub: user, type })}`);
  if (mode != null) headers.set('Content-Type', 'application/json');
  return app.request(`/iot/devices/${sn}/reporting-policy`, {
    method: mode != null ? 'PUT' : 'GET',
    headers,
    body: mode != null ? JSON.stringify({ mode }) : undefined,
  });
}

test('reporting policy API is scoped to user, registered product and trial allowlist', async () => {
  const pilot = 'POLICYAPI001';
  const notAllowed = 'POLICYAPI002';
  const lumbar = 'POLICYAPI003';
  const clock = Date.now();
  for (const sn of [pilot, notAllowed]) await makeDevice(sn, clock);
  await makeDevice(lumbar, clock, 'cis_iswb');
  process.env.IOT_REPORTING_MANAGED_SNS = `${pilot.toLowerCase()},${lumbar}`;
  assert.equal((await request(pilot, null)).status, 401);
  assert.equal((await request(pilot, owner, undefined, 'guest')).status, 403);
  assert.equal((await request(pilot, otherUser)).status, 404);
  assert.equal((await request(pilot, otherUser, 'adaptive')).status, 404);
  assert.equal((await request(notAllowed, owner, 'high_frequency')).status, 400);
  assert.equal((await request(lumbar, owner, 'adaptive')).status, 400);
  assert.equal((await request(pilot, owner, 'invalid')).status, 400);
  const response = await request(pilot, owner, 'adaptive');
  assert.equal(response.status, 200);
  const { policy } = await response.json() as { policy: { mode: string; state: string; supportedModes: string[] } };
  assert.equal(policy.mode, 'adaptive');
  assert.equal(policy.state, 'pending');
  assert.deepEqual(policy.supportedModes, ['legacy', 'adaptive', 'high_frequency']);
  assert.equal((await request(pilot, owner, 'legacy')).status, 200);
  assert.equal((await reporting.getOwnedReportingPolicy(owner, pilot)).state, 'unmanaged');
  assert.deepEqual(published, []);
});

test('fixed fast persists, verifies fresh physical cadence and recovers after a new connection', async context => {
  const sn = 'POLICYFAST001';
  const start = Date.now();
  context.mock.timers.enable({ apis: ['Date'], now: start });
  await makeDevice(sn, start);
  process.env.IOT_REPORTING_MANAGED_SNS = sn;
  await setConnection(sn, start, start - 8_000, true);
  await reporting.setOwnedReportingPolicy(owner, sn, 'high_frequency');
  await makeDue(sn, start);
  await reporting.runIotReportingOnce(start);
  const first = await reporting.getOwnedReportingPolicy(owner, sn);
  assert.equal(first.mode, 'high_frequency');
  assert.equal(first.target, 'high');
  assert.equal(first.observed, 'unknown');
  assert.equal(first.state, 'pending', 'successful publish is not a device confirmation');
  assert.deepEqual(published, [{ sn, productKey, payload: fastCommand }]);

  const preVerification = start + 15_000;
  context.mock.timers.setTime(preVerification);
  await makeDue(sn, preVerification);
  await reporting.runIotReportingOnce(preVerification);
  assert.equal(published.length, 1, 'no repeated command during the verification window');

  const measuredAt = start + 61_000;
  await addSeconds(sn, start + 2_000, 60);
  context.mock.timers.setTime(measuredAt);
  await setConnection(sn, measuredAt, start - 8_000, true);
  await makeDue(sn, measuredAt);
  await reporting.runIotReportingOnce(measuredAt);
  const verified = await reporting.getOwnedReportingPolicy(owner, sn);
  assert.equal(verified.state, 'verified');
  assert.equal(verified.observed, 'high');
  assert.equal(published.length, 1);

  const reconnectedAt = measuredAt + 1_000;
  const beforeReady = reconnectedAt + 500;
  context.mock.timers.setTime(beforeReady);
  await setConnection(sn, beforeReady, reconnectedAt, true);
  await makeDue(sn, beforeReady);
  await reporting.runIotReportingOnce(beforeReady);
  const relink = await reporting.getOwnedReportingPolicy(owner, sn);
  assert.equal(relink.mode, 'high_frequency');
  assert.equal(relink.state, 'pending');
  assert.equal(published.length, 1);

  const ready = reconnectedAt + 4_000;
  context.mock.timers.setTime(ready);
  await setConnection(sn, ready, reconnectedAt, true);
  await makeDue(sn, ready);
  await reporting.runIotReportingOnce(ready);
  assert.deepEqual(published, Array(2).fill({ sn, productKey, payload: fastCommand }));
  assert.equal((await reporting.getOwnedReportingPolicy(owner, sn)).state, 'pending');
});

test('disconnected and stale-heartbeat devices do not receive commands; a new binding inherits no old settings or samples', async context => {
  const sn = 'POLICYSCOPE001';
  const start = Date.now();
  context.mock.timers.enable({ apis: ['Date'], now: start });
  await makeDevice(sn, start);
  process.env.IOT_REPORTING_MANAGED_SNS = sn;
  await setConnection(sn, start, start - 5_000, false);
  await reporting.setOwnedReportingPolicy(owner, sn, 'high_frequency');
  await makeDue(sn, start);
  await reporting.runIotReportingOnce(start);
  assert.equal((await reporting.getOwnedReportingPolicy(owner, sn)).connection, 'offline');
  assert.equal(published.length, 0);

  await setConnection(sn, start, start - 5_000, true, start - 21_000);
  await makeDue(sn, start);
  await reporting.runIotReportingOnce(start);
  assert.equal((await reporting.getOwnedReportingPolicy(owner, sn)).connection, 'unknown');
  assert.equal(published.length, 0);

  await setConnection(sn, start, start - 5_000, true);
  delete process.env.IOT_REPORTING_MANAGED_SNS;
  await makeDue(sn, start);
  await reporting.runIotReportingOnce(start);
  assert.equal(published.length, 0, 'existing stored policy is suspended when allowlist no longer includes the device');
  assert.equal((await reporting.getOwnedReportingPolicy(owner, sn)).state, 'observing');

  await addSeconds(sn, start - 70_000, 60);
  await iot.unbindIotDevice(owner, sn);
  await iot.bindIotDevice({ userId: otherUser, sn, productKey });
  await query('UPDATE iot_device_bindings SET bound_at = $2 WHERE sn = $1', [sn, new Date(start)]);
  process.env.IOT_REPORTING_MANAGED_SNS = sn;
  await reporting.runIotReportingOnce(start);
  assert.equal((await request(sn, owner)).status, 404);
  const rebound = await reporting.getOwnedReportingPolicy(otherUser, sn);
  assert.equal(rebound.mode, 'legacy');
  assert.equal(rebound.observed, 'unknown');
  assert.equal(rebound.updatedAt, null);
  assert.equal(published.length, 0);
});

test('adaptive CIS-IB shifts only after sustained empty sides and promotes as soon as either side returns', async context => {
  const sn = 'POLICYADAPT001';
  const product = 'cis_ib';
  const start = Date.now();
  context.mock.timers.enable({ apis: ['Date'], now: start });
  await makeDevice(sn, start, product);
  process.env.IOT_REPORTING_MANAGED_SNS = sn;
  const startConnection = start - 80_000;

  async function tick(clock: number) {
    context.mock.timers.setTime(clock);
    await setConnection(sn, clock, startConnection, true);
    await makeDue(sn, clock);
    await reporting.runIotReportingOnce(clock);
    return reporting.getOwnedReportingPolicy(owner, sn);
  }

  const sides = (left: number, right: number) => ({ params: { airbagsPerson: [left, right] } });
  await reporting.setOwnedReportingPolicy(owner, sn, 'adaptive');
  await addSeconds(sn, start - 59_000, 60, sides(2, 1), product);
  assert.equal((await tick(start)).target, 'high');
  assert.equal(published.length, 0, 'already dense occupied telemetry needs no duplicate command');

  await addSeconds(sn, start + 1_000, 600, sides(2, 2), product);
  assert.equal((await tick(start + 600_000)).target, 'high');
  assert.equal(published.length, 0, 'just under ten minutes of empty telemetry is insufficient');
  await addSeconds(sn, start + 601_000, 1, sides(2, 2), product);
  const transition = await tick(start + 601_000);
  assert.equal(transition.target, 'low');
  assert.equal(transition.state, 'pending');
  assert.deepEqual(published, [{
    sn, productKey: product, payload: { method: 'thing.service.invoke', params: { socketStatus: { status: 0 } } },
  }]);

  await addSeconds(sn, start + 662_000, 3, sides(2, 2), product, 60);
  const idle = await tick(start + 782_000);
  assert.equal(idle.target, 'low');
  assert.equal(idle.observed, 'low');
  assert.equal(idle.state, 'verified');
  await addSeconds(sn, start + 842_000, 1, sides(1, 2), product);
  const occupied = await tick(start + 842_000);
  assert.equal(occupied.target, 'high');
  assert.equal(occupied.state, 'pending');
  assert.deepEqual(published.at(-1), { sn, productKey: product, payload: fastCommand });
});
