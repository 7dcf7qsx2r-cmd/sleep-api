import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { shanghaiToday, shanghaiYesterday } from '../src/utils/civilDate.js';

const dir = mkdtempSync(join(tmpdir(), 'sleep-pressure-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dir;
process.env.JWT_SECRET = 'local-pressure-test-only';
const day = shanghaiToday();
const old = shanghaiYesterday();
let db: typeof import('../src/db/client.js');
let ledger: typeof import('../src/services/energyLedger.js');
let energy: typeof import('../src/routes/energy.js').energyRoutes;
let jwt: typeof import('../src/lib/jwt.js').signToken;
before(async () => {
  db = await import('../src/db/client.js');
  ledger = await import('../src/services/energyLedger.js');
  ({ energyRoutes: energy } = await import('../src/routes/energy.js'));
  ({ signToken: jwt } = await import('../src/lib/jwt.js'));
  for (const sql of [
    `CREATE TABLE users (id UUID PRIMARY KEY, status TEXT DEFAULT 'active', deleted_at TIMESTAMPTZ)`,
    `CREATE TABLE energy_accounts (
      user_id UUID PRIMARY KEY REFERENCES users(id), balance INT DEFAULT 0, total_earned INT DEFAULT 0,
      total_spent INT DEFAULT 0, streak_days INT DEFAULT 0, max_streak_days INT DEFAULT 0,
      daily_earned INT DEFAULT 0, daily_cap INT DEFAULT 200, daily_earned_date DATE DEFAULT CURRENT_DATE,
      last_check_in DATE, version INT DEFAULT 1, updated_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE energy_transactions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID REFERENCES users(id),
      type TEXT, amount INT, description TEXT, source_id TEXT, created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE UNIQUE INDEX user_source ON energy_transactions (user_id, source_id) WHERE source_id IS NOT NULL`,
  ]) await db.query(sql);
});
after(async () => {
  await db.closeDb();
  rmSync(dir, { recursive: true, force: true });
});
async function user() {
  const id = randomUUID();
  await db.query('INSERT INTO users (id) VALUES ($1)', [id]);
  return id;
}
const claim = (id: string, tier: number) => ledger.pressureReward(id, { kind: 'tier', tier, date: day });
const legacy = (id: string) => ledger.claimReward(id, 'dream_pressure_smash', day, 3, '旧版');
const state = (id: string) => ledger.pressureReward(id, { kind: 'read' });

test('same-tier race, legacy retry and new/old device races share 3 SE', async () => {
  const id = await user();
  const dup = await Promise.all(Array.from({ length: 6 }, () => claim(id, 1)));
  assert.equal(dup.reduce((n, a) => n + a.earned, 0), 1);
  assert.equal(dup.filter((a) => a.reason === 'already_claimed').length, 5);
  const rest = await Promise.all([claim(id, 2), legacy(id), legacy(id)]);
  assert.equal(rest.reduce((n, a) => n + a.earned, 0), 2);
  const last = await claim(id, 3);
  assert.equal(last.reason, 'game_cap');
  assert.equal(last.account.totalEarned, 3);
  assert.equal(last.account.balance, 3);
  assert.equal(last.account.dailyEarned, 3);
  assert.deepEqual((await state(id)).claimedTiers, [1, 2, 3]);
  assert.equal((await state(await user())).todayEarned, 0);
  const oldFirst = await user();
  assert.equal((await legacy(oldFirst)).earned, 3);
  assert.equal((await claim(oldFirst, 1)).earned, 0);
});

test('three sequential tiers, missed replies and global daily cap', async () => {
  const id = await user();
  for (const tier of [1, 2, 3]) {
    assert.equal((await claim(id, tier)).earned, 1);
    assert.equal((await claim(id, tier)).earned, 0);
  }
  assert.equal((await legacy(id)).earned, 0);
  const low = await user();
  await db.query('INSERT INTO energy_accounts(user_id,daily_earned,daily_earned_date) VALUES($1,199,$2)', [low, day]);
  assert.equal((await legacy(low)).earned, 1);
  assert.equal((await claim(low, 2)).reason, 'daily_cap');
  assert.equal((await state(low)).dailyRemaining, 0);
  assert.deepEqual((await state(low)).claimedTiers, [1]);
});

test('past receipt is queryable after midnight but cannot pay on a different day', async () => {
  const id = await user();
  await db.query(`INSERT INTO energy_transactions(user_id,type,amount,source_id) VALUES($1,'earn',1,$2)`,
    [id, 'claim:dream_pressure_smash:' + old + ':tier:1']);
  await db.query('INSERT INTO energy_accounts(user_id,daily_earned,daily_earned_date) VALUES($1,200,$2)', [id, old]);
  assert.equal((await ledger.pressureReward(id, { kind: 'read', date: old })).todayEarned, 1);
  assert.equal((await ledger.pressureReward(id, { kind: 'tier', date: old, tier: 2 })).reason, 'expired');
  assert.equal((await state(id)).todayEarned, 0);
  assert.equal((await claim(id, 1)).earned, 1);
});

test('failed balance update rolls back the transaction and leaves the tier retryable', async () => {
  const id = await user();
  await db.query(`ALTER TABLE energy_accounts ADD CONSTRAINT fail_write CHECK(user_id <> '${id}' OR balance = 0)`);
  await assert.rejects(claim(id, 1));
  assert.equal((await state(id)).todayEarned, 0);
  await db.query('ALTER TABLE energy_accounts DROP CONSTRAINT fail_write');
  assert.equal((await claim(id, 1)).earned, 1);
});

test('HTTP validates date, tier, amount and owner before crediting a user', async () => {
  const id = await user();
  const token = await jwt({ type: 'user', sub: id });
  const guest = await jwt({ type: 'guest', sub: randomUUID() });
  const call = (path: string, payload?: object, auth = token) => energy.request(path, {
    method: payload ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const status = await call('/pressure-smash');
  assert.equal(status.status, 200);
  assert.match(status.headers.get('cache-control') ?? '', /no-store/);
  assert.equal((await call('/pressure-smash', undefined, guest)).status, 403);
  assert.equal((await call('/pressure-smash', { date: day, tier: 1 }, guest)).status, 403);
  for (const payload of [
    { date: day, tier: 4 }, { date: day, tier: 0 }, { date: day, tier: 2.5 },
    { date: day, tier: 1, amount: 2 }, { date: '2026-02-29', tier: 1 },
    { date: day, tier: 1, sourceId: 'untrusted' },
  ]) assert.equal((await call('/pressure-smash', payload)).status, 400);
  const target = { claimType: 'dream_pressure_smash', amount: 3, sourceId: day, description: '旧版' };
  assert.equal((await call('/claim', { ...target, amount: 100 })).status, 400);
  assert.equal((await call('/claim', { ...target, sourceId: day + ':tier:2' })).status, 400);
  assert.equal((await call('/pressure-smash', { date: day, tier: 2 })).status, 409);
  assert.equal((await call('/pressure-smash', { date: day, tier: 1 })).status, 200);
  assert.equal((await (await call('/claim', target)).json()).earned, 2);
  assert.equal((await state(id)).todayEarned, 3);
  assert.equal((await (await call('/pressure-smash')).json()).account.balance, 3);
});
