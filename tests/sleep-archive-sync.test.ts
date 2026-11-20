import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'sleep-archive-sync-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dir;
const db = await import('../src/db/client.js');
const { upsertBlob } = await import('../src/services/dataBlob.js');
const { applyMorningCheckIn, loadSleepNights } = await import('../src/services/sleepNights.js');
const { nightDateToday } = await import('../src/types/sleepNight.js');
const owner = { ownerType: 'user', ownerId: '00000000-0000-4000-8000-0000000000ac' } as const;

before(async () => {
  await db.query(`CREATE TABLE data_blobs (
    owner_type TEXT NOT NULL, owner_id UUID NOT NULL, domain TEXT NOT NULL, data JSONB NOT NULL, version INT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (owner_type, owner_id, domain))`);
  await db.query(`CREATE TABLE sync_changelog (owner_type TEXT NOT NULL, owner_id UUID NOT NULL, domain TEXT NOT NULL, version INT NOT NULL)`);
});

after(async () => { await db.closeDb(); rmSync(dir, { recursive: true, force: true }); });

test('only one first writer wins, and a stale version cannot recreate a missing domain', async () => {
  const missing = await upsertBlob(owner, 'sleep_nights', 4, []);
  assert.deepEqual(missing, { ok: false, conflict: null });
  const results = await Promise.all([upsertBlob(owner, 'sleep_nights', 0, []), upsertBlob(owner, 'sleep_nights', 0, [])]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal((await db.query(`SELECT 1 FROM sync_changelog WHERE domain = 'sleep_nights'`)).rows.length, 1);
});

test('morning check-in preserves the same night device fields and archive timestamp', async () => {
  const { version } = await loadSleepNights(owner);
  const original = { id: 'device-night', nightDate: nightDateToday(), durationMinutes: 413, deepMinutes: 72,
    score: 81, lightMinutes: 300, remMinutes: 41, awakeMinutes: 32, primarySource: 'device_sleep',
    synthesizedAt: '2026-10-02T00:00:00Z', version: 1 };
  assert.equal((await upsertBlob(owner, 'sleep_nights', version, [original])).ok, true);
  const checkIn = applyMorningCheckIn(owner, { subjectiveMood: 2 });
  const newer = { ...original, durationMinutes: 427, lightMinutes: 314, synthesizedAt: '2026-10-02T01:00:00Z', version: 2 };
  const synced = await upsertBlob(owner, 'sleep_nights', version + 1, [newer]);
  const { night } = await checkIn;
  assert.equal(synced.ok, true);
  assert.equal(night.durationMinutes, newer.durationMinutes);
  assert.equal(night.synthesizedAt, newer.synthesizedAt);
  assert.equal(night.subjectiveMood, 2);
  assert.equal(night.version, 3);
});
