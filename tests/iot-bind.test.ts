/**
 * MQTT 床旁设备：账号绑定 + 仅本人可读原文。
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IOT_MIGRATION_STATEMENTS } from '../src/db/iotSchema.js';

const dataDir = mkdtempSync(join(tmpdir(), 'sleep-api-iot-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dataDir;

let closeDb: typeof import('../src/db/client.js').closeDb;
let query: typeof import('../src/db/client.js').query;
let iot: typeof import('../src/services/iot.js');

const USER_A = '00000000-0000-4000-8000-0000000000a1';
const USER_B = '00000000-0000-4000-8000-0000000000b2';

async function bindBeforeFixtureMessages(sn: string, model: string) {
  const binding = await iot.bindIotDevice({ userId: USER_A, sn, model });
  await query(`UPDATE iot_device_bindings SET bound_at = NOW() - INTERVAL '1 day' WHERE sn = $1`, [sn]);
  return binding;
}

before(async () => {
  ({ closeDb, query } = await import('../src/db/client.js'));
  iot = await import('../src/services/iot.js');

  await query(`CREATE TABLE users (
    id UUID PRIMARY KEY,
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL DEFAULT 'x',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
  )`);
  for (const sql of IOT_MIGRATION_STATEMENTS) {
    await query(sql);
  }
  await query(`INSERT INTO users (id, username) VALUES ($1, 'a'), ($2, 'b')`, [USER_A, USER_B]);
});

after(async () => {
  await closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('iot bind', { concurrency: false }, () => {
  test('bind is idempotent for the same user and blocks another account', async () => {
    const first = await iot.bindIotDevice({ userId: USER_A, sn: 'sndemo0001', model: 'CIS IB' });
    assert.equal(first.sn, 'SNDEMO0001');
    assert.equal(first.model, 'CIS-IB');
    assert.equal(first.productKey, 'cis_ib');
    const again = await iot.bindIotDevice({ userId: USER_A, sn: 'SNDEMO0001', alias: '床旁' });
    assert.equal(again.alias, '床旁');
    assert.equal(again.model, 'CIS-IB');
    await assert.rejects(
      () => iot.bindIotDevice({ userId: USER_B, sn: 'SNDEMO0001' }),
      (err: unknown) => err instanceof iot.IotBindError && err.code === 'already_bound',
    );
  });

  test('latest and messages are scoped to the bound user', async () => {
    await query(
      `INSERT INTO iot_products (product_key, name) VALUES ('xiaomian_mvp', 'mvp')
       ON CONFLICT (product_key) DO NOTHING`,
    );
    await query(
      `INSERT INTO iot_messages_latest (sn, topic, product_key, raw_json, received_at)
       VALUES ('SNDEMO0001', 'xiaomian_mvp/SNDEMO0001/up/realtime', 'xiaomian_mvp', '{"hr": 61}'::jsonb, NOW())
       ON CONFLICT (sn, topic) DO UPDATE SET raw_json = EXCLUDED.raw_json`,
    );
    await query(
      `INSERT INTO iot_messages (product_key, sn, topic, raw_json)
       VALUES ('xiaomian_mvp', 'SNDEMO0001', 'xiaomian_mvp/SNDEMO0001/up/realtime', '{"hr": 61}'::jsonb)`,
    );

    const latest = await iot.getOwnedIotLatest(USER_A, 'sndemo0001');
    assert.equal((latest?.raw as { hr?: number })?.hr, 61);
    assert.equal(latest?.sleepRaw, undefined);

    await assert.rejects(
      () => iot.getOwnedIotLatest(USER_B, 'SNDEMO0001'),
      (err: unknown) => err instanceof iot.IotBindError && err.code === 'not_found',
    );

    const mine = await iot.listBoundIotDevices(USER_A);
    assert.equal(mine.length, 1);
    const other = await iot.listBoundIotDevices(USER_B);
    assert.equal(other.length, 0);
  });

  test('transfer hides the previous owner data in messages, latest, epochs and sleep summary', async () => {
    const sn = 'TRANSFER0001';
    await bindBeforeFixtureMessages(sn, 'CIS-IP');
    const at = new Date(Date.now() - 10 * 60_000);
    const { sleepNightDate } = await import('../src/utils/civilDate.js');
    const nightDate = sleepNightDate(at);
    const topic = `/sys/cis_ip/${sn}/thing/property/post`;
    const { getOwnedSleepEpochs, getOwnedSleepSummary } = await import('../src/services/iotSleepEpochs.js');
    await query(`INSERT INTO iot_messages (product_key, sn, topic, raw_json, received_at)
       VALUES ('cis_ip', $1, $2, '{"params":{"deviceStatus":{"heart":61}}}', $3)`, [sn, topic, at]);
    await query(`INSERT INTO iot_sleep_epochs (sn, epoch_start, product_key, night_date, sample_count, in_bed_ratio, hr_mean)
       VALUES ($1, $2, 'cis_ip', $3, 20, 1, 61)`, [sn, at, nightDate]);
    assert.equal((await iot.listOwnedIotMessages(USER_A, sn)).length, 1);
    assert.equal((await getOwnedSleepEpochs(USER_A, sn, nightDate)).length, 1);
    const beforeAlias = (await iot.listBoundIotDevices(USER_A)).find((d) => d.sn === sn)!.boundAt;
    assert.equal((await iot.bindIotDevice({ userId: USER_A, sn, alias: '测试设备' })).boundAt, beforeAlias);
    await iot.unbindIotDevice(USER_A, sn);
    await iot.bindIotDevice({ userId: USER_B, sn, model: 'CIS-IP' });
    await assert.rejects(() => iot.getOwnedIotLatest(USER_A, sn), { code: 'not_found' });
    assert.equal(await iot.getOwnedIotLatest(USER_B, sn), null);
    assert.deepEqual(await iot.listOwnedIotMessages(USER_B, sn), []);
    assert.deepEqual(await getOwnedSleepEpochs(USER_B, sn, nightDate), []);
    assert.equal(await getOwnedSleepSummary(USER_B, sn, nightDate), null);
    await query(`INSERT INTO iot_messages (product_key, sn, topic, raw_json)
      VALUES ('cis_ip', $1, $2, '{"params":{"deviceStatus":{"heart":73}}}')`, [sn, topic]);
    assert.equal((await iot.listOwnedIotMessages(USER_B, sn)).length, 1);
  });

  test('pillow v4 returns the same evidence to the owner and watch and preserves archived summaries', async () => {
    const sn = 'V4PILLOW0001';
    const nightDate = '2026-12-01';
    const start = '2026-11-30T17:00:00.000Z';
    const epochAt = (i: number) => new Date(Date.parse(start) + i * 30_000).toISOString();
    const api = await import('../src/services/iotSleepEpochs.js');
    await iot.bindIotDevice({ userId: USER_A, sn, model: 'CIS-IP' });
    await query(`UPDATE iot_device_bindings SET bound_at = $2::timestamptz - INTERVAL '10 minutes' WHERE sn = $1`, [sn, start]);
    await query(
      `INSERT INTO iot_sleep_epochs
       (sn, product_key, night_date, epoch_start, sample_count, quality, in_bed_ratio, resp_rate, resp_prom, resp_amp, p_left, p_right)
       SELECT $1, 'cis_ip', $2::date, $3::timestamptz + i * INTERVAL '30 seconds',
              CASE WHEN i = 51 THEN 12 ELSE 30 END, CASE WHEN i = 51 THEN 'low' ELSE 'ok' END,
              CASE WHEN occupied THEN 1 ELSE 0 END, CASE WHEN occupied THEN 15 ELSE NULL END,
              CASE WHEN occupied THEN 35 ELSE 0 END, CASE WHEN occupied THEN 8 ELSE 0 END,
              CASE WHEN occupied THEN 800 ELSE 110 END, CASE WHEN occupied THEN 900 ELSE 160 END
       FROM (SELECT i, i BETWEEN 20 AND 145 AND i NOT BETWEEN 70 AND 75 AS occupied
             FROM generate_series(0, 169) AS slots(i) WHERE i <> 50) fixture`,
      [sn, nightDate, start],
    );

    const epochs = await api.getOwnedSleepEpochs(USER_A, sn, nightDate);
    assert.deepEqual(await api.getWatchSleepEpochs(sn, nightDate), epochs);
    const at = (i: number) => epochs.find((e) => e.epochStart === epochAt(i));
    assert.equal(epochs.length, 169);
    assert.equal(at(50), undefined); // 完全缺测由时间轴补格，没有原始测量行。
    assert.equal(at(51)?.dataQuality, 'insufficient');
    assert.equal(at(51)?.sleepStage, 'unknown');
    assert.equal(at(51)?.unknownReason, 'insufficient_samples');
    assert.equal(at(73)?.dataQuality, 'valid');
    assert.equal(at(73)?.pillowContact, 'off');
    assert.equal(at(73)?.sleepStage, 'unknown');
    assert.equal(at(73)?.stage, 'off');
    assert.equal(at(35)?.pillowContact, 'on');

    const owned = await api.getOwnedSleepSummary(USER_A, sn, nightDate);
    assert.ok(owned?.pillowMinutes);
    assert.equal(owned.algorithmVersion, 4);
    assert.equal(owned.pillowMinutes.offPillow, 3);
    assert.equal(owned.pillowMinutes.missing, 1);
    await api.recomputePillowNight(sn, nightDate, 'cis_ip');
    assert.deepEqual((await api.getSleepSession(sn, nightDate))?.pillowMinutes, owned.pillowMinutes);
    assert.deepEqual((await api.getWatchSleepSummary(sn, nightDate)).pillowMinutes, owned.pillowMinutes);
    await query(
      `UPDATE iot_sleep_sessions SET evidence_json = '{"algorithmVersion":3}'::jsonb, duration_minutes = 1 WHERE sn = $1`,
      [sn],
    );
    const refreshed = await api.getWatchSleepSummary(sn, nightDate);
    assert.equal(refreshed.algorithmVersion, 4);
    assert.deepEqual(refreshed.pillowMinutes, owned.pillowMinutes);
    assert.equal((await api.getSleepSession(sn, nightDate))?.algorithmVersion, 3);

    // 模拟保留期从夜间中途开始。仅剩后半夜时不能把半夜计算结果冒充完整历史。
    await query('DELETE FROM iot_sleep_epochs WHERE sn = $1 AND epoch_start < $2', [sn, epochAt(75)]);
    assert.equal((await api.recomputePillowNight(sn, nightDate, 'cis_ip')).algorithmVersion, 3);
    assert.equal((await api.getWatchSleepSummary(sn, nightDate)).algorithmVersion, 3);
    await query('DELETE FROM iot_sleep_epochs WHERE sn = $1', [sn]);
    await api.recomputePillowNight(sn, nightDate, 'cis_ip');
    const archived = await api.getWatchSleepSummary(sn, nightDate);
    assert.equal(archived.algorithmVersion, 3);
    assert.equal(archived.durationMinutes, 1);
    assert.equal(archived.pillowMinutes, undefined);
    assert.equal(await api.getOwnedSleepSummary(USER_A, sn, nightDate), null);
  });

  test('archived summary fallback requires the full Shanghai night and preceding feature input within this binding', async () => {
    const sn = 'ARCHIVE0001';
    const nightDate = '2026-08-20';
    const api = await import('../src/services/iotSleepEpochs.js');
    await iot.bindIotDevice({ userId: USER_A, sn, model: 'CIS-IP' });
    await query(`UPDATE iot_device_bindings SET bound_at = '2026-08-19T11:58:30+08:00' WHERE sn = $1`, [sn]);
    await query(`INSERT INTO iot_sleep_sessions (
      sn, night_date, product_key, sleep_start, sleep_end, duration_minutes, evidence_json
    ) VALUES ($1, $2::date, 'cis_ip', '2026-08-19T23:00:00+08:00', '2026-08-20T06:00:00+08:00', 420,
      '{"algorithmVersion":4,"sessions":[{"id":"night","sleepStart":"2026-08-19T15:00:00.000Z","sleepEnd":"2026-08-19T22:00:00.000Z","ended":true}]}')`,
    [sn, nightDate]);

    assert.deepEqual(await api.getOwnedSleepEpochs(USER_A, sn, nightDate), []);
    assert.equal((await api.getOwnedSleepSummary(USER_A, sn, nightDate))?.durationMinutes, 420);
    assert.equal((await api.getWatchSleepSummary(sn, nightDate)).durationMinutes, 420);
    await assert.rejects(() => api.getOwnedSleepSummary(USER_B, sn, nightDate), { code: 'not_found' });

    await query(`UPDATE iot_device_bindings SET bound_at = '2026-08-19T11:58:30.001+08:00' WHERE sn = $1`, [sn]);
    assert.equal(await api.getOwnedSleepSummary(USER_A, sn, nightDate), null);
    await iot.unbindIotDevice(USER_A, sn);
    await iot.bindIotDevice({ userId: USER_B, sn, model: 'CIS-IP' });
    await query(`UPDATE iot_device_bindings SET bound_at = '2026-08-19T22:30:00+08:00' WHERE sn = $1`, [sn]);
    assert.equal(await api.getOwnedSleepSummary(USER_B, sn, nightDate), null);
    await assert.rejects(() => api.getOwnedSleepSummary(USER_A, sn, nightDate), { code: 'not_found' });

    await query(`UPDATE iot_device_bindings SET bound_at = '2026-08-19T11:55:00+08:00' WHERE sn = $1`, [sn]);
    await query(`UPDATE iot_sleep_sessions SET evidence_json = jsonb_set(evidence_json, '{sessions,0,sleepStart}',
      '"2026-08-19T03:00:00.000Z"'::jsonb) WHERE sn = $1`, [sn]);
    assert.equal(await api.getOwnedSleepSummary(USER_B, sn, nightDate), null);
  });

  test('latest keeps realtime raw and attaches the last SleepReportNew', async () => {
    await bindBeforeFixtureMessages('14639369CE28', 'CIS IP');
    const sleepPayload = {
      method: 'thing.property.post',
      params: {
        deviceName: '14639369CE28',
        SleepReportNew: {
          moving: 1,
          person: 1,
          snoreStatus: 2,
          snoreKill: 0,
          db: 38,
          heartRate: 66,
          breathing: 16,
        },
      },
    };
    const realtimePayload = {
      method: 'thing.property.post',
      params: {
        deviceName: '14639369CE28',
        deviceStatus: { heart: 0, person: 0, breathing: 0 },
      },
    };
    await query(
      `INSERT INTO iot_messages (product_key, sn, topic, raw_json, received_at)
       VALUES
         ('cis_ip', '14639369CE28', '/sys/cis_ip/14639369CE28/thing/property/post', $1::jsonb, NOW() - INTERVAL '2 minutes'),
         ('cis_ip', '14639369CE28', '/sys/cis_ip/14639369CE28/thing/property/post', $2::jsonb, NOW())`,
      [JSON.stringify(sleepPayload), JSON.stringify(realtimePayload)],
    );
    await query(
      `INSERT INTO iot_messages_latest (sn, topic, product_key, raw_json, received_at)
       VALUES ('14639369CE28', '/sys/cis_ip/14639369CE28/thing/property/post', 'cis_ip', $1::jsonb, NOW())
       ON CONFLICT (sn, topic) DO UPDATE SET raw_json = EXCLUDED.raw_json, received_at = EXCLUDED.received_at`,
      [JSON.stringify(realtimePayload)],
    );

    const latest = await iot.getOwnedIotLatest(USER_A, '14639369CE28');
    assert.equal((latest?.raw as { params?: { deviceStatus?: { heart?: number } } })?.params?.deviceStatus?.heart, 0);
    assert.equal(
      (latest?.sleepRaw as { params?: { SleepReportNew?: { heartRate?: number; moving?: number } } })
        ?.params?.SleepReportNew?.heartRate,
      66,
    );
    assert.equal(
      (latest?.sleepRaw as { params?: { SleepReportNew?: { moving?: number } } })?.params?.SleepReportNew?.moving,
      1,
    );
    assert.ok(latest?.sleepReceivedAt);
  });

  test('latest prefers fresh iot_messages over stale iot_messages_latest', async () => {
    await iot.bindIotDevice({ userId: USER_A, sn: '14639369D06C', model: 'CIS-IP' });
    const stalePayload = {
      method: 'thing.property.post',
      params: { deviceStatus: { person: 0, pressureLeft: 100, pressureRight: 100 } },
    };
    const freshPayload = {
      method: 'thing.property.post',
      params: { deviceStatus: { person: 0, pressureLeft: 137, pressureRight: 805 } },
    };
    await query(
      `INSERT INTO iot_messages_latest (sn, topic, product_key, raw_json, received_at)
       VALUES ('14639369D06C', '/sys/cis_ip/14639369D06C/thing/property/post', 'cis_ip', $1::jsonb, NOW() - INTERVAL '1 day')
       ON CONFLICT (sn, topic) DO UPDATE SET raw_json = EXCLUDED.raw_json, received_at = EXCLUDED.received_at`,
      [JSON.stringify(stalePayload)],
    );
    await query(
      `INSERT INTO iot_messages (product_key, sn, topic, raw_json, received_at)
       VALUES ('cis_ip', '14639369D06C', '/sys/cis_ip/14639369D06C/thing/property/post', $1::jsonb, NOW())`,
      [JSON.stringify(freshPayload)],
    );

    const latest = await iot.getOwnedIotLatest(USER_A, '14639369D06C');
    assert.equal(
      (latest?.raw as { params?: { deviceStatus?: { pressureLeft?: number } } })?.params?.deviceStatus?.pressureLeft,
      137,
    );
    const listed = await iot.listBoundIotDevices(USER_A);
    assert.equal(listed.find((d) => d.sn === '14639369D06C')?.online, true);
  });

  test('a burst of sleep-only posts does not hide the latest realtime', async () => {
    await bindBeforeFixtureMessages('14639369CE30', 'CIS-IP');
    const realtimePayload = {
      method: 'thing.property.post',
      params: { deviceStatus: { person: 1, pressureLeft: 1600 } },
    };
    const sleepOnly = {
      method: 'thing.property.post',
      params: { deviceName: '14639369CE30', SleepReportNew: { moving: 0, person: 1, heartRate: 60 } },
    };
    await query(
      `INSERT INTO iot_messages (product_key, sn, topic, raw_json, received_at)
       VALUES ('cis_ip', '14639369CE30', '/sys/cis_ip/14639369CE30/thing/property/post', $1::jsonb, NOW() - INTERVAL '70 seconds')`,
      [JSON.stringify(realtimePayload)],
    );
    for (let i = 0; i < 50; i += 1) {
      await query(
        `INSERT INTO iot_messages (product_key, sn, topic, raw_json, received_at)
         VALUES ('cis_ip', '14639369CE30', '/sys/cis_ip/14639369CE30/thing/property/post', $1::jsonb, NOW() - ($2::int * INTERVAL '1 second'))`,
        [JSON.stringify(sleepOnly), i],
      );
    }

    const latest = await iot.getOwnedIotLatest(USER_A, '14639369CE30');
    assert.equal(
      (latest?.raw as { params?: { deviceStatus?: { pressureLeft?: number } } })?.params?.deviceStatus?.pressureLeft,
      1600,
    );
  });

  test('newer sleep-only property post does not replace realtime', async () => {
    await bindBeforeFixtureMessages('14639369CE29', 'CIS-IP');
    const realtimePayload = {
      method: 'thing.property.post',
      params: { deviceStatus: { person: 1, heart: 61, breathing: 14, pressureLeft: 1594 } },
    };
    const sleepOnly = {
      method: 'thing.property.post',
      params: { deviceName: '14639369CE29', SleepReportNew: { moving: 1, person: 1, heartRate: 61, breathing: 14 } },
    };
    await query(
      `INSERT INTO iot_messages (product_key, sn, topic, raw_json, received_at)
       VALUES
         ('cis_ip', '14639369CE29', '/sys/cis_ip/14639369CE29/thing/property/post', $1::jsonb, NOW() - INTERVAL '2 seconds'),
         ('cis_ip', '14639369CE29', '/sys/cis_ip/14639369CE29/thing/property/post', $2::jsonb, NOW())`,
      [JSON.stringify(realtimePayload), JSON.stringify(sleepOnly)],
    );

    const latest = await iot.getOwnedIotLatest(USER_A, '14639369CE29');
    assert.equal(
      (latest?.raw as { params?: { deviceStatus?: { pressureLeft?: number } } })?.params?.deviceStatus?.pressureLeft,
      1594,
    );
    assert.equal(
      (latest?.sleepRaw as { params?: { SleepReportNew?: { moving?: number } } })?.params?.SleepReportNew?.moving,
      1,
    );
  });

  test('mattress and lumbar realtime posts survive a newer sleep-only post', async () => {
    for (const [sn, model, realtimeParams, sleepParams] of [
      [
        '14639369AB01', 'CIS-IB',
        { deviceName: 'IB', airbagsPressure: [6, 206, 249, -52, 39, 48, 86, -100], motorHeight: [1350, 1550] },
        { deviceName: 'IB', ibNew: [1, 0, 0, 15, 61, 0, 2, 0, 0, 0, 0, 0] },
      ],
      [
        '14639369AB02', 'CIS-ISWB',
        { deviceName: 'ISWB', heatData: [1, 35, 1, 0, 28, 0] },
        { deviceName: 'ISWB', ISWBSleepReport: [1, 0, 16, 72, 0, 0, 0, 0, 0, 0] },
      ],
    ] as const) {
      const bound = await bindBeforeFixtureMessages(sn, model);
      await query(
        `INSERT INTO iot_messages (product_key, sn, topic, raw_json, received_at)
         VALUES
           ($1, $2, $3, $4::jsonb, NOW() - INTERVAL '2 seconds'),
           ($1, $2, $3, $5::jsonb, NOW())`,
        [
          bound.productKey,
          sn,
          `/sys/${bound.productKey}/${sn}/thing/property/post`,
          JSON.stringify({ method: 'thing.property.post', params: realtimeParams }),
          JSON.stringify({ method: 'thing.property.post', params: sleepParams }),
        ],
      );

      const latest = await iot.getOwnedIotLatest(USER_A, sn);
      const params = (latest?.raw as { params?: Record<string, unknown> })?.params ?? {};
      assert.ok(params.airbagsPressure || params.heatData, `${model} latest should be the realtime post`);
      assert.equal(params.ibNew, undefined);
      assert.equal(params.ISWBSleepReport, undefined);
      const listed = await iot.listBoundIotDevices(USER_A);
      assert.equal(listed.find((d) => d.sn === sn)?.online, true);
    }
  });

  test('latest ignores service invoke even if it is newer', async () => {
    await bindBeforeFixtureMessages('14639369CCDC', 'CIS-IP');
    const propertyPayload = {
      method: 'thing.property.post',
      params: { deviceStatus: { person: 0, heart: 0, breathing: 0, pressureLeft: 137 } },
    };
    const invokePayload = {
      method: 'thing.service.invoke',
      params: { duration: 20, sleepStall: 1, sleepLowTime: 3, sleepHeightTime: 3 },
    };
    await query(
      `INSERT INTO iot_messages (product_key, sn, topic, raw_json, received_at)
       VALUES
         ('cis_ip', '14639369CCDC', '/sys/cis_ip/14639369CCDC/thing/property/post', $1::jsonb, NOW() - INTERVAL '30 seconds'),
         ('cis_ip', '14639369CCDC', '/sys/cis_ip/14639369CCDC/thing/service/invoke', $2::jsonb, NOW())`,
      [JSON.stringify(propertyPayload), JSON.stringify(invokePayload)],
    );

    const latest = await iot.getOwnedIotLatest(USER_A, '14639369CCDC');
    assert.equal(latest?.topic, '/sys/cis_ip/14639369CCDC/thing/property/post');
    assert.equal(
      (latest?.raw as { params?: { deviceStatus?: { pressureLeft?: number } } })?.params?.deviceStatus?.pressureLeft,
      137,
    );

    const listed = await iot.listBoundIotDevices(USER_A);
    const pillow = listed.find((d) => d.sn === '14639369CCDC');
    assert.equal(pillow?.online, true);
  });

  test('latest returns null when only downlink invoke exists', async () => {
    await iot.bindIotDevice({ userId: USER_A, sn: '14639369DDEE', model: 'CIS-IP' });
    await query(
      `INSERT INTO iot_messages_latest (sn, topic, product_key, raw_json, received_at)
       VALUES ('14639369DDEE', '/sys/cis_ip/14639369DDEE/thing/service/invoke', 'cis_ip', $1::jsonb, NOW())
       ON CONFLICT (sn, topic) DO UPDATE SET raw_json = EXCLUDED.raw_json, received_at = EXCLUDED.received_at`,
      [JSON.stringify({ method: 'thing.service.invoke', params: { duration: 20 } })],
    );
    const latest = await iot.getOwnedIotLatest(USER_A, '14639369DDEE');
    assert.equal(latest, null);
    const listed = await iot.listBoundIotDevices(USER_A);
    assert.equal(listed.find((d) => d.sn === '14639369DDEE')?.online, false);
  });

  test('latest attaches characteristic separately from realtime', async () => {
    await bindBeforeFixtureMessages('94A990CA5268', 'CIS ISWB');
    const configPayload = {
      method: 'thing.property.post',
      params: {
        productKey: 'cis_iswb',
        deviceName: '94A990CA5268',
        firmwareVer: 'ALISWB21-260827A',
        characteristic: {
          bleName: 'AL-ISWB21200-94A990CA5268',
          reportIerVal: 60,
          heatNum: 2,
          minPressure: 800,
          maxPressure: 12000,
        },
      },
    };
    const realtimePayload = {
      method: 'thing.property.post',
      params: {
        deviceName: '94A990CA5268',
        heartData: [0, 0, 0, 0, 0, 0],
        pressureLeft: 686,
      },
    };
    await query(
      `INSERT INTO iot_messages (product_key, sn, topic, raw_json, received_at)
       VALUES
         ('cis_iswb', '94A990CA5268', '/sys/cis_iswb/94A990CA5268/thing/property/post', $1::jsonb, NOW() - INTERVAL '1 hour'),
         ('cis_iswb', '94A990CA5268', '/sys/cis_iswb/94A990CA5268/thing/property/post', $2::jsonb, NOW())`,
      [JSON.stringify(configPayload), JSON.stringify(realtimePayload)],
    );
    await query(
      `INSERT INTO iot_messages_latest (sn, topic, product_key, raw_json, received_at)
       VALUES ('94A990CA5268', '/sys/cis_iswb/94A990CA5268/thing/property/post', 'cis_iswb', $1::jsonb, NOW())
       ON CONFLICT (sn, topic) DO UPDATE SET raw_json = EXCLUDED.raw_json, received_at = EXCLUDED.received_at`,
      [JSON.stringify(realtimePayload)],
    );

    const latest = await iot.getOwnedIotLatest(USER_A, '94A990CA5268');
    assert.equal((latest?.raw as { params?: { pressureLeft?: number } })?.params?.pressureLeft, 686);
    assert.equal(
      (latest?.configRaw as { params?: { firmwareVer?: string } })?.params?.firmwareVer,
      'ALISWB21-260827A',
    );
    assert.equal(
      (latest?.configRaw as { params?: { characteristic?: { heatNum?: number } } })?.params?.characteristic?.heatNum,
      2,
    );
  });

  test('admin release frees a pillow bound to another account', async () => {
    const sn = '14639369AABB';
    await iot.bindIotDevice({ userId: USER_A, sn, model: 'CIS-IP' });
    await query(
      `INSERT INTO iot_messages (product_key, sn, topic, raw_json)
       VALUES ('cis_ip', $1, '/sys/cis_ip/' || $1 || '/thing/property/post', '{"keep":true}'::jsonb)`,
      [sn],
    );
    await assert.rejects(
      () => iot.bindIotDevice({ userId: USER_B, sn, model: 'CIS-IP' }),
      (err: unknown) => err instanceof iot.IotBindError && err.code === 'already_bound',
    );

    const released = await iot.releaseIotBinding(sn.toLowerCase());
    assert.equal(released.sn, sn);
    assert.equal(released.removed, 1);
    assert.deepEqual(released.productKeys, ['cis_ip']);

    const kept = await query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM iot_messages WHERE sn = $1`,
      [sn],
    );
    assert.equal(kept.rows[0]?.n, '1');
    const rebound = await iot.bindIotDevice({ userId: USER_B, sn, model: 'CIS-IP' });
    assert.equal(rebound.sn, sn);
    await assert.rejects(
      () => iot.releaseIotBinding('ABC'),
      (err: unknown) => err instanceof iot.IotBindError && err.code === 'invalid_sn',
    );
  });

  test('unbind removes ownership', async () => {
    await iot.unbindIotDevice(USER_A, 'SNDEMO0001');
    await assert.rejects(
      () => iot.getOwnedIotLatest(USER_A, 'SNDEMO0001'),
      (err: unknown) => err instanceof iot.IotBindError && err.code === 'not_found',
    );
  });

  test('only the bound account can invoke, and payload is published', async () => {
    const { setIotDownlinkPublisher } = await import('../src/services/iotDownlink.js');
    await iot.bindIotDevice({ userId: USER_A, sn: '744DBD7785D4', model: 'CIS IB' });
    const published: Array<{ productKey: string; sn: string; payload: unknown }> = [];
    setIotDownlinkPublisher(async (input) => {
      published.push(input);
      return { topic: `/sys/${input.productKey}/${input.sn}/thing/service/invoke` };
    });
    try {
      const result = await iot.invokeOwnedIotCommand({
        userId: USER_A,
        sn: '744dbd7785d4',
        productKey: 'cis_ib',
        service: 'socketStatus',
        params: { status: 1 },
      });
      assert.equal(result.topic, '/sys/cis_ib/744DBD7785D4/thing/service/invoke');
      assert.equal(published.length, 1);
      assert.deepEqual(published[0]?.payload, {
        method: 'thing.service.invoke',
        params: { socketStatus: { status: 1 } },
      });

      await assert.rejects(
        () => iot.invokeOwnedIotCommand({
          userId: USER_B,
          sn: '744DBD7785D4',
          service: 'socketStatus',
          params: { status: 0 },
        }),
        (err: unknown) => err instanceof iot.IotBindError && err.code === 'not_found',
      );

      await assert.rejects(
        () => iot.invokeOwnedIotCommand({
          userId: USER_A,
          sn: '744DBD7785D4',
          service: 'setAppInit',
          params: {},
        }),
        (err: unknown) => err instanceof iot.IotBindError && err.code === 'invalid_command',
      );
    } finally {
      setIotDownlinkPublisher(null);
    }
  });

  test('unbind drops CIS binding even if client sends the default productKey', async () => {
    const sn = 'CISUNBIND0001';
    await iot.bindIotDevice({ userId: USER_A, sn, model: 'CIS-IP' });
    const before = await iot.listBoundIotDevices(USER_A);
    assert.equal(before.some((d) => d.sn === sn && d.productKey === 'cis_ip'), true);

    await iot.unbindIotDevice(USER_A, sn, 'xiaomian_mvp');

    const after = await iot.listBoundIotDevices(USER_A);
    assert.equal(after.some((d) => d.sn === sn), false);
    const rebound = await iot.bindIotDevice({ userId: USER_B, sn, model: 'CIS-IP' });
    assert.equal(rebound.productKey, 'cis_ip');
  });

  test('CIS-IP bind prefers cis_ip even if client sends xiaomian_mvp', async () => {
    const bound = await iot.bindIotDevice({
      userId: USER_A,
      sn: '14639369CE28',
      model: 'CIS-IP',
      productKey: 'xiaomian_mvp',
    });
    assert.equal(bound.productKey, 'cis_ip');
    const listed = await iot.listBoundIotDevices(USER_A);
    const pillow = listed.filter((d) => d.sn === '14639369CE28');
    assert.equal(pillow.length, 1);
    assert.equal(pillow[0]?.productKey, 'cis_ip');
  });
});
