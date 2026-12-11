import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const workDir = mkdtempSync(join(tmpdir(), 'iot-monitor-test-'));
const now = Date.now();
const day = 86_400_000;
const iso = (age: number) => new Date(now - age).toISOString();
const owner = '00000000-0000-4000-8000-000000002001';
const other = '00000000-0000-4000-8000-000000002002';
let db: typeof import('../src/db/client.js');
let app: ReturnType<typeof import('../src/app.js').createApp>;
let full: string;
let viewer: string;
let noDevicePermission: string;

async function packet(sn: string, at: string, params: object, topic = 'property/post') {
  return (await db.query<{ id: string }>(
    `INSERT INTO iot_messages (sn, product_key, topic, raw_json, received_at)
     VALUES ($1, 'cis_ip', $2, $3::jsonb, $4) RETURNING id::text`,
    [sn, `/sys/cis_ip/${sn}/thing/${topic}`, JSON.stringify({ params }), at],
  )).rows[0]!.id;
}
const person = (value: number) => ({ deviceStatus: { person: value } });

before(async () => {
  process.env.USE_PGLITE = '1';
  process.env.PGLITE_DATA_DIR = join(workDir, 'db');
  process.env.JWT_SECRET = 'local-iot-monitor-test-secret';
  db = await import('../src/db/client.js');
  await (await import('../src/db/migrate.js')).runMigrations();
  app = (await import('../src/app.js')).createApp();
  const { signAdminToken } = await import('../src/lib/adminJwt.js');
  async function admin(name: string, permissions: string[]) {
    const { rows: [role] } = await db.query<{ id: string }>(
      'INSERT INTO admin_roles (name, permissions_json) VALUES ($1, $2::jsonb) RETURNING id', [name, JSON.stringify(permissions)],
    );
    const { rows: [account] } = await db.query<{ id: string }>(
      'INSERT INTO admin_users (username, password_hash, role_id) VALUES ($1, $2, $3) RETURNING id', [name, 'unused', role!.id],
    );
    return signAdminToken({ sub: account!.id, role: name, permissions });
  }
  full = await admin('iot-admin', ['*']);
  viewer = await admin('iot-viewer', ['iot:read']);
  noDevicePermission = await admin('content-editor', ['content:read']);
  await db.query(`INSERT INTO users (id, username, password_hash, phone)
    VALUES ($1, 'iot-owner', 'unused', '13800000088'), ($2, 'iot-other', 'unused', '13800000099')`, [owner, other]);
  await db.query("INSERT INTO iot_products (product_key, name) VALUES ('cis_ip', '智能枕')");
  await db.query(
    `INSERT INTO iot_devices (sn, product_key, device_secret, created_at, is_test)
     SELECT sn, 'cis_ip', 'unused', $1, sn LIKE 'SIM-%' FROM unnest($2::text[]) AS sn`,
    [iso(10 * day), ['FORMAL-01', 'FORMAL-02', 'FORMAL-03', 'SIM-CISIP-0001']],
  );
  await db.query(
    `INSERT INTO iot_device_bindings (sn, product_key, user_id, bound_at)
     VALUES ('FORMAL-01', 'cis_ip', $1, $2), ('FORMAL-02', 'cis_ip', $1, $2)`, [owner, iso(9 * day)],
  );
  await db.query('INSERT INTO iot_monitor_ingest VALUES (1, NOW(), $1, $2)', [iso(9 * day), iso(8 * day)]);
  await packet('FORMAL-01', iso(8 * day), person(0));
  await packet('FORMAL-02', iso(8 * day), person(0));
  for (const age of [370_000, 310_000, 250_000, 190_000, 130_000, 70_000]) {
    await packet('FORMAL-01', iso(age), person(1));
  }
  await packet('FORMAL-02', iso(12_000), { setTimeRange: { time: '08:45' } }, 'service/invoke');
  await packet('SIM-CISIP-0001', iso(5000), person(1));
});

