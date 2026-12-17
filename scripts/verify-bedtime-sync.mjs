// #4 #5 本地验收。只需当前 RN 源码，所有账号、访问记录和设备存储仅用于本次运行。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const rn = process.env.SLEEP_APP_RN_DIR || fileURLToPath(new URL('../../sleep-app-rn/', import.meta.url));
const legacy = process.env.BEDTIME_LEGACY_REF?.trim();
if (!existsSync(resolve(rn, 'src/data/coastStore.ts'))) {
  throw new Error('验收需要客户端源码。请通过 SLEEP_APP_RN_DIR 指定 sleep-app-rn 目录。');
}
if (legacy && !/^[a-f\d]{7,40}$/i.test(legacy)) throw new Error('BEDTIME_LEGACY_REF 应是本地旧版客户端提交的 SHA。');
const domain = 'bedtime_story';
const base = 'https://local.invalid';
const start = Date.parse('2026-12-12T22:00:00+08:00');
const day = 86_400_000;
const dir = mkdtempSync(resolve(tmpdir(), 'bedtime-sync-'));

// #5 在服务端配置加载前隔离环境。禁止读取 .env、接外部服务或写入已有数据库。
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: resolve(dir, '.env'), USE_PGLITE: '1', PGLITE_DATA_DIR: dir,
  DEEPSEEK_API_KEY: '', JWT_SECRET: randomUUID(),
});
globalThis.fetch = async () => { throw new Error('Network disabled'); };
const { query, closeDb } = await import('../src/db/client.ts');
const { MIGRATION_STATEMENTS } = await import('../src/db/migrate.ts');
const { syncRoutes } = await import('../src/routes/sync.ts');
const { signToken } = await import('../src/lib/jwt.ts');

async function account() {
  const sub = randomUUID();
  await query('INSERT INTO users(id,username,password_hash) VALUES ($1,$2,$3)', [sub, sub, 'local']);
  async function cloud() {
    const result = await query(
      "SELECT version, data FROM data_blobs WHERE owner_type = 'user' AND owner_id = $1 AND domain = $2",
      [sub, domain],
    );
    return result.rows[0];
  }
  return { sub, token: await signToken({ type: 'user', sub }), cloud };
}

const sources = {
  syncService: 'src/api/syncService.ts',
  bedtimeStoryStore: 'src/data/bedtimeStoryStore.ts',
  coastStore: 'src/data/coastStore.ts',
  coastArchive: 'src/data/coastArchive.ts',
  coastChapters: 'src/data/coastChapters.ts',
  memoryScope: 'src/data/memoryScope.ts',
  privacyConsentStore: 'src/data/privacyConsentStore.ts',
};
const compiled = new Map();

