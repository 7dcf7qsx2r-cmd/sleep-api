import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { IOT_MIGRATION_STATEMENTS } from '../src/db/iotSchema.js';
import { RADAR_MIGRATION_STATEMENTS } from '../src/db/radarSchema.js';
import { CBTI_MIGRATION_STATEMENTS } from '../src/db/cbtiSchema.js';

const directory = mkdtempSync(join(tmpdir(), 'sleep-api-iot-raw-retention-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = directory;

let query: typeof import('../src/db/client.js').query;
let closeDb: typeof import('../src/db/client.js').closeDb;
let retention: typeof import('../src/services/iotRawRetention.js');

const day = 86_400_000;
const now = Date.parse('2026-12-10T10:00:00Z');
const cutoff = now - 4 * day;
const old = cutoff - 1_000;
const telemetry = { params: { deviceStatus: { person: 1, heart: 72, breathing: 14 } } };

before(async () => {
  ({ query, closeDb } = await import('../src/db/client.js'));
  retention = await import('../src/services/iotRawRetention.js');
  for (const sql of IOT_MIGRATION_STATEMENTS) await query(sql);
  for (const sql of RADAR_MIGRATION_STATEMENTS) await query(sql);
  const series = CBTI_MIGRATION_STATEMENTS.find(sql => sql.startsWith('CREATE TABLE IF NOT EXISTS radar_realtime_series'));
  assert.ok(series);
  await query(series);
  await query(`INSERT INTO iot_products (product_key, name) VALUES
    ('cis_ip', '枕头'), ('cis_ib', '床垫'), ('br_mattress', '厂家云')`);
});

after(async () => {
  await closeDb();
  rmSync(directory, { recursive: true, force: true });
});

async function device(sn: string, product = 'cis_ip') {
  await query("INSERT INTO iot_devices (sn, product_key, device_secret) VALUES ($1, $2, 'test')", [sn, product]);
}

async function packet(sn: string, raw: unknown, receivedAt = old, suffix = 'thing/property/post', product = 'cis_ip') {
  const topic = `/sys/${product}/${sn}/${suffix}`;
  const { rows } = await query<{ id: string | number }>(
    `INSERT INTO iot_messages (sn, product_key, topic, raw_json, received_at)
     VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING id`,
    [sn, product, topic, JSON.stringify(raw), new Date(receivedAt)],
  );
  return String(rows[0]!.id);
}

async function consumed(sn: string, id: string) {
  await query(
    'INSERT INTO iot_sleep_epoch_cursor (sn, last_message_id) VALUES ($1, $2)',
    [sn, id],
  );
}

async function feature(sn: string, timestamp = old, product = 'cis_ip') {
  const epoch = new Date(Math.floor(timestamp / 30_000) * 30_000);
  await query(`INSERT INTO iot_sleep_epochs (sn, epoch_start, product_key, night_date, sample_count, in_bed_ratio)
    VALUES ($1, $2, $3, $4, 20, 1)`, [sn, epoch, product, '2026-12-06']);
}

async function remaining(sn: string) {
  const { rows } = await query<{ id: string | number }>(
    'SELECT id FROM iot_messages WHERE sn = $1 ORDER BY id', [sn],
  );
  return rows.map(row => String(row.id));
}

test('retention configuration is disabled by default and enforces the minimum safe cutoff', () => {
  for (const invalid of ['', ' ', '2', '-9', '366', '4.1', 'unlimited']) {
    assert.equal(retention.iotRawRetentionDays(invalid), null);
  }
  assert.equal(retention.iotRawRetentionDays('4'), 4);
  assert.equal(retention.iotRawRetentionDays('3'), 3);
  assert.equal(retention.iotRawRetentionDays(' 365 '), 365);
});

test('CIS deletes only recognized old telemetry processed by the epoch cursor and keeps the latest snapshot', async () => {
  const sn = 'RETAINCIS01';
  const other = 'RETAINCIS02';
  await device(sn);
  await device(other);
  const prunable = await packet(sn, telemetry);
  const exactlyAtBoundary = await packet(sn, telemetry, cutoff);
  const recent = await packet(sn, telemetry, cutoff + 1);
  const name = await packet(sn, { params: { deviceName: sn } });
  const unknown = await packet(sn, { params: { futureVendorData: { code: 9 } } });
  const hybridUnknown = await packet(sn, { params: { ...telemetry.params, futureVendorData: { code: 9 } } });
  const nestedUnknown = await packet(sn, { params: {
    deviceStatus: { ...telemetry.params.deviceStatus, futureVendorData: { code: 9 } },
  } });
  const missingFeature = await packet(sn, telemetry, old - 120_000);
  const command = await packet(sn, { params: { socketStatus: { status: 1 } } }, old, 'thing/service/invoke');
  const report = await packet(sn, { params: { ...telemetry.params, SleepReportNew: { person: 1 } } });
  const alarm = await packet(sn, { params: { ...telemetry.params, alarmType: 7 } });
  const newConfig = await packet(sn, { params: { ...telemetry.params, characteristic: { reportIerVal: 60 } } });
  const event = await packet(sn, telemetry, old, 'thing/event/vendor_fault/post');
  const wrongProduct = await packet(sn, telemetry, old, 'thing/property/post', 'cis_ib');
  const latestTopic = `/sys/cis_ip/${sn}/thing/property/post`;
  await query(`INSERT INTO iot_messages_latest (sn, product_key, topic, raw_json, received_at)
    VALUES ($1, 'cis_ip', $2, $3::jsonb, $4)`, [sn, latestTopic, JSON.stringify(telemetry), new Date(old)]);
  await consumed(sn, wrongProduct);
  await feature(sn);
  const unprocessed = await packet(sn, telemetry);
  const withoutCursor = await packet(other, telemetry);

  assert.equal(await retention.purgeIotRawTelemetryBatch(sn, 4, now, 0), 0);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn, 4, now), 1);
  const after = await remaining(sn);
  assert.equal(after.includes(prunable), false);
  assert.deepEqual(after, [exactlyAtBoundary, recent, name, unknown, hybridUnknown, nestedUnknown, missingFeature,
    command, report, alarm, newConfig, event, wrongProduct, unprocessed]);
  assert.equal(await retention.purgeIotRawTelemetryBatch(other, 4, now), 0);
  assert.deepEqual(await remaining(other), [withoutCursor]);
  assert.equal((await query('SELECT 1 FROM iot_messages_latest WHERE sn = $1 AND topic = $2', [sn, latestTopic])).rows.length, 1);
});

