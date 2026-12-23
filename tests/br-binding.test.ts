/** BR #4/#5/#6. Local-only delivery, transfer and report authorization tests. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Hono } from 'hono';

const db = mkdtempSync(join(tmpdir(), 'xm-br-'));
Object.assign(process.env, {
  USE_PGLITE: '1', PGLITE_DATA_DIR: db, MQTT_CONTROL_URL: '', MQTT_ADMIN_TOKEN: '',
  JWT_SECRET: randomUUID(), RADAR_VENDOR_THIN_MATTRESS_PUSH_SECRET: randomUUID(),
});
const { query, closeDb } = await import('../src/db/client.js');
const { config } = await import('../src/config.js');
assert(config.usePglite && config.pgliteDataDir === db);
const { runMigrations } = await import('../src/db/migrate.js');
const { radarRoutes } = await import('../src/routes/radar.js');
const { adminRoutes } = await import('../src/routes/admin/index.js');
const { syncRoutes } = await import('../src/routes/sync.js');
const { signToken } = await import('../src/lib/jwt.js');
const { signAdminToken } = await import('../src/lib/adminJwt.js');
const { setRadarMqttPublisher } = await import('../src/services/radarMqtt.js');
const { resolveRadarVendorIdentity } = await import('../src/services/radar.js');
const app = new Hono().route('/api/radar', radarRoutes).route('/admin', adminRoutes).route('/sync', syncRoutes);
const [owner, other, agent, role] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const a = await signToken({ type: 'user', sub: owner });
const b = await signToken({ type: 'user', sub: other });
const guest = await signToken({ type: 'guest', sub: randomUUID() });
const admin = await signAdminToken({ sub: agent, role: 'agent', permissions: ['*'] });
const perms = ['iot:read','iot:accounts','iot:provision','iot:unbind'];
const userPath = '/api/radar/bind', staffPath = '/admin/radar/bind';
const reason = 'fixture delivery verification';
const target = (mac: string) => ({ mac, radarNumber: 1 });
const req = (token: string, url: string, data?: unknown, method = data === undefined ? 'GET' : 'POST') =>
  app.request(url, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
async function read(response: Promise<Response>, status = 200) {
  const r = await response;
  const data = await r.json();
  assert.equal(r.status, status, r.status + ' ' + (data as any)?.error);
  return data as Record<string, any>;
}
const staff = (mac: string) => read(req(admin, staffPath + '/status?mac=' + mac));
const user = (token: string, mac: string) => read(req(token, userPath + '/status?mac=' + mac));
const confirm = (token: string, mac: string, code: string) => req(token, userPath + '/confirm', { ...target(mac), code });
const unbind = (token: string, mac: string) => req(token, userPath, target(mac), 'DELETE');
async function issue(mac: string) {
  const { revision } = await staff(mac);
  return read(req(admin, staffPath + '/issue', { ...target(mac), reason, revision }));
}
before(async () => {
  setRadarMqttPublisher(async () => {});
  await runMigrations();
  await runMigrations();
  await query("INSERT INTO users(id,username,password_hash) VALUES ($1,'a','-'), ($2,'b','-')", [owner,other]);
  await query("INSERT INTO admin_roles(id,name,permissions_json) VALUES ($1,'agent',$2)", [role, JSON.stringify(perms)]);
  await query("INSERT INTO admin_users(id,username,password_hash,role_id) VALUES ($1,'agent','-',$2)", [agent,role]);
});
after(async () => {
  await closeDb();
  rmSync(db, { recursive: true, force: true });
});

test('real user and current admin permissions required, no implicit side fallback', async () => {
  const mac = '020000000010';
  await read(req('', userPath + '/start', target(mac)), 401);
  await read(req(guest, userPath + '/start', target(mac)), 403);
  await read(req(a, staffPath + '/status?mac=' + mac), 401);
  await read(req(a, userPath + '/start', { mac, radarNumber: 2 }), 400);
  await read(req(a, userPath + '/start', { mac: 'XX' + mac, radarNumber: 1 }), 400);
  await read(req(a, userPath + '/status?mac=' + mac + '&radar=1&radar=2'), 400);
  const { revision } = await staff(mac);
  await read(req(admin, staffPath + '/issue', { ...target(mac), reason: ' ', revision }), 400);
  await query("UPDATE admin_roles SET permissions_json=$1", [JSON.stringify(perms.slice(0,2))]);
  await read(req(admin, staffPath + '/issue', { ...target(mac), reason, revision }), 403);
  await query("UPDATE admin_roles SET permissions_json=$1", [JSON.stringify(perms.slice(0,3))]);
  await read(req(admin, staffPath + '/revoke', { ...target(mac), reason, revision }), 403);
  await query("UPDATE admin_roles SET permissions_json=$1", [JSON.stringify(perms)]);
});

test('app registry and authenticated vendor upload alone confer no rights; one code grants only its side', async () => {
  const mac = '020000000011';
  await read(req(a, '/sync/device_registry', {version:0,data:[{ adapterId: 'br-mattress', deviceId: mac }]}, 'PUT'));
  const send = async () => read(req(process.env.RADAR_VENDOR_THIN_MATTRESS_PUSH_SECRET!,
    '/api/radar/vendor/thin-mattress/datapost', [{mac, radarNumber:1, online:1, timeStamp:new Date().toISOString()}]));
  await send();
  const latest = '/api/radar/latest?mac=' + mac;
  assert.equal((await read(req(a, latest), 404)).error, 'not_bound');
  assert.equal((await read(req(a, userPath + '/start', target(mac)))).state, 'needs_code');
  const { code } = await issue(mac);
  assert.match(code,/^([0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/);
  const logs = (await query('SELECT * FROM admin_audit_logs')).rows;
  const pending = (await query('SELECT * FROM radar_br_activations')).rows;
  assert(!JSON.stringify([logs,pending,await staff(mac)]).includes(code));
  assert.equal((await read(confirm(a,mac,code.toLowerCase().replaceAll('-', ' ')))).state, 'bound');
  const initial = await user(a, mac);
  assert.equal(initial.online, false);
  assert.equal(initial.lastSeenAt, null);
  const myDevices = await read(req(a, '/api/radar/my-devices'));
  assert.equal(myDevices[0].adapterId, 'br-mattress');
  assert.deepEqual(await read(req(b, '/api/radar/my-devices')), []);
  assert.equal((await read(req(a, latest), 404)).error, 'no data');
  await read(confirm(a,mac,code));
  assert.equal((await user(a,mac)).boundAt,initial.boundAt);
  await send();
  assert.equal((await user(a, mac)).online,true);
  await read(req(a,latest));
  await read(req(a,latest + '&radar=2'),404);
  await read(confirm(b,mac,code),400);
  await read(unbind(b,mac));
  assert.deepEqual(await user(b, mac), { ...target(mac), state:'unbound',online:false,lastSeenAt:null,boundAt:null });
  assert.equal((await user(a,mac)).online,true);
  for (const expression of ["online=0", "online=1,time_stamp=NOW()-INTERVAL '4 minutes'", "time_stamp=NOW()+INTERVAL '5 seconds'"]) {
    await query(`UPDATE radar_realtime_latest SET ${expression} WHERE mac=$1`,[mac]);
    assert.equal((await user(a,mac)).online,false);
  }
  await read(unbind(a,mac));
  await read(unbind(a,mac));
  await read(confirm(a,mac,code),400);
  assert.equal((await user(a,mac)).state,'unbound');
});

test('reissue and expiry invalidate previous codes, stale admin requests fail and two owners cannot race', async () => {
  const mac = '020000000012';
  const first = await issue(mac);
  const second = await issue(mac);
  await read(confirm(a,mac,first.code),400);
  await query("UPDATE radar_br_activations SET expires_at=NOW() WHERE mac=$1",[mac]);
  await read(confirm(a,mac,second.code),400);
  const third = await issue(mac);
  const attempts = await Promise.all([confirm(a,mac,third.code),confirm(b,mac,third.code)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,400]);
  const current = attempts[0].ok ? a : b;
  const next = current === a ? b : a;
  const view = await staff(mac);
  assert.equal(view.bound,true);
  assert.equal(view.activeCodeExpiresAt,null);
  const revoke = (revision:string) => req(admin,staffPath + '/revoke',{...target(mac),reason,revision});
  assert.equal((await read(revoke(third.revision),409)).error, 'stale_revision');
  await read(req(admin,staffPath + '/issue',{...target(mac),reason,revision:view.revision}),409);
  await query("INSERT INTO radar_sleep_reports(mac,radar_number,sleep_id,sdate,edate) VALUES ($1,1,'old',NOW(),NOW())",[mac]);
  assert.equal((await read(req(current, '/api/radar/reports?mac='+mac))).reports.length,1);
  await read(revoke(view.revision));
  await read(req(current, '/api/radar/reports?mac='+mac),404);
  const fourth = await issue(mac);
  await read(confirm(next,mac,fourth.code));
  assert.deepEqual((await read(req(next, '/api/radar/reports?mac='+mac))).reports, []);
  await read(revoke(view.revision),409);
});

test('a known radar cannot be claimed, even if a pending BR device is reclassified', async () => {
  const mac = '020000000013';
  const {code}=await issue(mac);
  await read(confirm(b,mac,code));
  await resolveRadarVendorIdentity(mac,mac,'radar');
  assert.equal((await user(b,mac)).state,'unbound');
  await read(req(b,'/api/radar/latest?mac='+mac),404);
  const {revision}=await staff(mac);
  await read(req(admin,staffPath + '/revoke',{...target(mac),reason,revision}));
  const status=await staff(mac);
  assert.equal((await read(req(admin,staffPath + '/issue',{...target(mac),reason,revision:status.revision}),409)).error,'wrong_device_kind');
});

test('failed confirmations are rate limited, and unrelated accounts cannot consume a code', async () => {
  const mac = '020000000014';
  const {code,revision}=await issue(mac);
  await read(req(admin,staffPath + '/revoke',{...target(mac),reason,revision}));
  await read(confirm(b,mac,code),400);
  for (let i=0;i<10;i++) await confirm(b,mac,code);
  const response=await confirm(b,mac,code);
  assert.equal(response.status,429);
  assert(Number(response.headers.get('Retry-After'))>0);
});

test('a CIS registration cannot expose operator-only BR mirror payloads, even for a reused serial', async () => {
  const iot = await import('../src/services/iot.js');
  const sn = 'TESTBR2601';
  await assert.rejects(iot.bindIotDevice({ userId: owner, sn, productKey: 'br_mattress' }), /归属验证/);
  await iot.bindIotDevice({ userId: owner, sn, model: 'CIS-IB' });
  await query(`INSERT INTO iot_messages(sn,product_key,topic,raw_json)
               VALUES ($1,'br_mattress','/sys/br_mattress/fixture/up/telemetry/side_1','{"online":1}'),
                      ($1,'br_mattress','fixture/up/realtime','{"hr":68}')`, [sn]);
  assert.deepEqual(await iot.listOwnedIotMessages(owner, sn), []);
  assert.equal(await iot.getOwnedIotLatest(owner, sn), null);
  await query(`INSERT INTO iot_products(product_key,name) VALUES ('br_mattress','BR') ON CONFLICT DO NOTHING`);
  await query(`INSERT INTO iot_devices(sn,product_key,device_secret) VALUES ($1,'br_mattress','-')`, [sn]);
  await assert.rejects(iot.bindIotDevice({ userId: owner, sn, model: 'CIS-IB' }), /归属验证/);
});

test('old ordinary radar grants remain readable and cannot be removed via BR endpoints', async () => {
  const mac = '020000000015';
  await query('INSERT INTO radar_device_bindings(mac,radar_number,user_id) VALUES ($1,1,$2)',[mac,owner]);
  const original = await staff(mac);
  assert.equal(original.canRevoke,false);
  await read(unbind(a,mac));
  await read(req(admin, staffPath + '/revoke',{...target(mac),reason,revision:original.revision}),409);
  await read(req(a,'/api/radar/reports?mac='+mac));
  assert.equal((await staff(mac)).bound,true);
});

test('BR #4: ordinary radar reports keep database creation time through retries and revisions', async () => {
  const { ingestRadarReports } = await import('../src/services/radar.js');
  const mac = '020000000021';
  await resolveRadarVendorIdentity(mac, mac, 'radar');
  await query('INSERT INTO radar_device_bindings(mac,radar_number,user_id) VALUES ($1,1,$2)', [mac, owner]);
  const sample = new Date(Date.now() + 1_000).toISOString();
  const report = { mac, sleep_id: 'ordinary', sleep_score: 71, sdate: sample, edate: sample };
  const created = async () => (await query<{ created_at: Date }>(
    'SELECT created_at FROM radar_sleep_reports WHERE mac=$1', [mac])).rows[0]!.created_at;
  const early = new Date(Date.now() - 30_000);
  assert.equal((await ingestRadarReports([report], early)).length, 1);
  const first = await created();
  assert(first > early);
  assert.equal((await ingestRadarReports([report], early)).length, 0);
  assert.equal((await ingestRadarReports([{ ...report, sleep_score: 84 }], early)).length, 1);
  assert.deepEqual(await created(), first);
  assert.equal((await read(req(a, '/api/radar/report?mac=' + mac))).sleep_score, 84);
});

test('legacy GET and PUT reporting-policy exclude BR binding and vendor registration independently', async () => {
  const { iotRoutes } = await import('../src/routes/iot.js');
  const api = new Hono().route('/iot', iotRoutes);
  for (const [sn, mapping, product] of [
    ['BRLEGACY12345', 'br_mattress', 'cis_ib'],
    ['CISLEGACY1234', 'cis_ib', 'br_mattress'],
  ]) {
    await query('INSERT INTO iot_products(product_key,name) VALUES ($1,$1) ON CONFLICT DO NOTHING', [product]);
    await query("INSERT INTO iot_devices(sn,product_key,device_secret) VALUES ($1,$2,'-')", [sn, product]);
    await query('INSERT INTO iot_device_bindings(sn,user_id,product_key) VALUES ($1,$2,$3)', [sn, owner, mapping]);
    for (const method of ['GET', 'PUT']) {
      const response = await api.request('/iot/devices/' + sn + '/reporting-policy', {
        method, headers: { Authorization: 'Bearer ' + a, 'Content-Type': 'application/json' },
        body: method === 'PUT' ? JSON.stringify({ mode: 'legacy' }) : undefined,
      });
      assert.equal(response.status, 404);
      assert.equal((await response.json()).error, 'not_found');
    }
  }
});

test('BR #4: reports received before transfer stay private across delayed batches, retries and corrections', async () => {
  const mac = '020000000020';
  const recipient = randomUUID();
  await query("INSERT INTO users(id,username,password_hash) VALUES($1,'report recipient','-')", [recipient]);
  const token = await signToken({ type: 'user', sub: recipient });
  await read(confirm(a, mac, (await issue(mac)).code));
  const path = '/api/radar/vendor/thin-mattress/reportpost';
  const secret = process.env.RADAR_VENDOR_THIN_MATTRESS_PUSH_SECRET!;
  const sample = { mac, radar_number: 1, sleep_score: 73,
    sdate: new Date(Date.now() + 60_000).toISOString(), edate: new Date(Date.now() + 90_000).toISOString() };
  const delayed = { ...sample, sleep_id: 'delayed' };
  const retry = { ...sample, sleep_id: 'retry' };
  const corrected = { ...sample, sleep_id: 'corrected' };
  const request = new Request('https://test.invalid' + path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
    body: JSON.stringify([delayed, retry, corrected]),
  });
  // BR #4: finish reading the original request only after a new grant and
  // a second batch. Device times alone would make all three rows visible.
  const readBody = request.text.bind(request);
  request.text = async () => {
    await read(unbind(a, mac));
    await read(confirm(token, mac, (await issue(mac)).code));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await read(req(secret, path, [retry, { ...corrected, sleep_score: 86 }]));
    return readBody();
  };
  assert.equal((await read(app.request(request))).stored, 2);
  const list = '/api/radar/reports?mac=' + mac;
  const single = '/api/radar/report?mac=' + mac;
  assert.deepEqual((await read(req(token, list))).reports, []);
  assert.equal((await read(req(token, single), 404)).error, 'no report');
  assert.equal((await read(req(a, list), 404)).error, 'not_bound');
  await read(req(secret, path, [{ ...delayed, sleep_score: 79 }, { ...sample, sleep_id: 'fresh' }]));
  assert.deepEqual((await read(req(token, list))).reports.map((r: any) => r.sleep_id), ['fresh']);
  assert.equal((await read(req(token, single))).sleep_id, 'fresh');
});

test('BR #4: delayed duplicates leave ordinary radar receipt times intact', async () => {
  const { ingestRadarRealtime } = await import('../src/services/radar.js');
  const mac = '020000000023';
  await resolveRadarVendorIdentity(mac, mac, 'radar');
  await query('INSERT INTO radar_device_bindings(mac,radar_number,user_id) VALUES ($1,1,$2)', [mac, owner]);
  const sample = { mac, timeStamp: new Date().toISOString(), online: 1 };
  const readTimes = async () => (await query(`SELECT r.updated_at, s.first_received_at, s.samples
    FROM radar_realtime_latest r JOIN radar_realtime_series s USING (mac, radar_number) WHERE r.mac=$1`, [mac])).rows;
  assert.equal((await ingestRadarRealtime([sample])).length, 1);
  const first = await readTimes();
  assert.equal(first.length, 1);
  assert.equal((await ingestRadarRealtime([sample], new Date(Date.now() - 60_000))).length, 0);
  assert.deepEqual(await readTimes(), first);
});

test('BR #4: an identical realtime retry during transfer cannot hide an earlier receipt', async () => {
  const { loadDeviceEpochs } = await import('../src/services/cbti/nightMonitor.js');
  const { RADAR_SERIES_BUCKET_MS: size } = await import('../src/services/radar.js');
  const mac = '020000000022';
  const [first, next] = [randomUUID(), randomUUID()];
  await query("INSERT INTO users(id,username,password_hash) VALUES ($1,'first sensor user','-'),($2,'next sensor user','-')", [first, next]);
  const sender = await signToken({ type: 'user', sub: first });
  const recipient = await signToken({ type: 'user', sub: next });
  await read(confirm(sender, mac, (await issue(mac)).code));
  const bucket = Math.ceil(Date.now() / size) * size + size;
  const sample = { mac, radarNumber: 1, online: 1, isbed: 1, heartRate: 71, timeStamp: new Date(bucket + 100).toISOString() };
  const path = '/api/radar/vendor/thin-mattress/datapost';
  const secret = process.env.RADAR_VENDOR_THIN_MATTRESS_PUSH_SECRET!;
  const original = new Request('https://test.invalid' + path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
    body: JSON.stringify([sample]),
  });
  // BR #4: the earlier request is still being read when the retry commits under the new grant.
  const readBody = original.text.bind(original);
  original.text = async () => {
    await read(unbind(sender, mac));
    await read(confirm(recipient, mac, (await issue(mac)).code));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await read(req(secret, path, [sample]))).stored, 1);
    return readBody();
  };
  let forwarded = 0;
  setRadarMqttPublisher(async () => { forwarded++; });
  try {
    assert.equal((await read(app.request(original))).stored, 0);
    assert.equal(forwarded, 1);
    const result = await query(`SELECT s.samples, s.first_received_at < b.bound_at AS bucket_before,
        r.updated_at < b.bound_at AS latest_before
      FROM radar_realtime_series s JOIN radar_device_bindings b USING (mac, radar_number)
      JOIN radar_realtime_latest r USING (mac, radar_number) WHERE s.mac=$1`, [mac]);
    assert.deepEqual(result.rows, [{ samples: 1, bucket_before: true, latest_before: true }]);
    await read(req(recipient, '/api/radar/latest?mac=' + mac), 404);
    const device = { kind: 'radar' as const, id: mac, radarNumber: 1 };
    assert.deepEqual(await loadDeviceEpochs(next, device, bucket, bucket + size), []);
    const fresh = { ...sample, timeStamp: new Date(bucket + size).toISOString(), heartRate: 81 };
    assert.equal((await read(req(secret, path, [fresh, sample]))).stored, 1);
    assert.equal(forwarded, 2);
    assert.equal((await read(req(recipient, '/api/radar/latest?mac=' + mac))).heartRate, 81);
  } finally {
    setRadarMqttPublisher(async () => {});
  }
});

test('transfer quarantines buckets with pre-grant receipt times, including mixed, delayed and legacy rows', async () => {
  const { loadDeviceEpochs } = await import('../src/services/cbti/nightMonitor.js');
  const { ingestRadarRealtime, RADAR_SERIES_BUCKET_MS: size } = await import('../src/services/radar.js');
  const mac = '020000000017';
  const device = { kind: 'radar' as const, id: mac, radarNumber: 1 };
  const first = Math.ceil(Date.now() / size) * size + size;
  const epoch = (index: number, heartRate: number) => ({
    mac, radarNumber: 1, timeStamp: new Date(first + size * index + heartRate).toISOString(),
    heartRate, online: 1, isbed: 1,
  });
  const oldReceipt = new Date();
  const recipient = randomUUID();
  await query("INSERT INTO users(id,username,password_hash) VALUES($1,'new owner','-')", [recipient]);
  const token = await signToken({ type: 'user', sub: recipient });
  await read(confirm(a, mac, (await issue(mac)).code));
  await ingestRadarRealtime([epoch(0, 71), epoch(1, 72)]);
  await read(unbind(a, mac));
  await read(confirm(token, mac, (await issue(mac)).code));
  await new Promise((resolve) => setTimeout(resolve, 5));
  await query('INSERT INTO radar_realtime_series(mac, radar_number, bucket_at, samples) VALUES ($1,1,$2,1)',
    [mac, new Date(first + size * 2)]);
  await ingestRadarRealtime([epoch(1, 81), epoch(2, 82), epoch(3, 83), epoch(4, 84)]);
  await ingestRadarRealtime([epoch(3, 73)], oldReceipt);
  const from = first - size;
  const to = first + 6 * size;
  const current = await loadDeviceEpochs(recipient, device, from, to);
  assert.deepEqual(current.map(e => e.hrMean), [84]);
  assert.deepEqual(await loadDeviceEpochs(owner, device, from, to), []);
  // Simulate concurrent revocation after aggregation but before delivery.
  const revoked = await loadDeviceEpochs(recipient, device, from, to, async (sql, args) => {
    const result = await query(sql, args);
    if (sql.includes('FROM radar_realtime_series')) await read(unbind(token, mac));
    return result;
  });
  assert.deepEqual(revoked, []);
});

test('audit identifiers are opaque and reasons reject copied codes, MACs and credentials', async () => {
  const mac = '020000000018';
  const { code, revision } = await issue(mac);
  for (const note of [
    '凭据 ' + code, '换发 ' + code.replaceAll('-', '').toLowerCase(),
    '处理 ' + mac, '设备 02:00:00:00:00:18', 'Wi-Fi 密码 fixture', 'Bearer fixture',
    'token=fixture', 'https://example.invalid/datapost/private', 'api_key fixture',
  ]) {
    const result = await read(req(admin, staffPath + '/revoke', { ...target(mac), reason: note, revision }), 400);
    assert.equal(result.error, 'invalid_input');
    assert(!JSON.stringify(result).includes(note));
  }
  await read(req(admin, staffPath + '/revoke', { ...target(mac), reason, revision }));
  const logs = (await query("SELECT * FROM admin_audit_logs WHERE resource_type='br_mattress'")).rows;
  assert(logs.some(log => log.action === 'br.revoke'));
  for (const log of logs) assert.match(log.resource_id, /^[a-f0-9]{64}$/);
  assert(!JSON.stringify(logs).includes(mac));
  assert(!JSON.stringify(logs).includes(code));
});

test('route logs hide credentials and MACs, preserving ordinary non-radar logging', async (t) => {
  const { createApp } = await import('../src/app.js');
  const lines: string[] = [];
  const capture = (...data: unknown[]) => lines.push(JSON.stringify(data));
  t.mock.method(console, 'log', capture);
  t.mock.method(console, 'error', capture);
  const api = createApp();
  const marker = 'PRIVATE_CHECK_18935';
  for (const path of ['/api/radar/bind/status', '/api/radar/latest', '/admin/radar/bind/status']) {
    await api.request(path + '?mac=' + marker);
  }
  for (const path of ['/api/radar/datapost/', '/api/radar/vendor/thin-mattress/reportpost/']) {
    await api.request(path + marker + '?token=' + marker, { method: 'POST' });
  }
  await api.request('/health?test=unrelated-route');
  const output = lines.join('\n');
  assert(!output.includes(marker));
  assert(output.includes('/api/radar/bind/status'));
  assert(output.includes('/admin/radar/bind/status'));
  assert(output.includes('unrelated-route'));
});
