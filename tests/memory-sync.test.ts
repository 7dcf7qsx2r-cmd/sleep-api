import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'memory-sync-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dir;
const db = await import('../src/db/client.js');
const { MIGRATION_STATEMENTS } = await import('../src/db/migrate.js');
const { syncRoutes } = await import('../src/routes/sync.js');
const { signToken } = await import('../src/lib/jwt.js');
const { copyBlobsFromGuestToUser, getBlob, upsertBlob } = await import('../src/services/dataBlob.js');
const user = { ownerType: 'user', ownerId: '00000000-0000-4000-8000-0000000000aa' } as const;
const other = { ownerType: 'user', ownerId: '00000000-0000-4000-8000-0000000000bb' } as const;
const guest = { ownerType: 'guest', ownerId: '00000000-0000-4000-8000-0000000000cc' } as const;
const at = '2026-10-20T00:00:00.000Z';
const next = '2026-10-21T00:00:00.000Z';
const oldMemory = { id: 'one', kind: 'fact', source: 'user', salience: 0.8, text: '雨声', createdAt: at };
const secondMemory = { ...oldMemory, id: 'two', text: '烘焙' };

before(async () => {
  for (const table of ['users', 'guest_sessions', 'data_blobs', 'sync_changelog', 'energy_accounts']) {
    await db.query(MIGRATION_STATEMENTS.find((sql) => sql.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (`))!);
  }
  await db.query("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
  await db.query("INSERT INTO users (id, username, password_hash) VALUES ($1, 'a', 'local'), ($2, 'b', 'local')", [user.ownerId, other.ownerId]);
  await db.query('INSERT INTO guest_sessions (id) VALUES ($1)', [guest.ownerId]);
});
after(async () => { await db.closeDb(); rmSync(dir, { recursive: true, force: true }); });

async function put(domain: string, version: number, data: unknown, owner = user) {
  return syncRoutes.request(`/${domain}`, {
    method: 'PUT',
    body: JSON.stringify({ version, data }),
    headers: {
      authorization: `Bearer ${await signToken({ type: owner.ownerType, sub: owner.ownerId })}`,
      'content-type': 'application/json',
    },
  });
}

async function bootstrap(modern: boolean, owner = user) {
  const res = await syncRoutes.request(`/bootstrap${modern ? '?memoryVersion=2' : ''}`, {
    headers: { authorization: `Bearer ${await signToken({ type: owner.ownerType, sub: owner.ownerId })}` },
  });
  assert.equal(res.status, 200);
  return await res.json() as { domains: { domain: string; data: unknown }[] };
}

test('API requires account consent and validates private sync rows', async () => {
  assert.equal((await put('user_memory', 0, [oldMemory])).status, 403);
  assert.equal((await put('privacy_consent', 0, { cloudHealthSync: true, cloudHealthSyncUpdatedAt: at })).status, 200);
  assert.equal((await put('user_memory', 0, [null])).status, 400);
  assert.equal((await put('chat_messages', 0, [null])).status, 400);
  assert.equal((await put('user_memory', 0, [oldMemory])).status, 200);
  assert.equal((await bootstrap(true, other)).domains.length, 0);
});

test('API merges records, converges stale snapshots and retains old-client reads', async () => {
  assert.equal((await put('user_memory', 0, [secondMemory])).status, 409);
  const updatedState = { entries: [{ ...oldMemory, aiEligible: false, updatedAt: next }, secondMemory], deletedIds: [] };
  assert.equal((await put('user_memory', 1, updatedState)).status, 200);
  assert.deepEqual((await bootstrap(false)).domains.find((blob) => blob.domain === 'user_memory')?.data, [secondMemory]);
  assert.equal((await put('user_memory', 2, { entries: [], deletedIds: ['memory.id.one'] })).status, 200);
  assert.equal((await put('user_memory', 3, [oldMemory, secondMemory])).status, 200);
  assert.deepEqual((await bootstrap(true)).domains.find((blob) => blob.domain === 'user_memory')?.data,
    { entries: [secondMemory], deletedIds: ['memory.id.one'] });
});

test('revocation gates old client reads and writes despite a stale opt-in upload', async () => {
  assert.equal((await put('privacy_consent', 1, { cloudHealthSync: false, cloudHealthSyncUpdatedAt: next })).status, 200);
  assert.equal((await put('privacy_consent', 2, { cloudHealthSync: true, updatedAt: '2026-10-30T00:00:00.000Z' })).status, 200);
  assert.equal((await put('user_memory', 4, [oldMemory])).status, 403);
  assert.equal((await put('chat_messages', 0, [])).status, 403);
  assert.ok(!(await bootstrap(true)).domains.some((blob) => blob.domain === 'user_memory'));
  assert.ok(await getBlob(user, 'user_memory'));
});

test('guest merge preserves formal domains, removes originals, and is scoped and idempotent', async () => {
  await upsertBlob(user, 'profile', 0, { nickname: '正式' });
  await upsertBlob(guest, 'profile', 0, { nickname: '游客' });
  await upsertBlob(guest, 'profile', 1, { nickname: '游客更新' });
  await upsertBlob(guest, 'user_memory', 0, [oldMemory]);
  assert.equal(await copyBlobsFromGuestToUser(guest.ownerId, user.ownerId), true);
  assert.equal(await copyBlobsFromGuestToUser(guest.ownerId, user.ownerId), true);
  assert.equal(await copyBlobsFromGuestToUser(guest.ownerId, other.ownerId), false);
  assert.deepEqual((await getBlob(user, 'profile'))?.data, { nickname: '正式' });
  assert.equal(await getBlob(guest, 'profile'), null);
  assert.equal(await getBlob(guest, 'user_memory'), null);
  assert.ok(!JSON.stringify((await getBlob(user, 'user_memory'))?.data).includes('雨声'));
  const res = await syncRoutes.request('/bootstrap', {
    headers: { authorization: `Bearer ${await signToken({ type: 'guest', sub: guest.ownerId })}` },
  });
  assert.equal(res.status, 401);
});

test('an older facts client cannot re-enable a disabled row or restore a deleted fact', async () => {
  const fact = {
    id: 'fact-one', ownerId: user.ownerId, stableKey: 'preference.test', key: 'preference.memory.item',
    domain: 'preference', displayText: '蓝色杯子', value: '蓝色杯子', valueType: 'string',
    observedAt: at, recordedAt: at, version: 1, aiEligible: true,
    salience: 0.8, confidence: 'medium', source: { type: 'user_edit' },
  };
  await upsertBlob(user, 'user_facts', 0, { facts: [{ ...fact, aiEligible: false, version: 2, recordedAt: next }], deletedIds: [], version: 2 });
  await upsertBlob(user, 'user_facts', 1, { facts: [{ ...fact, recordedAt: '2026-10-30T00:00:00.000Z' }], deletedIds: [], version: 1 });
  const disabled = (await getBlob(user, 'user_facts'))?.data as { facts: typeof fact[] };
  assert.equal(disabled.facts[0].aiEligible, false);
  await upsertBlob(user, 'user_facts', 2, { facts: [], deletedIds: [fact.stableKey], version: 2 });
  await upsertBlob(user, 'user_facts', 3, { facts: [fact], deletedIds: [], version: 1 });
  assert.deepEqual((await getBlob(user, 'user_facts'))?.data, { facts: [], deletedIds: [fact.stableKey], version: 2 });
});