test('72-hour policy waits for the nightly report and retains telemetry counts and a structured command', async () => {
  const sn = 'RETAIN72H01';
  const time = now - 3 * day - 3_660_000;
  await device(sn);
  const oldId = await packet(sn, telemetry, time);
  const commandId = await packet(sn, {params: {socketStatus: {status: 1}}}, time + 1000, 'thing/service/invoke');
  const freshId = await packet(sn, telemetry, now - 3 * day + 1000);
  await consumed(sn, freshId);
  await feature(sn, time);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn, 3, now), 1);
  assert.deepEqual(await remaining(sn), [oldId, freshId]);
  const firstMs = Math.floor(time / 30_000) * 30_000;
  await query("INSERT INTO iot_sleep_sessions (sn, night_date, evidence_json) VALUES ($1, '2026-12-06', $2::jsonb)",
    [sn, JSON.stringify({featureWindow:{firstMs, endMs:firstMs + 30_000, count:1}})]);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn, 3, now), 1);
  assert.deepEqual(await remaining(sn), [freshId]);
  const { rows: [row] } = await query('SELECT packet_count,upstream_count,sparse_minutes FROM iot_telemetry_hour_archive WHERE sn=$1',[sn]);
  assert.deepEqual(row, {packet_count: 2, upstream_count: 1, sparse_minutes: 1});
  const events = await query('SELECT packet_id::text,kind,details FROM iot_telemetry_events WHERE sn=$1 ORDER BY packet_id',[sn]);
  assert.deepEqual(events.rows, [
    {packet_id:oldId, kind:'occupancy_snapshot', details:{state:'occupied'}},
    {packet_id:commandId, kind:'command', details:{operation:'socketStatus',status:1}},
  ]);
  const lateId = await packet(sn, telemetry, time + 2000);
  await query('UPDATE iot_sleep_epoch_cursor SET last_message_id=$2 WHERE sn=$1', [sn,lateId]);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn, 3, now), 0);
  assert.deepEqual(await remaining(sn), [freshId, lateId]);
});

test('retention removes at most the requested batch, oldest first, across repeated runs', async () => {
  const sn = 'RETAINBATCH01';
  await device(sn);
  const middle = await packet(sn, telemetry, old - 500);
  await packet(sn, telemetry, old - 1_000);
  await packet(sn, telemetry, old - 1_000);
  const newest = await packet(sn, telemetry, old);
  await consumed(sn, newest);
  await feature(sn);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn, 4, now, 2), 2);
  assert.deepEqual(await remaining(sn), [middle, newest]);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn, 4, now, 1), 1);
  assert.deepEqual(await remaining(sn), [newest]);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn, 4, now, 1), 1);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn, 4, now, 1), 0);
});