after(async () => {
  await db?.closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

function get(path: string, token = full, init: RequestInit = {}) {
  return app.request('/admin/iot' + path, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
}

test('device totals and drill-down share a snapshot, leave offline in the denominator and exclude the simulator', async () => {
  const response = await get('/overview');
  assert.equal(response.status, 200);
  const overview = await response.json();
  assert.deepEqual([overview.total, overview.online, overview.active, overview.bound, overview.coverage, overview.used, overview.usageRate], [3, 1, 1, 2, 2, 1, 0.5]);
  const list = await (await get(`/devices?snapshot=${overview.snapshot}&metric=active`)).json();
  assert.deepEqual(list.items.map((device: { sn: string }) => device.sn), ['FORMAL-01']);
  const testScope = await (await get('/devices?scope=test')).json();
  assert.deepEqual(testScope.items.map((device: { sn: string }) => device.sn), ['SIM-CISIP-0001']);
  const next = await (await get(`/devices?snapshot=${overview.snapshot}&limit=1`)).json();
  const page = await (await get(`/devices?snapshot=${overview.snapshot}&cursor=${next.nextCursor}&limit=1`)).json();
  assert.notEqual(page.items[0].sn, next.items[0].sn);
  assert.equal((await get(`/devices?scope=test&snapshot=${overview.snapshot}`)).status, 409);
});

test('occupancy evidence rejects ambiguity and downlinks, and disconnects stop current use', async () => {
  const { rows } = await db.query<{ result: string | null }>(
    `SELECT iot_monitor_occupancy(product, body) AS result FROM (
       VALUES ('cis_ib', '{"airbagsPerson":[2,2]}'::jsonb), ('cis_ib', '{"airbagsPerson":[0,2]}'::jsonb),
       ('cis_ip', '{"deviceStatus":{"person":1},"SleepReportNew":{"person":0}}'::jsonb),
       ('br_mattress', '{"isbed":11}'::jsonb), ('cis_iswb', '{"heatData":[1]}'::jsonb),
       ('cis_iswb', '{"SleepReportNew":{"ISWBSleepReport":[0,0,0,0,0,1]}}'::jsonb)
     ) samples(product, body)`,
  );
  assert.deepEqual(rows.map((row) => row.result), ['idle', 'unknown', 'unknown', 'unknown', null, 'occupied']);
  const never = await (await get('/devices/FORMAL-03')).json();
  assert.equal(never.online, 'never');
  assert.equal(never.firstConnectedAt, null);
  const offline = await (await get('/devices/FORMAL-02')).json();
  assert.equal(offline.online, 'offline');
  assert.equal(offline.lastUpstreamAt, iso(8 * day));
  await db.query("UPDATE iot_monitor_state SET connected = FALSE, connection_at = NOW() WHERE sn = 'FORMAL-01'");
  const disconnected = await (await get('/devices/FORMAL-01')).json();
  assert.equal(disconnected.brokerConnected, false);
  assert.equal(disconnected.usage, 'unknown');
});

test('account search, report payloads and unbind are permission-scoped', async () => {
  assert.equal((await app.request('/admin/iot/overview')).status, 401);
  assert.equal((await get('/overview', noDevicePermission)).status, 403);
  const selected = await (await get('/devices/FORMAL-01', viewer)).json();
  assert.equal(selected.account, null);
  assert.equal(selected.bindingVersion, null);
  assert.equal((await (await get('/devices?search=13800000088', viewer)).json()).total, 0);
  assert.equal((await (await get('/devices?search=13800000088')).json()).total, 2);
  const id = await packet('FORMAL-01', iso(300), { TimeRange: [8, 45], phone: '13800000088', deviceSecret: 'not-for-admin' });
  assert.equal((await get(`/devices/FORMAL-01/messages/${id}`, viewer)).status, 403);
  assert.equal((await get(`/devices/FORMAL-02/messages/${id}`)).status, 404);
  const raw = await (await get(`/devices/FORMAL-01/messages/${id}`)).json();
  assert.equal(raw.payload.params.deviceSecret, '[已脱敏]');
  assert.equal(raw.payload.params.phone, '*******0088');
});

test('history cursors preserve timestamp microseconds and live resumes after ID', async () => {
  const id1 = await packet('FORMAL-01', '2026-04-08T18:12:01.001101Z', { TimeRange: [8, 45] });
  const id2 = await packet('FORMAL-01', '2026-04-08T18:12:01.001102Z', { stopMorning: {} }, 'service/invoke');
  const window = '/devices/FORMAL-01/messages?from=2026-04-08T18:00:00Z&to=2026-04-08T19:00:00Z&type=morning&limit=1';
  const history = await (await get(window)).json();
  assert.equal(history.items[0].id, id2);
  assert.equal(history.items[0].direction, 'down');
  const next = await (await get(`${window}&beforeAt=${encodeURIComponent(history.next.at)}&beforeId=${history.next.id}`)).json();
  assert.equal(next.items[0].id, id1);
  const live = await (await get(`/devices/FORMAL-01/messages?mode=live&afterId=${id1}`)).json();
  assert.deepEqual(live.items.map((message: { id: string }) => message.id), [id2]);
});

test('unbind rejects stale confirmation, writes one audit record on retries and preserves history', async () => {
  const read = async () => (await get('/devices/FORMAL-01')).json();
  const unbind = (bindingVersion: string, token = full) => get('/devices/FORMAL-01/unbind', token,
    { method: 'POST', body: JSON.stringify({ bindingVersion, reason: '本地验收' }) });
  const observed = await read();
  assert.equal((await unbind(observed.bindingVersion, viewer)).status, 403);
  await db.query("UPDATE iot_device_bindings SET user_id = $1, bound_at = NOW() WHERE sn = 'FORMAL-01'", [other]);
  assert.equal((await unbind(observed.bindingVersion)).status, 409);
  const transferred = await read();
  assert.equal(transferred.account.userId, other);
  assert.equal((await unbind(transferred.bindingVersion)).status, 200);
  assert.equal((await (await unbind(transferred.bindingVersion)).json()).repeated, true);
  const released = await read();
  assert.equal(released.bound, false);
  assert.equal(released.audit.length, 1);
  assert.ok(released.earliestReportAt);
  assert.equal((await app.request('/admin/iot-watch/unbind', { method: 'POST', headers: { Authorization: `Bearer ${full}` } })).status, 410);
  assert.match(await (await app.request('/admin/iot-watch')).text(), /sleep_admin_token/);
});

test('vendor classification and online state follow trusted identity and source freshness', async () => {
  await db.query("INSERT INTO iot_products (product_key, name) VALUES ('br_mattress', '厂家云镜像')");
  await db.query(`INSERT INTO iot_devices (sn, product_key, device_secret)
    VALUES ('VENDOR-01', 'br_mattress', 'unused'), ('VENDOR-02', 'br_mattress', 'unused')`);
  await db.query(`INSERT INTO radar_vendor_identity (mac, iot_sn, device_type)
    VALUES ('000000000001', 'VENDOR-01', 'radar'), ('000000000002', 'VENDOR-02', 'unknown')`);
  await db.query(`INSERT INTO radar_realtime_latest (mac, radar_number, isbed, online, time_stamp)
    VALUES ('000000000001',1,0,2,NOW()),('000000000001',2,1,2,NOW()-INTERVAL '5 minutes'),
           ('000000000002',1,1,1,NOW()-INTERVAL '5 minutes')`);
  const radar = await (await get('/devices/VENDOR-01')).json();
  assert.deepEqual([radar.productGroup, radar.transport, radar.brokerConnected, radar.connection, radar.dataFresh, radar.usage],
    ['vendor_radar', 'vendor_http', null, 'online', true, 'unknown']);
  const old = await (await get('/devices/VENDOR-02')).json();
  assert.deepEqual([old.productGroup, old.connection, old.dataFresh, old.usage],
    ['vendor_unclassified', 'unknown', false, 'unknown']);
  const overview = await (await get('/overview?productKey=vendor_radar')).json();
  assert.equal(overview.total, 1);
  assert.ok(overview.storage && 'rawRetentionDays' in overview.storage);
});

test('historical archive events enforce permission and use the Shanghai day', async () => {
  await db.query(`INSERT INTO iot_telemetry_events (sn, product_key, hour_at, event_at, packet_id, kind)
    VALUES ('FORMAL-03','cis_ip','2026-12-05 15:00:00+00','2026-12-05 15:59:59+00',1,'disconnected'),
           ('FORMAL-03','cis_ip','2026-12-05 16:00:00+00','2026-12-05 16:00:00+00',2,'connected')`);
  const path = '/devices/FORMAL-03/archive-events?day=2026-12-06';
  assert.equal((await get(path, viewer)).status,403);
  assert.equal((await get(path.replace('12-06', '02-31'))).status,400);
  const response = await get(path);
  assert.equal(response.status,200);
  assert.deepEqual((await response.json()).events.map((event: {kind:string}) => event.kind), ['connected']);
});