// #4 编译真实 RN 模块。仅显式指定旧版提交时读取本地 Git 历史，新端使用当前工作区。
function compile(name, old) {
  const path = sources[name];
  const key = (old ? legacy : 'local') + path;
  if (!compiled.has(key)) {
    const source = old
      ? execFileSync('git', ['-C', rn, 'show', legacy + ':' + path], {
        encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
      })
      : readFileSync(resolve(rn, path), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    compiled.set(key, compileFunction(outputText, ['exports', 'require', 'Date', 'fetch', 'setTimeout', 'clearTimeout'], {
      filename: path,
    }));
  }
  return compiled.get(key);
}

// #4 每台设备拥有独立模块实例、存储、时钟。手动触发 pushDomain，保留原始序列化、版本检查与冲突重试。
function device(identity, { old = false, storage = new Map() } = {}) {
  const cache = new Map();
  const client = { storage, now: start, requests: [] };
  const asyncStore = {
    getItem: async key => storage.get(key) ?? null,
    setItem: async (key, value) => { storage.set(key, value); },
    removeItem: async key => { storage.delete(key); },
  };
  const adapters = {
    apiConfig: { isApiEnabled: () => true, API_BASE_URL: base },
    apiAuth: {
      getApiToken: async () => identity.token,
      handleBannedApiResponse: async () => false,
      peekTokenSubject: () => ({ type: 'user', sub: identity.sub }),
    },
    secureStorage: { secureGet: asyncStore.getItem, secureSet: asyncStore.setItem },
    energyStore: { setEnergyAccount() {} },
  };
  const localFetch = async (url, options) => {
    assert.ok(url.startsWith(base + '/sync/'));
    const path = url.slice((base + '/sync').length);
    if (options.body) {
      assert.equal(path, '/' + domain);
      assert.doesNotMatch(options.body, /bookmark|contentVersion|playbackId|private-voice|file:\/\/|segmentAudioUris|ttsReady/);
    }
    const response = await syncRoutes.request(path, options);
    client.requests.push([options.method ?? 'GET', response.status]);
    return response;
  };
  const clock = class extends Date { static now() { return client.now; } };
  function load(specifier) {
    if (specifier === '@react-native-async-storage/async-storage') return asyncStore;
    const name = specifier.split('/').at(-1);
    if (Object.hasOwn(adapters, name)) return adapters[name];
    if (cache.has(name)) return cache.get(name);
    if (!Object.hasOwn(sources, name)) return {}; // 不加载无关同步域的原生依赖。
    const exports = {};
    cache.set(name, exports);
    compile(name, old && Boolean(legacy))(exports, load, clock, localFetch, () => 1, () => {});
    return exports;
  }
  const story = load('bedtimeStoryStore');
  const memory = load('memoryScope');
  const coast = old ? null : load('coastStore');
  const sync = load('syncService');
  return Object.assign(client, {
    story, coast,
    push: () => sync.pushDomain(domain),
    pull: async () => assert.equal(await sync.pullBootstrap(), true),
    data: async () => JSON.parse(JSON.stringify(await story.getBedtimeStoryForSync())),
    visit: async (place = 'light') => {
      const episode = await coast.prepareCoastEpisode(place);
      await Promise.all([coast.visitCoast(episode), coast.visitCoast(episode)]);
      return episode;
    },
    save: (id, seconds) => story.saveStoryPlayback(id, identity.sub, memory.captureMemoryScope(),
      seconds === undefined ? undefined : {
        seconds, playbackId: 'local-' + id, voice: 'private-voice', chunkIndex: 0, segmentIndex: 2, contentVersion: 'v1',
      }),
    read: (id, owner = identity.sub) => story.readStoryPlayback(id, owner, memory.captureMemoryScope()),
  });
}

function episode(number, seriesId) {
  return {
    id: 'old_' + number, seriesId, episode: number, title: '羊' + number, worldId: 'cloud_bed',
    createdAt: start + number, segments: ['睡前故事'], segmentAudioUris: ['file:///local.mp3'], ttsReady: true,
  };
}

// #4 浅克隆不依赖历史提交。复现旧协议的 40 集上限、重听降集号和仅写 series/episodes 三个行为。
async function replayOnLegacy(user, now) {
  if (legacy) {
    const old = device(user, { old: true });
    old.now = now;
    await old.pull();
    assert.equal(old.story.bedtimeStoryEpisodes.length, 40);
    await old.story.markEpisodePlayed('old_5');
    await old.push();
    assert.deepEqual(old.requests.at(-1), ['PUT', 200]);
    return;
  }
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + user.token };
  const bootstrap = await syncRoutes.request('/bootstrap', { headers });
  assert.equal(bootstrap.status, 200);
  const { version, data } = (await bootstrap.json()).domains.find(row => row.domain === domain);
  const episodes = data.episodes.slice(0, 40);
  const replayed = episodes.find(episode => episode.id === 'old_5');
  replayed.playedAt = now;
  const series = { ...data.series, episode: replayed.episode, lastPlayedAt: now };
  const response = await syncRoutes.request('/' + domain, {
    method: 'PUT', headers, body: JSON.stringify({ version, data: { series, episodes } }),
  });
  assert.equal(response.status, 200);
}

