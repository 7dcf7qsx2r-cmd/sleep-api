import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { SqlQuery } from '../src/db/client.js';

const dir = mkdtempSync(join(tmpdir(), 'bedtime-story-sync-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dir;
process.env.JWT_SECRET = 'bedtime-story-local-sync-test-secret';
const { query, closeDb } = await import('../src/db/client.js');
const { MIGRATION_STATEMENTS } = await import('../src/db/migrate.js');
const { getBlob, upsertBlob, copyBlobsFromGuestToUser, fillEmptyBlobsFromUserToUser } = await import('../src/services/dataBlob.js');
const { syncRoutes } = await import('../src/routes/sync.js');
const { signToken } = await import('../src/lib/jwt.js');
const domain = 'bedtime_story';
const guest = { ownerType: 'guest', ownerId: randomUUID() } as const;
const user = () => ({ ownerType: 'user', ownerId: randomUUID() } as const);
const saved = { id: 'old', title: '想重听的那一集', segments: ['第一段'] };
const episodes = Array.from({ length: 40 }, (_, i) => ({ id: 'episode_' + i, segments: ['故事正文'] }));
const modern = {
  series: { id: 'comedy' },
  episodes: [...episodes, saved, { id: 'removed' }, { id: 'not-saved' }],
  coast: {
    visits: [{ date: '2026-12-17', place: 'rain', chapter: 1, cat: '小橘', at: 1797436800000 }],
    cat: { name: '团子', at: 1797436800000 },
    favorites: [
      { id: 'old', active: true, at: 20 },
      { id: 'episode_0', active: true, at: 21 },
      { id: 'removed', active: false, at: 22 },
      { id: 'coast_2026-12-17', active: true, at: 23 },
    ],
  },
};
const emptyLegacy = { series: null, episodes: [] };
const reset = { ...emptyLegacy, coast: { visits: [], favorites: [] } };

before(async () => {
  for (const table of ['users', 'guest_sessions', 'data_blobs', 'sync_changelog']) {
    await query(MIGRATION_STATEMENTS.find(sql => sql.startsWith('CREATE TABLE IF NOT EXISTS ' + table + ' ('))!);
  }
  await query('INSERT INTO guest_sessions (id) VALUES ($1)', [guest.ownerId]);
});
after(async () => {
  await closeDb();
  rmSync(dir, { recursive: true, force: true });
});

test('新端上传、旧端拉取后裁到 40 集再回写，只补齐海岸及仍收藏的旧集', async () => {
  const token = await signToken({ type: 'guest', sub: guest.ownerId });
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const put = (version: number, data: unknown) => syncRoutes.request('/' + domain, {
    method: 'PUT', headers, body: JSON.stringify({ version, data }),
  });
  const pull = async () => {
    const response = await syncRoutes.request('/bootstrap', { headers });
    assert.equal(response.status, 200);
    return (await response.json()).domains[0];
  };
  assert.equal((await put(0, modern)).status, 200);
  const oldClient = await pull();
  const changed = [{ ...episodes[0], playedAt: 42 }, ...oldClient.data.episodes.slice(1, 40)];
  const legacy = { series: { id: 'next-series' }, episodes: changed };
  assert.equal((await put(oldClient.version, legacy)).status, 200);
  const latest = await pull();
  assert.equal(latest.version, 2);
  assert.deepEqual(latest.data, { ...legacy, episodes: [...changed, saved], coast: modern.coast });
  const stale = await put(oldClient.version, emptyLegacy);
  assert.equal(stale.status, 409);
  assert.deepEqual((await stale.json()).server, latest);
  assert.equal((await put(latest.version, emptyLegacy)).status, 200);
  assert.deepEqual((await pull()).data, { series: null, episodes: [changed[0], saved], coast: modern.coast });
  assert.equal((await put(3, reset)).status, 200);
  assert.deepEqual((await pull()).data, reset);
  assert.equal((await put(4, emptyLegacy)).status, 200);
  assert.deepEqual((await pull()).data, reset);
});

test('旧端重听第 5 集时保留同一连载第 42 集的进度，仍记录本次播放并允许继续更新', async () => {
  for (const extra of [{ coast: modern.coast }, {}]) {
    const owner = user();
    const series = { id: 'comedy', episode: 42, lastPlayedAt: 100 };
    const replay = { series: { ...series, episode: 5, lastPlayedAt: 200 }, episodes: [{ id: 'old', playedAt: 200 }] };
    await upsertBlob(owner, domain, 0, { ...extra, series, episodes: [saved] });
    assert.ok((await upsertBlob(owner, domain, 1, replay)).ok);
    assert.deepEqual((await getBlob(owner, domain))?.data, {
      ...extra, ...replay, series: { ...replay.series, episode: 42 },
    });
    const continued = { ...replay, series: { ...series, episode: 43, lastPlayedAt: 300 } };
    assert.ok((await upsertBlob(owner, domain, 2, continued)).ok);
    assert.deepEqual((await getBlob(owner, domain))?.data, { ...extra, ...continued });
    const restarted = { ...continued, series: { id: 'new', episode: 1, lastPlayedAt: 400 } };
    assert.ok((await upsertBlob(owner, domain, 3, restarted)).ok);
    assert.deepEqual((await getBlob(owner, domain))?.data, { ...extra, ...restarted });
  }
});

test('连载 ID 或集号无效时不猜测进度，新端显式重置也不补回集号', async () => {
  const series = { id: 'comedy', episode: 42 };
  for (const data of [
    { series: { id: '', episode: 1 }, episodes: [] },
    { series: { id: 'comedy', episode: -1 }, episodes: [] },
    { series: { id: 'comedy', episode: '1' }, episodes: [] },
    { series: { id: 'comedy', episode: 0 }, episodes: [], coast: reset.coast },
  ]) {
    const owner = user();
    await upsertBlob(owner, domain, 0, { series, episodes: [] });
    assert.ok((await upsertBlob(owner, domain, 1, data)).ok);
    assert.deepEqual((await getBlob(owner, domain))?.data, data);
  }
});

test('显式清空、旧端清空和其他同步域均维持原来的替换语义', async () => {
  const owner = user();
  for (const data of [null, {}, { ...emptyLegacy, coast: null }, { ...emptyLegacy, coast: {} }, reset]) {
    const account = user();
    await upsertBlob(account, domain, 0, modern);
    assert.ok((await upsertBlob(account, domain, 1, data)).ok);
    assert.deepEqual((await getBlob(account, domain))?.data, data);
  }
  await upsertBlob(owner, domain, 0, { series: null, episodes });
  await upsertBlob(owner, domain, 1, emptyLegacy);
  assert.deepEqual((await getBlob(owner, domain))?.data, emptyLegacy);
  await upsertBlob(owner, 'standin', 0, modern);
  await upsertBlob(owner, 'standin', 1, emptyLegacy);
  assert.deepEqual((await getBlob(owner, 'standin'))?.data, emptyLegacy);
});

test('十四章设备过滤邮局并同日重访，保留邮局原文与收藏，仍可新增、取消收藏或由新版清空', async () => {
  const first = modern.coast.visits[0];
  const later = Array.from({ length: 7 }, (_, i) => ({
    ...first, chapter: i + 15, date: '2026-12-' + (i + 18), at: first.at + (i + 1) * 86_400_000,
    story: { title: '保留原文', segments: ['一', '二', '三', '四', '五'], postcard: '次晨的痕迹' },
  })).reverse();
  const favorite = { id: 'coast_' + later[0].date, active: true, at: first.at + 10 };
  const cloud = {
    ...emptyLegacy, coast: { chapterCount: 21, visits: [...later, first], favorites: [favorite] },
  };
  for (const marker of [{}, { chapterCount: 14 }]) {
    const owner = user();
    const old = {
      ...emptyLegacy, coast: { ...marker, visits: [{ ...first, date: later[0].date, chapter: 8 }, first], favorites: [] },
    };
    assert.ok((await upsertBlob(owner, domain, 0, cloud)).ok);
    assert.ok((await upsertBlob(owner, domain, 1, old)).ok);
    assert.deepEqual((await getBlob(owner, domain))?.data, cloud);
    assert.equal((await getBlob(owner, domain))?.version, 1);
    const tomorrow = { ...first, date: '2026-12-25', at: later[0].at + 86_400_000, chapter: 9 };
    const off = { ...favorite, active: false };
    const update = { ...old, coast: { ...old.coast, visits: [tomorrow, first], favorites: [off] } };
    assert.ok((await upsertBlob(owner, domain, 1, update)).ok);
    const latest = { ...cloud, coast: { chapterCount: 21, visits: [tomorrow, ...later, first], favorites: [off] } };
    assert.deepEqual((await getBlob(owner, domain))?.data, latest);
    assert.equal((await upsertBlob(owner, domain, 1, old)).ok, false);
    const stale = { ...update, coast: { ...update.coast, favorites: [favorite] } };
    assert.ok((await upsertBlob(owner, domain, 2, stale)).ok);
    assert.deepEqual((await getBlob(owner, domain))?.data, latest);
    const cleared = { ...emptyLegacy, coast: { chapterCount: 21, visits: [], favorites: [] } };
    assert.ok((await upsertBlob(owner, domain, 2, cleared)).ok);
    assert.deepEqual((await getBlob(owner, domain))?.data, cleared);
    assert.ok((await upsertBlob(owner, domain, 3, reset)).ok);
    assert.deepEqual((await getBlob(owner, domain))?.data, cleared);
  }
});

test('新版二十一夜存档收到十四章端空快照或单日快照，保留前十四夜、昵称、两端收藏和喜剧进度', async () => {
  const visits = Array.from({ length: 21 }, (_, i) => ({
    date: '2026-12-' + String(i + 1).padStart(2, '0'), at: Date.UTC(2026, 10, 30 + i, 15),
    chapter: i + 1, place: 'light', cat: '小橘',
  })).reverse();
  const cat = { name: '团子', at: 100 };
  const first = { id: 'coast_2026-12-01', active: true, at: 10 };
  const last = { id: 'coast_2026-12-21', active: true, at: 20 };
  const comedy = { id: 'old', active: true, at: 30 };
  const series = { id: 'comedy', episode: 42 };
  const coast = { chapterCount: 21, visits, cat, favorites: [comedy, last, first] };
  const previous = { series, episodes: [saved], coast };
  const older = { series: { id: 'comedy', episode: 5 }, episodes: [] };
  for (const marker of [{}, { chapterCount: 14 }]) {
    const owner = user();
    await upsertBlob(owner, domain, 0, previous);
    const earlier = { ...visits[20], at: visits[20].at - 10_000 };
    for (const subset of [
      [], [visits[20]], [{ ...earlier, at: earlier.at - 86_400_000 }],
      [{ ...earlier, place: 'unknown' }], [{ ...earlier, cat: null }], [{ ...earlier, cat: '非法！' }],
    ]) {
      const legacy = { ...older, coast: { ...marker, visits: subset, favorites: [] } };
      assert.ok((await upsertBlob(owner, domain, 1, legacy)).ok);
      assert.deepEqual((await getBlob(owner, domain))?.data, previous);
    }
    const off = { ...first, active: false, at: 50 };
    const freshman = { ...visits[20], place: 'rain', at: visits[20].at - 100 };
    const update = {
      ...older, coast: { ...marker, cat: { name: '旧名', at: 99 }, visits: [freshman], favorites: [off] },
    };
    assert.ok((await upsertBlob(owner, domain, 1, update)).ok);
    const updated = {
      ...previous, coast: { ...coast, visits: [...visits.slice(0, -1), freshman], favorites: [off, comedy, last] },
    };
    assert.deepEqual((await getBlob(owner, domain))?.data, updated);
    const rename = { name: '星星', at: 101 };
    const retry = { ...older, coast: { ...marker, cat: rename, visits: [visits[20]], favorites: [first] } };
    assert.ok((await upsertBlob(owner, domain, 2, retry)).ok);
    assert.deepEqual((await getBlob(owner, domain))?.data, {
      ...updated, coast: { ...updated.coast, cat: rename },
    });
  }
});

test('仅有新版标记或仅有新章时都保护整份海岸存档，纯十四章端仍可替换旧存档', async () => {
  const first = modern.coast.visits[0];
  const later = { ...first, date: '2026-12-18', chapter: 15, at: first.at + 86_400_000 };
  for (const coast of [
    { chapterCount: 21, cat: modern.coast.cat, favorites: [], visits: [first] },
    { cat: modern.coast.cat, favorites: [], visits: [later, first] },
  ]) {
    const owner = user();
    await upsertBlob(owner, domain, 0, { ...emptyLegacy, coast });
    assert.ok((await upsertBlob(owner, domain, 1, reset)).ok);
    assert.deepEqual((await getBlob(owner, domain))?.data, { ...emptyLegacy, coast: { ...coast, chapterCount: 21 } });
  }
  const owner = user();
  await upsertBlob(owner, domain, 0, { ...modern, coast: { ...modern.coast, chapterCount: 14 } });
  await upsertBlob(owner, domain, 1, reset);
  assert.deepEqual((await getBlob(owner, domain))?.data, reset);
});

test('旧海岸回写不能跨账号、域或注销边界恢复邮局数据', async () => {
  const owner = user(), unrelated = user();
  const later = { ...modern, coast: {
    chapterCount: 21, visits: [{ ...modern.coast.visits[0], chapter: 21 }], favorites: [],
  } };
  await upsertBlob(owner, domain, 0, later);
  await upsertBlob(unrelated, domain, 0, reset);
  await upsertBlob(owner, 'standin', 0, later);
  await upsertBlob(owner, 'standin', 1, reset);
  assert.deepEqual((await getBlob(owner, 'standin'))?.data, reset);
  assert.deepEqual((await getBlob(unrelated, domain))?.data, reset);
  const concurrent: SqlQuery = async (sql, args) => {
    if (sql.includes('UPDATE data_blobs')) {
      await query("DELETE FROM data_blobs WHERE owner_type = 'user' AND owner_id = $1", [owner.ownerId]);
    }
    return query(sql, args);
  };
  assert.deepEqual(await upsertBlob(owner, domain, 1, reset, concurrent), { ok: false, conflict: null });
  assert.equal(await getBlob(owner, domain), null);
});

test('读到旧状态后新端同时重置或账号删除，旧端写入冲突且不产生多余同步日志', async () => {
  for (const deleting of [false, true]) {
    const owner = user();
    await upsertBlob(owner, domain, 0, modern);
    // #5 在实际 UPDATE 前插入一次确定的并发修改，覆盖校验版本之后、落盘之前的窗口。
    const concurrent: SqlQuery = async (sql, args) => {
      if (sql.includes('UPDATE data_blobs')) {
        if (deleting) await query("DELETE FROM data_blobs WHERE owner_type = 'user' AND owner_id = $1", [owner.ownerId]);
        else await upsertBlob(owner, domain, 1, reset);
      }
      return query(sql, args);
    };
    const result = await upsertBlob(owner, domain, 1, emptyLegacy, concurrent);
    const stored = await getBlob(owner, domain);
    assert.deepEqual(result, { ok: false, conflict: stored });
    assert.deepEqual(stored?.data, deleting ? undefined : reset);
    const changes = await query('SELECT version FROM sync_changelog WHERE owner_id = $1 ORDER BY version', [owner.ownerId]);
    assert.deepEqual(changes.rows.map(row => row.version), deleting ? [1] : [1, 2]);
  }
});

test('合并游客和关联账号仅填空，不用另一个账号的故事覆盖现有海岸', async () => {
  const target = user(), source = user(), visitor = { ownerType: 'guest', ownerId: randomUUID() } as const;
  await query("INSERT INTO users (id, username, password_hash) VALUES ($1, 'target', 'local')", [target.ownerId]);
  await query('INSERT INTO guest_sessions (id) VALUES ($1)', [visitor.ownerId]);
  await upsertBlob(target, domain, 0, modern);
  await upsertBlob(source, domain, 0, emptyLegacy);
  await upsertBlob(visitor, domain, 0, emptyLegacy);
  assert.deepEqual(await fillEmptyBlobsFromUserToUser(source.ownerId, target.ownerId), []);
  assert.ok(await copyBlobsFromGuestToUser(visitor.ownerId, target.ownerId));
  assert.equal(await getBlob(visitor, domain), null);
  assert.deepEqual((await getBlob(target, domain))?.data, modern);
  const fresh = user();
  assert.deepEqual(await fillEmptyBlobsFromUserToUser(target.ownerId, fresh.ownerId), [domain]);
  assert.deepEqual((await getBlob(fresh, domain))?.data, modern);
});