test('vendor mirror retention preserves reports, unusual states, alarms and unclassified payloads', async () => {
  const sn = 'RETAINVND01';
  const product = 'br_mattress';
  await device(sn, product);
  const sideOne = 'up/telemetry/side_1';
  const vendorPacket = (raw: unknown, topic = sideOne) => packet(sn, raw, old, topic, product);
  await vendorPacket({ isbed: 1, heartRate: 70, respiratoryRate: 15, alarmType: 0 });
  await vendorPacket({ isbed: 0, alarmType: 0 }, 'up/telemetry/side_2');
  const noField = await vendorPacket({ futureVendorData: 1 });
  const hybridUnknown = await vendorPacket({ isbed: 0, alarmType: 0, futureVendorData: 1 });
  const acquiring = await vendorPacket({ isbed: 11, alarmType: 0 });
  const fault = await vendorPacket({ isbed: 21, alarmType: 0 });
  const abnormal = await vendorPacket({ isbed: 1, alarmType: 3 });
  const legacyAlarm = await vendorPacket({ isbed: 0, alarmtype: 3 });
  const event = await vendorPacket({ isbed: 1, fall: true });
  const report = await vendorPacket({ isbed: 1, sdate: '2026-12-05 23:00:00' }, 'thing/event/sleep_report/post');
  const command = await vendorPacket({ isbed: 0 }, 'thing/service/configure');
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn, 4, now), 2);
  assert.deepEqual(await remaining(sn), [noField, hybridUnknown, acquiring, fault, abnormal, legacyAlarm, event, report, command]);
});

test('72-hour vendor cleanup requires the feature for the same device and side', async () => {
  const sn = 'RETAINVND72';
  const mac = 'ABCDEF123456';
  const time = now - 3 * day - 3_660_000;
  const source = new Date(time);
  const at = new Date(Math.floor(time/30_000)*30_000);
  await device(sn, 'br_mattress');
  await query("INSERT INTO radar_vendor_identity(mac,iot_sn) VALUES($1,$2)", [mac,sn]);
  const right = await packet(sn, {mac,isbed:0,timeStamp:source.toISOString()}, time, 'up/telemetry/side_2','br_mattress');
  await query("INSERT INTO radar_realtime_series(mac,radar_number,bucket_at,samples) VALUES($1,1,$2,1)", [mac,at]);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn,3,now), 0);
  await query("INSERT INTO radar_realtime_series(mac,radar_number,bucket_at,samples) VALUES($1,2,$2,1)", [mac,at]);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn,3,now), 1);
  assert.deepEqual(await remaining(sn), []);
  const {rows:[event]}=await query('SELECT side,details FROM iot_telemetry_events WHERE packet_id=$1',[right]);
  assert.deepEqual(event, {side:2,details:{state:'idle'}});
});

test('archive failure leaves both raw packets and the unsealed hour intact', async () => {
  const sn = 'FAILARCHIVE1';
  const time = now - 3 * day - 3_660_000;
  await device(sn);
  const id = await packet(sn, {params:{socketStatus:{status:1}}}, time,'thing/service/invoke');
  await query("ALTER TABLE iot_telemetry_events ADD CONSTRAINT reject_archive_test CHECK (sn <> 'FAILARCHIVE1')");
  await assert.rejects(retention.purgeIotRawTelemetryBatch(sn,3,now), /reject_archive_test/);
  assert.deepEqual(await remaining(sn), [id]);
  assert.equal((await query('SELECT 1 FROM iot_telemetry_hour_archive WHERE sn=$1',[sn])).rows.length,0);
});

test('a protected vendor packet does not starve later eligible batches', async () => {
  const sn = 'VENDORPACING1';
  const mac = 'ABCDEF123457';
  const time = now - 3 * day - 3_660_000;
  const timeStamp = new Date(time).toISOString();
  const bucket = new Date(Math.floor(time/30_000)*30_000);
  await device(sn, 'br_mattress');
  await query("INSERT INTO radar_vendor_identity(mac,iot_sn) VALUES($1,$2)", [mac,sn]);
  const protectedId = await packet(sn,{mac,isbed:0,timeStamp}, time, 'up/telemetry/side_1','br_mattress');
  await packet(sn,{mac,isbed:1,timeStamp}, time + 1000, 'up/telemetry/side_2','br_mattress');
  await query("INSERT INTO radar_realtime_series(mac,radar_number,bucket_at,samples) VALUES($1,2,$2,1)", [mac,bucket]);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn,3,now,1),0);
  assert.equal(await retention.purgeIotRawTelemetryBatch(sn,3,now,1),1);
  assert.deepEqual(await remaining(sn),[protectedId]);
});