async function sameNightAndLegacy() {
  const user = await account(), a = device(user), b = device(user);
  await a.pull();
  await b.pull();
  b.now += 30_000;
  const { id } = await a.visit('rain');
  await b.visit('light');
  await a.coast.toggleStoryFavorite(id);
  a.save(id, 21);
  a.save('old_1', 13);
  b.save(id, 42);
  await b.push();
  await a.push();
  await b.pull();
  assert.deepEqual(a.requests.slice(-3), [['PUT', 409], ['GET', 200], ['PUT', 200]]);
  assert.equal(a.coast.getCoastSnapshot().visits, 1);
  assert.equal(b.coast.getCoastSnapshot().today.coast.place, 'rain');
  assert.deepEqual(b.coast.getCoastSnapshot().favorites, [id]);
  assert.deepEqual(await a.data(), await b.data());
  assert.deepEqual((await user.cloud()).data, await a.data());
  assert.equal((await b.read(id)).seconds, 42);
  assert.equal(await b.read('old_1'), undefined);
  assert.equal(await a.read('old_1', 'another-owner'), undefined);
  a.save('old_1');
  assert.equal(await a.read('old_1'), undefined);
  const cold = device(user, { storage: a.storage });
  await cold.story.loadBedtimeStory();
  assert.equal((await cold.read(id)).seconds, 21);
  assert.deepEqual(await cold.data(), await a.data());
  const version = (await user.cloud()).version;
  for (let i = 0; i < 3; i++) {
    await a.push();
    await b.push();
    await a.pull();
    await b.pull();
  }
  assert.equal((await user.cloud()).version, version);
  console.log('通过 同夜重复开播、409 重试、跨端收藏、本地书签与重复同步');

  a.now = b.now = start + day;
  await b.coast.toggleStoryFavorite(id);
  await b.push();
  await a.visit();
  await a.push();
  await b.pull();
  assert.deepEqual(a.coast.getCoastSnapshot().favorites, []);
  assert.deepEqual(await a.data(), await b.data());
  assert.equal(b.coast.getCoastSnapshot().visits, 2);
  assert.equal(b.coast.getCoastSnapshot().cards.length, 1);
  for (let i = 2; i < 7; i++) {
    a.now = start + i * day;
    await a.visit();
  }
  await a.push();
  b.now = a.now + 1_000;
  await b.pull();
  await b.coast.nameCoastCat('星星');
  await b.push();
  await a.pull();
  assert.equal(a.coast.getCoastSnapshot().catName, '星星');

  const series = await a.story.startStorySeries('cloud_bed');
  await a.coast.toggleStoryFavorite('old_1');
  for (let i = 1; i <= 42; i++) await a.story.upsertStoryEpisode(episode(i, series.id));
  await a.story.markEpisodePlayed('old_42');
  await a.push();
  await b.pull();
  const previous = (await user.cloud()).data;
  assert.equal(previous.episodes.length, 41);
  const replayedAt = a.now + 10_000;
  await replayOnLegacy(user, replayedAt);
  const restored = (await user.cloud()).data;
  assert.deepEqual(restored.coast, previous.coast);
  assert.equal(restored.episodes.length, 41);
  assert.equal(restored.episodes.at(-1).id, 'old_1');
  assert.equal(restored.series.episode, 42);
  assert.equal(restored.series.lastPlayedAt, replayedAt);
  await a.pull();
  await b.pull();
  assert.deepEqual(await a.data(), await b.data());
  assert.equal(a.story.bedtimeStorySeries.episode, 42);
  console.log('通过 跨夜新增与取消收藏、命名、旧版裁剪至 40 集后回写、重听第 5 集仍保留第 42 集进度');
}

async function differentNights() {
  const user = await account(), a = device(user), b = device(user);
  await a.pull();
  await b.pull();
  b.now += day;
  await a.visit('light');
  await b.visit('rain');
  await a.push();
  await b.push();
  await a.pull();
  a.now = b.now = start + 2 * day;
  const saved = (await user.cloud()).data;
  assert.deepEqual(saved.coast.visits.map(row => row.chapter), [1, 1]);
  assert.deepEqual(await a.data(), await b.data());
  assert.equal(a.coast.getCoastSnapshot().cards.length, 2);
  assert.equal((await a.visit('rain')).coast.chapter, 2);
  await a.push();
  await b.pull();
  assert.deepEqual(b.coast.getCoastSnapshot().items, ['白贝壳']);
  console.log('通过 两端异夜离线听同章后保留两张明信片，接续第二章');
}

