import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { addCivilDays, sleepNightDate } from '../src/utils/civilDate.js';

const dir = mkdtempSync(join(tmpdir(), 'sleep-night-seed-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dir;
process.env.JWT_SECRET = 'local-night-seed-test-only';
const nightDate = sleepNightDate();
let db: typeof import('../src/db/client.js');
let service: typeof import('../src/services/nightSeed.js');
let sync: typeof import('../src/services/dataBlob.js');
let routes: typeof import('../src/routes/nightSeed.js').nightSeedRoutes;
let signToken: typeof import('../src/lib/jwt.js').signToken;

before(async () => {
  db = await import('../src/db/client.js');
  service = await import('../src/services/nightSeed.js');
  sync = await import('../src/services/dataBlob.js');
  ({ nightSeedRoutes: routes } = await import('../src/routes/nightSeed.js'));
  ({ signToken } = await import('../src/lib/jwt.js'));
  for (const sql of [
    "CREATE TABLE users (id UUID PRIMARY KEY, status TEXT DEFAULT 'active', deleted_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW() - INTERVAL '90 days')",
    'CREATE TABLE guest_sessions (id UUID PRIMARY KEY, merged_to_user_id UUID, created_at TIMESTAMPTZ DEFAULT NOW())',
    'CREATE TABLE data_blobs (owner_type TEXT, owner_id UUID, domain TEXT, data JSONB, version INT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(owner_type,owner_id,domain))',
    'CREATE TABLE sync_changelog(owner_type TEXT, owner_id UUID, domain TEXT, version INT)',
  ]) await db.query(sql);
});
after(async () => {
  await db.closeDb();
  rmSync(dir, { recursive: true, force: true });
});

async function account() {
  const ownerId = randomUUID();
  await db.query('INSERT INTO users(id) VALUES ($1)', [ownerId]);
  return { ownerId, ownerType: 'user' as const };
}
const claim = { kind: 'claim', eventId: 'E04', nightDate } as const;

test('one wake-date owns one seed even with two different devices racing; one plant wins', async () => {
  const owner = await account();
  const [a, b] = await Promise.all([
    service.nightSeedTransaction(owner, claim),
    service.nightSeedTransaction(owner, { ...claim, eventId: 'E01' }),
  ]);
  assert.deepEqual(a.receipt, b.receipt);
  assert.equal([a, b].filter((r) => r.alreadyClaimed === false).length, 1);
  assert.equal([a, b].filter((r) => r.alreadyClaimed).length, 1);
  assert.equal(a.receipt?.status, 'stored');
  const atlas = (await sync.getBlob(owner, 'sleep_atlas'))!.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(atlas), [a.receipt?.seedId]);
  assert.deepEqual((await service.nightSeedTransaction(await account())).receipts, []);
  const plant = { kind: 'plant' as const, eventId: a.receipt!.eventId, nightDate, plotIndex: 3, requestId: 'device-a' };
  const [p1, p2] = await Promise.all([
    service.nightSeedTransaction(owner, plant),
    service.nightSeedTransaction(owner, { ...plant, requestId: 'device-b' }),
  ]);
  assert.deepEqual(p1.receipt, p2.receipt);
  assert.equal(p1.receipt?.status, 'planted');
  assert.deepEqual((await service.nightSeedTransaction(owner, claim)).receipt, p1.receipt);
  assert.equal((await service.nightSeedTransaction(owner)).receipts?.length, 1);
  assert.equal((sync.SYNC_DOMAINS as readonly string[]).includes('night_seed_ledger_v2'), false);
});

test('invalid nights and merged guest sessions cannot claim; older pending requests use their original date', async () => {
  const owner = await account();
  for (const day of [addCivilDays(nightDate, 1), addCivilDays(nightDate, -100), '2026-02-31']) {
    assert.equal((await service.nightSeedTransaction(owner, { ...claim, nightDate: day })).error, 'invalid_night');
  }
  const old = addCivilDays(nightDate, -31);
  assert.equal((await service.nightSeedTransaction(owner, { ...claim, nightDate: old })).receipt?.nightDate, old);
  const guestId = randomUUID();
  await db.query('INSERT INTO guest_sessions(id, merged_to_user_id) VALUES ($1,$2)', [guestId, owner.ownerId]);
  assert.equal((await service.nightSeedTransaction({ ownerType: 'guest', ownerId: guestId }, claim)).error, 'inactive_session');
});

test('the previous client already granted the seed before midnight; the upgrade does not duplicate it', async () => {
  const owner = await account();
  const old = { nightDate: addCivilDays(nightDate, -1), eventId: 'E01', seedId: 'seal_bottle', residueNote: 'private' };
  await sync.upsertBlob(owner, 'garden_seeds', 0, { inventory: { seal_bottle: 1 }, nightActs: { legacy: old } });
  const result = await service.nightSeedTransaction(owner, claim);
  assert.deepEqual(result.receipt, { nightDate, eventId: 'E01', seedId: 'seal_bottle', legacy: true, status: 'stored' });
  assert.deepEqual((await service.nightSeedTransaction(owner)).receipts, []);
});

test('the endpoint pins owner, rejects raw notes and invalid plots; failed ledger write rolls back the atlas', async () => {
  const owner = await account();
  const token = await signToken({ type: 'user', sub: owner.ownerId });
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };
  const app = new Hono().route('/night-seeds', routes);
  const post = (path: string, data: object) => app.request('/night-seeds' + path, { headers, method: 'POST', body: JSON.stringify(data) });
  assert.equal((await app.request('/night-seeds')).status, 401);
  assert.equal((await post('/claim', { nightDate, eventId: 'E01', note: 'private' })).status, 400);
  assert.equal((await post('/plant', { nightDate, eventId: 'E04', requestId: 'request-1', plotIndex: 7 })).status, 400);
  assert.equal((await post('/claim', { nightDate, eventId: 'E04' })).status, 200);
  const list = await app.request('/night-seeds', { headers });
  assert.deepEqual(await list.json(), { receipts: [{ nightDate, eventId: 'E04', seedId: 'last_lamp_seed', status: 'stored' }] });
  const failed = await account();
  await db.query("ALTER TABLE data_blobs ADD CONSTRAINT reject_seed_for_test CHECK(domain <> 'night_seed_ledger_v2') NOT VALID");
  try {
    await assert.rejects(service.nightSeedTransaction(failed, claim));
    assert.equal(await sync.getBlob(failed, 'sleep_atlas'), null);
  } finally {
    await db.query('ALTER TABLE data_blobs DROP CONSTRAINT reject_seed_for_test');
  }
});
