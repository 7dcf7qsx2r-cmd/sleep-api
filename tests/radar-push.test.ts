/**
 * 生物雷达 / BR 系列床垫：厂商推送鉴权、双雷达分侧存取、旧表主键升级。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'sleep-api-radar-'));
const fixtureMac = (id: number) => Buffer.from([2, 0, 0, 0, 171, id]).toString('hex').toUpperCase();
const digestOf = (id: number) => createHash('sha256').update(fixtureMac(id), 'utf8').digest('hex');
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dataDir;
process.env.RADAR_PUSH_SECRET = 'push-secret-1';
process.env.RADAR_VENDOR_RADAR_PUSH_SECRET = 'push-radar-only';
process.env.RADAR_VENDOR_THIN_MATTRESS_PUSH_SECRET = 'push-thin-only';
process.env.RADAR_VENDOR_UTC_OFFSET = '+08:00';
process.env.RADAR_VENDOR_DEVICE_UTC_OFFSETS = `${digestOf(1)}=+05:30`;

let closeDb: typeof import('../src/db/client.js').closeDb;
let query: typeof import('../src/db/client.js').query;
let radar: typeof import('../src/services/radar.js');
let routes: typeof import('../src/routes/radar.js');
let RADAR_MIGRATION_STATEMENTS: string[];

before(async () => {
  ({ closeDb, query } = await import('../src/db/client.js'));
  ({ RADAR_MIGRATION_STATEMENTS } = await import('../src/db/radarSchema.js'));
  const { CBTI_MIGRATION_STATEMENTS } = await import('../src/db/cbtiSchema.js');
  radar = await import('../src/services/radar.js');
  routes = await import('../src/routes/radar.js');

  // 上线前的旧结构：主键只有 mac，radar_number 可空，报告表没有 radar_number
  await query(`CREATE TABLE radar_realtime_latest (
    mac TEXT PRIMARY KEY,
    radar_number INT,
    heart_rate INT,
    respiratory_rate INT,
    isbed INT,
    signal INT,
    alarm_type INT,
    online INT,
    time_stamp TIMESTAMPTZ,
    raw_json JSONB NOT NULL DEFAULT '{}',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await query(`CREATE TABLE radar_sleep_reports (
    sleep_id TEXT PRIMARY KEY,
    mac TEXT NOT NULL,
    inbed_time INT,
    outbed_time INT,
    deep_sleeptime INT,
    light_sleeptime INT,
    rem_time INT,
    wake_time INT,
    sleep_score INT,
    sdate TIMESTAMPTZ,
    edate TIMESTAMPTZ,
    assess_json JSONB,
    heartlist_json JSONB,
    resplist_json JSONB,
    datelist_json JSONB,
    raw_json JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await query(
    `INSERT INTO radar_realtime_latest (mac, heart_rate, isbed, online) VALUES ('246F28ABC618', 72, 1, 1)`,
  );
  await query(
    `INSERT INTO radar_sleep_reports (sleep_id, mac, sleep_score) VALUES ('legacy-report', '246F28ABC618', 81)`,
  );
  for (const sql of CBTI_MIGRATION_STATEMENTS.filter((s) => s.includes('radar_realtime_series'))) {
    await query(sql);
  }
});

after(async () => {
  await closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('radar push token', () => {
  test('no secret configured rejects vendor pushes', () => {
    assert.equal(routes.radarPushTokenOk('', {}), false);
  });

  test('accepts Bearer, ?token= or path token; rejects others', () => {
    const secret = 'abc123';
    assert.equal(routes.radarPushTokenOk(secret, { authorization: 'Bearer abc123' }), true);
    assert.equal(routes.radarPushTokenOk(secret, { queryToken: 'abc123' }), true);
    assert.equal(routes.radarPushTokenOk(secret, { pathToken: 'abc123' }), true);
    assert.equal(routes.radarPushTokenOk(secret, {}), false);
    assert.equal(routes.radarPushTokenOk(secret, { queryToken: 'abc12' }), false);
    assert.equal(routes.radarPushTokenOk(secret, { authorization: 'abc123' }), false);
  });
});

describe('radar storage', { concurrency: false }, () => {
  test('device defaults ignore invalid entries and exclude all occurrences of a repeated digest', async () => {
    const { parseRadarDeviceUtcOffsets } = await import('../src/config.js');
    assert.equal(parseRadarDeviceUtcOffsets().size, 0);
    const a = digestOf(1);
    const b = digestOf(2);
    for (const bad of ['', '+08', 'Z', '+0800', '+14:01', '-15:00', '+08:60', '+08:00=extra']) {
      assert.equal(parseRadarDeviceUtcOffsets(`${a}=${bad}`).size, 0);
    }
    for (const bad of [a.toUpperCase(), a.slice(1), fixtureMac(1)]) {
      assert.equal(parseRadarDeviceUtcOffsets(`${bad}=+08:00`).size, 0);
    }
    for (const pair of ['+08:00,+08:00', '+08:00,-07:00', '+08:00,bad', 'bad,+08:00', 'bad,bad,+08:00']) {
      const entries = pair.split(',').map(offset => `${a}=${offset}`);
      assert.deepEqual([...parseRadarDeviceUtcOffsets([`${b}=-14:00`, ...entries].join(','))], [[b, '-14:00']]);
    }
    assert.equal(radar.radarVendorUtcOffsetFor(fixtureMac(1)), '+05:30');
    assert.equal(radar.radarVendorUtcOffsetFor(fixtureMac(2)), '+08:00');
  });

  test('source timestamps require an explicit offset or a verified vendor default', () => {
    const now = Date.parse('2026-11-16T00:00:00Z');
    const parse = (value: string, defaultOffset = '') => radar.parseRadarTimestamp(value, defaultOffset, now)?.toISOString() ?? null;
    assert.equal(parse('2026-11-15 23:55:00+08:00'), '2026-11-15T15:55:00.000Z');
    assert.equal(parse('2026-11-15 23:55:00', '+08:00'), '2026-11-15T15:55:00.000Z');
    assert.equal(parse('2026-11-15 23:55:00'), null);
    assert.equal(parse('2026-02-30 23:55:00+08:00'), null);
    assert.equal(parse('2026-11-16T00:06:00Z'), null);
  });

  test('migration upgrades the single-column primary key and is idempotent', async () => {
    for (let pass = 0; pass < 2; pass += 1) {
      for (const sql of RADAR_MIGRATION_STATEMENTS) await query(sql);
    }
    const { rows: pk } = await query<{ cols: number }>(
      `SELECT array_length(conkey, 1) AS cols FROM pg_constraint
       WHERE conrelid = 'radar_realtime_latest'::regclass AND contype = 'p'`,
    );
    assert.equal(Number(pk[0]?.cols), 2);
    const { rows } = await query<{ radar_number: number }>(
      `SELECT radar_number FROM radar_realtime_latest WHERE mac = '246F28ABC618'`,
    );
    assert.equal(Number(rows[0]?.radar_number), 1);
    const legacyReport = await radar.getSleepReport('246F28ABC618', undefined, 1);
    assert.equal(legacyReport?.sleep_id, 'legacy-report');
    assert.equal(legacyReport?.sleep_score, 81);
  });

  test('two sides of a dual-radar mattress are stored separately', async () => {
    await radar.upsertRealtime([
      { mac: '3C:71:BF:2E:99:99', radarNumber: 1, heartRate: 0, isbed: 0, online: 1, timeStamp: '2026-10-13 22:00:00', raw: { deviceModel: 35, turn: 0 } },
      { mac: '3C71BF2E9999', radarNumber: 2, heartRate: 66, respiratoryRate: 20, isbed: 1, online: 1, timeStamp: '2026-10-13 22:00:00', raw: { deviceModel: 35, turn: 3 } },
    ]);
    const both = await radar.getLatestRealtime('3c71bf2e9999');
    assert.equal(both?.radarNumber, 1);
    assert.equal(both?.isbed, 0);
    assert.equal(both?.radars.length, 2);
    assert.equal(both?.deviceModel, 35);

    const right = await radar.getLatestRealtime('3C71BF2E9999', 2);
    assert.equal(right?.radarNumber, 2);
    assert.equal(right?.heartRate, 66);
    assert.equal(right?.turn, 3);
    assert.equal(right?.radars.length, 1);

    const known = await radar.listKnownDevices();
    assert.equal(known.filter((d) => d.mac === '3C71BF2E9999').length, 1);
  });

  test('reports keep radar_number and can be filtered by side', async () => {
    await radar.upsertReports([
      { sleep_id: 'r-left', mac: '3C71BF2E9999', radar_number: 1, deep_sleeptime: 60, sdate: '2026-10-12 23:00:00' },
      { sleep_id: 'r-right', mac: '3C71BF2E9999', radar_number: 2, deep_sleeptime: 90, sdate: '2026-10-12 23:10:00' },
    ]);
    const right = await radar.getSleepReport('3C71BF2E9999', undefined, 2);
    assert.equal(right?.sleep_id, 'r-right');
    assert.equal(right?.radar_number, 2);
    const left = await radar.listSleepReports('3C71BF2E9999', 90, 1);
    assert.deepEqual(left.map((r) => r.sleep_id), ['r-left']);
  });

  test('report retries do not write or mirror again and IDs are scoped by device and side', async () => {
    const left = { sleep_id: 'same-id', mac: '3C71BF2E9A11', radar_number: 1, sleep_score: 71 };
    const right = { ...left, radar_number: 2, sleep_score: 82 };
    const another = { ...left, mac: '3C71BF2E9A12', sleep_score: 93 };
    assert.equal(await radar.upsertReports([left, right, another, left]), 3);
    assert.equal((await radar.getSleepReport(left.mac, undefined, 1))?.sleep_score, 71);
    assert.equal((await radar.getSleepReport(left.mac, undefined, 2))?.sleep_score, 82);
    assert.equal((await radar.getSleepReport(another.mac, undefined, 1))?.sleep_score, 93);
    assert.equal(await radar.upsertReports([{ ...left, sleep_score: 73 }]), 1);
    assert.equal(await radar.upsertReports([left]), 0);
    assert.equal((await radar.getSleepReport(left.mac, undefined, 1))?.sleep_score, 73);
  });

  test('concurrent realtime retries count once per side while original alarm changes are retained', async () => {
    const mac = '3C71BF2E9A13';
    const timeStamp = new Date(Date.now() - 30_000).toISOString();
    const item = { mac, radarNumber: 1, timeStamp, isbed: 1, heartRate: 65, alarmType: 0 };
    const changedAlarm = { ...item, alarmType: 4 };
    const otherSide = { ...item, radarNumber: 2 };
    const accepted = await Promise.all([radar.upsertRealtime([item]), radar.upsertRealtime([item])]);
    assert.equal(accepted[0]! + accepted[1]!, 1);
    assert.equal(await radar.upsertRealtime([changedAlarm, otherSide]), 2);
    const { rows } = await query<{ radar_number: number; samples: number }>(
      'SELECT radar_number, samples FROM radar_realtime_series WHERE mac = $1 ORDER BY radar_number', [mac],
    );
    assert.deepEqual(rows, [{ radar_number: 1, samples: 2 }, { radar_number: 2, samples: 1 }]);
  });

  test('late and untrusted packets do not replace newer realtime data; known samples use the same default side', async () => {
    const mac = '3C71BF2E999B';
    const latestAt = new Date(Date.now() - 20_000).toISOString();
    const earlier = new Date(Date.now() - 70_000).toISOString();
    await radar.upsertRealtime([
      { mac, heartRate: 71, isbed: 1, timeStamp: latestAt },
      { mac, heartRate: 59, isbed: 1, timeStamp: earlier },
      { mac, heartRate: 99, isbed: 1, timeStamp: 'yesterday' },
    ]);
    assert.equal((await radar.getLatestRealtime(mac, 1))?.heartRate, 71);
    const start = Date.now() - 120_000;
    const end = Date.now();
    assert.deepEqual((await radar.listRealtimeSeries(mac, start, end, 1)).map((row) => row.hrMean), [59, 71]);
    assert.deepEqual(await radar.listRealtimeSeries(mac, start, end, 0), []);
  });
});

describe('radar push routes', { concurrency: false }, () => {
  test('only the verified MAC gets a fallback across realtime, report and MQTT on the shared route', async () => {
    const { Hono } = await import('hono');
    const { config } = await import('../src/config.js');
    const { setRadarMqttPublisher } = await import('../src/services/radarMqtt.js');
    const app = new Hono().route('/api/radar', routes.radarRoutes);
    const trusted = fixtureMac(1);
    const unknown = fixtureMac(2);
    const decorated = trusted.toLowerCase().match(/../g)!.join(':');
    const sent: Array<string | undefined> = [];
    const send = async (path: string, items: unknown[]) => {
      const res = await app.request('/api/radar/' + path, {
        method: 'POST', body: JSON.stringify(items),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.radarPushSecret },
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).stored, items.length);
    };
    const previous = config.radarVendorUtcOffset;
    config.radarVendorUtcOffset = '';
    setRadarMqttPublisher(async ({ sourceAt }) => { sent.push(sourceAt); });
    try {
      // #5/#6 Mixed batches use the Wi-Fi MAC for timestamps, never the SN or product type.
      const timeStamp = '2025-01-02 05:30:01';
      const sdate = '2025-01-01 23:30:00';
      const edate = '2025-01-02 07:00:00';
      const bound = new Date('2025-01-01T16:00:00Z');
      await send('datapost', [{ mac: decorated, sn: 'TESTONLY01', timeStamp }, { mac: unknown, timeStamp }]);
      await send('reportpost', [trusted, unknown].map(mac => ({ mac, sleep_id: 'mixed', sdate, edate })));
      assert.equal((await radar.getLatestRealtime(trusted, 1, bound))?.timeStamp, '2025-01-02T00:00:01.000Z');
      assert.equal(await radar.getLatestRealtime(unknown, 1, bound), null);
      const report = await radar.getSleepReport(trusted, undefined, 1, bound);
      assert.equal(report?.sdate, '2025-01-01T18:00:00.000Z');
      assert.equal(report?.edate, '2025-01-02T01:30:00.000Z');
      assert.equal(await radar.getSleepReport(unknown, undefined, 1, bound), null);
      const series = await query(`SELECT mac, bucket_at FROM radar_realtime_series WHERE mac IN ($1, $2)`, [trusted, unknown]);
      assert.deepEqual(series.rows, [{ mac: trusted, bucket_at: new Date('2025-01-02T00:00:00Z') }]);
      assert.deepEqual(sent, ['2025-01-02T00:00:01.000Z', undefined, '2025-01-02T01:30:00.000Z', undefined]);
      const identity = await query('SELECT device_type FROM radar_vendor_identity WHERE mac = $1', [trusted]);
      assert.equal(identity.rows[0]?.device_type, 'unknown');
      await send('datapost', [{ mac: trusted, timeStamp: '2025-01-02T04:00:00+01:00' }, { mac: trusted }]);
      await send('reportpost', [{ mac: trusted, sleep_id: 'zoned', sdate, edate: '2025-01-02T04:00:00Z' }]);
      assert.deepEqual(sent.slice(4), ['2025-01-02T03:00:00.000Z', undefined, '2025-01-02T04:00:00.000Z']);
      assert.equal((await radar.getLatestRealtime(trusted, 1, bound))?.timeStamp, sent[4]);
      assert.equal((await radar.getSleepReport(trusted, undefined, 1, bound))?.edate, sent[6]);
    } finally {
      config.radarVendorUtcOffset = previous;
      setRadarMqttPublisher(null);
    }
  });

  test('only dedicated credentials identify products and accepted telemetry mirrors side and source time once', async () => {
    const { Hono } = await import('hono');
    const { setRadarMqttPublisher } = await import('../src/services/radarMqtt.js');
    const app = new Hono().route('/api/radar', routes.radarRoutes);
    const mac = '3C71BF2E9A14';
    const timeStamp = new Date(Date.now() - 1_000).toISOString();
    const raw = { mac, sn: 'RADAR0914', radarNumber: 2, timeStamp, productKey: 'br_mattress', deviceModel: 35 };
    const calls: { sourceAt?: string; sn: string; topic: string }[] = [];
    setRadarMqttPublisher(async (request) => { calls.push(request); });
    const send = (path: string, token: string, payload = raw) => app.request(`/api/radar${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify([payload]),
    });
    const readType = async () => (await query<{ device_type: string }>(
      'SELECT device_type FROM radar_vendor_identity WHERE mac = $1', [mac],
    )).rows[0]?.device_type;
    try {
      assert.equal((await send('/vendor/radar/datapost', 'push-secret-1')).status, 401);
      assert.equal((await send('/vendor/thin-mattress/datapost', 'push-radar-only')).status, 401);
      assert.equal((await send('/datapost', 'push-secret-1')).status, 200);
      assert.equal(await readType(), 'unknown');
      assert.equal((await send('/vendor/radar/datapost', 'push-radar-only')).status, 200);
      assert.equal(await readType(), 'radar');
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.topic, '/sys/br_mattress/RADAR0914/up/telemetry/side_2');
      assert.equal(calls[0]?.sourceAt, timeStamp);
      const conflicting = await send('/vendor/thin-mattress/datapost', 'push-thin-only', { ...raw, timeStamp: new Date().toISOString() });
      assert.equal((await conflicting.json()).stored, 0);
      assert.equal(await readType(), 'radar');
      const updated = await send('/datapost', 'push-secret-1', { ...raw, timeStamp: new Date().toISOString(), sn: 'REPORT0914' });
      assert.equal((await updated.json()).stored, 1);
      assert.equal(calls[1]?.sn, 'RADAR0914');
      assert.equal(await readType(), 'radar');
    } finally {
      setRadarMqttPublisher(null);
    }
  });

  test('path token and query token both authorize the vendor push', async () => {
    const { Hono } = await import('hono');
    const app = new Hono();
    app.route('/api/radar', routes.radarRoutes);
    const body = JSON.stringify([{ mac: 'AABBCCDDEEFF', radarNumber: 1, heartRate: 60, isbed: 1, online: 1 }]);
    const headers = { 'Content-Type': 'application/json' };

    const denied = await app.request('/api/radar/datapost', { method: 'POST', body, headers });
    assert.equal(denied.status, 401);

    const byPath = await app.request('/api/radar/datapost/push-secret-1', { method: 'POST', body, headers });
    assert.equal(byPath.status, 200);
    assert.deepEqual(await byPath.json(), { ret: 0, msg: 'ok', stored: 1 });

    const byQuery = await app.request('/api/radar/reportpost?token=push-secret-1', {
      method: 'POST',
      body: JSON.stringify([{ sleep_id: 's1', mac: 'AABBCCDDEEFF' }]),
      headers,
    });
    assert.equal(byQuery.status, 200);

    const wrongPath = await app.request('/api/radar/datapost/nope', { method: 'POST', body, headers });
    assert.equal(wrongPath.status, 401);
  });

  test('cloud reads require a valid user, the granted side, and data within the current binding', async () => {
    const { Hono } = await import('hono');
    const { signToken } = await import('../src/lib/jwt.js');
    const { loadDeviceEpochs } = await import('../src/services/cbti/nightMonitor.js');
    const app = new Hono().route('/api/radar', routes.radarRoutes);
    await query(`CREATE TABLE users (id UUID PRIMARY KEY, status TEXT NOT NULL, deleted_at TIMESTAMPTZ)`);
    const a = '00000000-0000-4000-8000-0000000000aa';
    const b = '00000000-0000-4000-8000-0000000000bb';
    await query(`INSERT INTO users (id, status) VALUES ($1, 'active'), ($2, 'active')`, [a, b]);
    const bearer = async (sub: string) => ({ Authorization: `Bearer ${await signToken({ sub, type: 'user' })}` });
    const headersA = await bearer(a);
    const headersB = await bearer(b);
    const mac = '3C71BF2E999A';
    const latest = `/api/radar/latest?mac=${mac}`;
    for (const route of [latest, `/api/radar/reports?mac=${mac}`, `/api/radar/report?mac=${mac}`, '/api/radar/my-devices']) {
      assert.equal((await app.request(route)).status, 401);
      assert.equal((await app.request(route, { headers: { Authorization: 'Bearer push-secret-1' } })).status, 401);
    }
    await query(`INSERT INTO radar_device_bindings (mac, radar_number, user_id, bound_at) VALUES ($1, 1, $2, NOW() - INTERVAL '12 hours'), ($1, 2, $3, NOW() - INTERVAL '12 hours')`, [mac, a, b]);
    const before = new Date(Date.now() - 24 * 3600_000).toISOString();
    const now = new Date().toISOString();
    await radar.upsertRealtime([
      { mac, radarNumber: 1, heartRate: 61, timeStamp: before, isbed: 1 },
      { mac, radarNumber: 2, heartRate: 75, timeStamp: now, isbed: 1 },
    ]);
    assert.equal((await app.request(latest, { headers: headersA })).status, 404);
    assert.equal((await app.request(`${latest}&radar=2`, { headers: headersA })).status, 404);
    assert.equal((await app.request(latest, { headers: headersB })).status, 404);
    const right = await app.request(`${latest}&radar=2`, { headers: headersB });
    assert.equal(right.status, 200);
    assert.equal((await right.json()).heartRate, 75);
    assert.equal((await app.request(`${latest}&radar=2x`, { headers: headersB })).status, 404);
    const allA = await app.request('/api/radar/my-devices', { headers: headersA });
    assert.deepEqual((await allA.json()).map((item: { radarNumber: number }) => item.radarNumber), [1]);
    await radar.upsertReports([
      { sleep_id: 'old-grant-report', mac, radar_number: 1, sdate: before, edate: now },
      { sleep_id: 'other-side-report', mac, radar_number: 2, sdate: now, edate: now },
    ]);
    assert.deepEqual(await (await app.request(`/api/radar/reports?mac=${mac}`, { headers: headersA })).json(), { reports: [] });
    assert.equal((await app.request(`/api/radar/report?mac=${mac}&radar=2`, { headers: headersB })).status, 200);
    assert.deepEqual(await loadDeviceEpochs(a, { id: mac, kind: 'radar', radarNumber: 2 }, Date.now() - 60_000, Date.now() + 30_000), []);
    await query(`DELETE FROM radar_device_bindings WHERE mac = $1 AND radar_number = 2`, [mac]);
    assert.equal((await app.request(`${latest}&radar=2`, { headers: headersB })).status, 404);
  });
});