async function replay() {
  const user = await account(), a = device(user), b = device(user);
  const series = await a.story.startStorySeries('cloud_bed');
  await a.story.upsertStoryEpisode(episode(1, series.id));
  await a.story.markEpisodePlayed('old_1');
  await a.push();
  await b.pull();
  a.now += day;
  await a.story.upsertStoryEpisode(episode(2, series.id));
  await a.story.markEpisodePlayed('old_2');
  await a.push();
  b.now = a.now + 60_000;
  await b.story.markEpisodePlayed('old_1');
  await b.push();
  await a.pull();
  const saved = (await user.cloud()).data;
  assert.deepEqual(saved.episodes.map(row => row.episode), [2, 1]);
  assert.equal(saved.series.episode, 2);
  assert.equal(saved.series.lastPlayedAt, b.now);
  assert.deepEqual(saved, await a.data());
  assert.deepEqual(saved, await b.data());
  console.log('通过 一端前进到第 2 集、另一端稍后重播第 1 集，双方与云端进度均保留第 2 集');
}

async function postOffice() {
  const user = await account(), a = device(user), b = device(user);
  for (let chapter = 1; chapter <= 21; chapter++) {
    a.now = start + day * (chapter - 1);
    const episode = await a.visit(chapter % 2 ? 'light' : 'rain');
    assert.equal(episode.coast.chapter, chapter);
    if (chapter === 7) await a.coast.nameCoastCat('星星');
    if (chapter === 1 || chapter === 21) await a.coast.toggleStoryFavorite(episode.id);
  }
  await a.story.startStorySeries('cloud_bed');
  await a.story.updateStorySeries({ episode: 42 });
  await a.push();
  const { data, version } = await user.cloud();
  assert.equal(data.coast.chapterCount, 21);
  // #4 模拟十四章端滤掉未识别的到访，最后一晚播放了旧章，仍应留下原先的邮局故事。
  const visits = data.coast.visits.filter(row => row.chapter <= 14);
  visits.unshift({ ...data.coast.visits[0], chapter: 8 });
  for (const coast of [
    { visits, favorites: [] },
    { visits: [], favorites: [] },
    { chapterCount: 14, visits: [visits.at(-1)], favorites: [] },
  ]) {
    const old = { ...data, series: { ...data.series, episode: 5 }, coast };
    const response = await syncRoutes.request('/' + domain, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + user.token },
      body: JSON.stringify({ version, data: old }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await user.cloud()).data, data);
  }
  b.now = start + day * 21;
  await b.pull();
  assert.deepEqual(await b.data(), data);
  assert.equal(b.coast.getCoastSnapshot().cards.length, 21);
  assert.equal(b.coast.getCoastSnapshot().favorites.length, 2);
  assert.equal((await user.cloud()).version, version);
  console.log('通过 十四章端空白、单日和同夜回写，保留 21 夜、两枚收藏、昵称及喜剧进度，无冗余版本');
}

try {
  for (const prefix of [
    'CREATE TABLE IF NOT EXISTS users (', 'ALTER TABLE users ADD COLUMN IF NOT EXISTS status ',
    'CREATE TABLE IF NOT EXISTS data_blobs (', 'CREATE TABLE IF NOT EXISTS sync_changelog (',
    'CREATE TABLE IF NOT EXISTS energy_accounts (',
  ]) {
    const sql = MIGRATION_STATEMENTS.find(statement => statement.startsWith(prefix));
    assert.ok(sql, prefix);
    await query(sql);
  }
  console.log(legacy ? '旧端使用本地历史源码' : '旧端使用兼容协议样本');
  await sameNightAndLegacy();
  await differentNights();
  await replay();
  await postOffice();
} finally {
  await closeDb();
  rmSync(dir, { recursive: true, force: true });
}
