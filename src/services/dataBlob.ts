import { isDeepStrictEqual } from 'node:util';
import { query, withTransaction, type SqlQuery } from '../db/client.js';
import { isMemoryPrivateDomain, mergeMemorySyncData, memoryPrivateDomains } from './memorySync.js';
import type { OwnerRef } from '../lib/owner.js';
import { projectSleepAudioSyncData } from './sleepAudioProjection.js';

export const SYNC_DOMAINS = [
  'profile',
  'persona',
  'dream_diary',
  'dream_bottles',
  'interpret',
  'standin',
  'bedtime_story',
  'chat_messages',
  'voice_prefs',
  'user_memory',
  'user_facts',
  'sleep_nights',
  'attributions',
  'device_registry',
  'sleep_audio_clips',
  'privacy_consent',
  'health_measure_summaries',
  'ecg_summaries',
  'garden_seeds',
  'sleep_atlas',
  'consult_summaries',
] as const;

export type SyncDomain = typeof SYNC_DOMAINS[number];

export interface DataBlobRow {
  domain: string;
  data: unknown;
  version: number;
  updatedAt: string;
}

export async function getBlob(owner: OwnerRef, domain: string, q: SqlQuery = query): Promise<DataBlobRow | null> {
  const row = await q<{
    domain: string;
    data: unknown;
    version: number;
    updated_at: Date;
  }>(
    `SELECT domain, data, version, updated_at
     FROM data_blobs
     WHERE owner_type = $1 AND owner_id = $2 AND domain = $3`,
    [owner.ownerType, owner.ownerId, domain],
  );
  const r = row.rows[0];
  if (!r) return null;
  return {
    domain: r.domain,
    data: projectSleepAudioSyncData(r.domain, r.data),
    version: r.version,
    updatedAt: r.updated_at.toISOString(),
  };
}

export async function listBlobs(owner: OwnerRef): Promise<DataBlobRow[]> {
  const row = await query<{
    domain: string;
    data: unknown;
    version: number;
    updated_at: Date;
  }>(
    `SELECT domain, data, version, updated_at
     FROM data_blobs
     WHERE owner_type = $1 AND owner_id = $2`,
    [owner.ownerType, owner.ownerId],
  );
  return row.rows.map((r) => ({
    domain: r.domain,
    data: projectSleepAudioSyncData(r.domain, r.data),
    version: r.version,
    updatedAt: r.updated_at.toISOString(),
  }));
}

export async function listBlobsSince(owner: OwnerRef, since: Date): Promise<DataBlobRow[]> {
  const row = await query<{
    domain: string;
    data: unknown;
    version: number;
    updated_at: Date;
  }>(
    `SELECT domain, data, version, updated_at
     FROM data_blobs
     WHERE owner_type = $1 AND owner_id = $2 AND updated_at > $3`,
    [owner.ownerType, owner.ownerId, since],
  );
  return row.rows.map((r) => ({
    domain: r.domain,
    data: projectSleepAudioSyncData(r.domain, r.data),
    version: r.version,
    updatedAt: r.updated_at.toISOString(),
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// #3 旧版 App 和小程序只认识 series / episodes，空剧集也是正常快照。
// 仅识别不含 coast 的完整旧版快照，整域清空和 coast: null 走原来的替换路径。
type LegacyStory = { series?: unknown; episodes: unknown[] };
function isLegacyStory(data: unknown): data is LegacyStory {
  return isRecord(data) && Array.isArray(data.episodes)
    && Object.keys(data).every(key => key === 'episodes' || key === 'series');
}

function hasSeriesProgress(value: unknown): value is { id: string; episode: number } {
  return isRecord(value) && typeof value.id === 'string' && value.id.trim().length > 0
    && typeof value.episode === 'number' && Number.isSafeInteger(value.episode) && value.episode >= 0;
}

function mergeLegacyStory(previous: unknown, incoming: LegacyStory) {
  if (!isRecord(previous)) return incoming;
  const prior = previous.series;
  const next = incoming.series;
  // #4 旧版重听会把集号改成刚听的那一集。同一连载仅保留更高的进度，播放时间按本次写入。
  // 换连载、显式清空或无有效集号时不继承进度。
  if (hasSeriesProgress(prior) && hasSeriesProgress(next) && prior.id === next.id && prior.episode > next.episode) {
    incoming = { ...incoming, series: { ...next, episode: prior.episode } };
  }
  if (!isRecord(previous.coast)) return incoming;
  const { coast } = previous;
  const episodes = [...incoming.episodes];
  // #3 旧客户端只保留最近 40 集。补回它裁掉的已收藏喜剧，同 ID 的播放进度等更新以本次写入为准。
  if (Array.isArray(coast.favorites) && Array.isArray(previous.episodes)) {
    const missing = new Set<string>();
    for (const favorite of coast.favorites) {
      if (isRecord(favorite) && favorite.active === true && typeof favorite.id === 'string' && favorite.id) {
        missing.add(favorite.id);
      }
    }
    for (const episode of episodes) {
      if (isRecord(episode) && typeof episode.id === 'string') missing.delete(episode.id);
    }
    for (const episode of previous.episodes) {
      if (isRecord(episode) && typeof episode.id === 'string' && missing.delete(episode.id)) episodes.push(episode);
    }
  }
  return { ...incoming, episodes, coast };
}

type EarlyCoastStory = { series?: unknown; episodes?: unknown; coast: { visits: unknown[]; favorites: unknown[]; cat?: unknown } };
function isEarlyCoastStory(data: unknown): data is EarlyCoastStory {
  if (!isRecord(data) || !isRecord(data.coast)) return false;
  const { chapterCount, visits, favorites } = data.coast;
  return Array.isArray(visits) && Array.isArray(favorites) && (chapterCount === undefined
    || (typeof chapterCount === 'number' && Number.isInteger(chapterCount) && chapterCount > 0 && chapterCount <= 14));
}

function coastTime(row: unknown): number {
  return isRecord(row) && typeof row.at === 'number' && Number.isSafeInteger(row.at)
    && row.at > 0 && row.at < 253402214400000 ? row.at : 0;
}

function validCoastName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-zA-Z0-9\u4e00-\u9fff]{1,8}$/.test(name);
}

// #4 只有新版云档遇到十四章端才执行补齐。旧端无法完整表达云档，省略字段或空列表都不表示删除。
// 新版显式清空、整域重置和从未升级过的旧版云档仍按原有替换语义处理。
function mergeEarlyCoast(previous: unknown, incoming: EarlyCoastStory) {
  if (!isRecord(previous) || !isRecord(previous.coast)) return incoming;
  const stored = previous.coast;
  const savedVisits: unknown[] = Array.isArray(stored.visits) ? stored.visits : [];
  const chapterCount = typeof stored.chapterCount === 'number' && Number.isSafeInteger(stored.chapterCount)
    && stored.chapterCount > 14 ? stored.chapterCount : null;
  const newer = (row: unknown) => isRecord(row) && typeof row.chapter === 'number'
    && Number.isInteger(row.chapter) && row.chapter > 14;
  if (!chapterCount && !savedVisits.some(newer)) return incoming;

  // #4 每个投递日只留首次开播。旧版按重访规则产生的同日旧章绝不能覆盖已冻结的新章。
  const visits = new Map<string, Record<string, unknown>>();
  for (const row of savedVisits) {
    if (isRecord(row) && typeof row.date === 'string') visits.set(row.date, row);
  }
  for (const row of incoming.coast.visits) {
    const at = coastTime(row);
    // #4 与客户端按上海六点换夜的投递日一致。先校验再比较，避免无效的更早时间覆盖完整存档。
    if (!isRecord(row) || !at || row.date !== new Date(at + 26 * 3_600_000).toISOString().slice(0, 10)
      || (row.place !== 'light' && row.place !== 'rain') || !validCoastName(row.cat)
      || typeof row.chapter !== 'number' || !Number.isInteger(row.chapter) || row.chapter < 1 || row.chapter > 14) continue;
    const prior = visits.get(row.date);
    if (!prior || (!newer(prior) && at < coastTime(prior))) visits.set(row.date, row);
  }

  // #4 全部收藏（含喜剧）和取消记录按时间合并，同刻取消优先。昵称同刻时与客户端按名字决胜。
  const favorites = new Map<string, { id: string; active: boolean; at: number }>();
  for (const rows of [stored.favorites, incoming.coast.favorites]) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const at = coastTime(row);
      if (!at || !isRecord(row) || typeof row.id !== 'string' || !row.id.trim() || typeof row.active !== 'boolean') continue;
      const prior = favorites.get(row.id);
      if (!prior || at > prior.at || (at === prior.at && !row.active)) {
        favorites.set(row.id, { id: row.id, active: row.active, at });
      }
    }
  }
  let cat: { name: string; at: number } | undefined;
  for (const row of [stored.cat, incoming.coast.cat]) {
    const at = coastTime(row);
    if (!at || !isRecord(row) || !validCoastName(row.name)) continue;
    if (!cat || at > cat.at || (at === cat.at && row.name > cat.name)) cat = { name: row.name, at };
  }
  const coast = {
    ...stored, chapterCount: chapterCount ?? 21, ...(cat && { cat }),
    visits: [...visits.values()].sort((a, b) => coastTime(b) - coastTime(a)),
    favorites: [...favorites.values()].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)),
  };
  // #4 复用同系列进度保护，按本次合并后的收藏恢复旧端裁掉的喜剧。
  const episodes = Array.isArray(incoming.episodes) ? incoming.episodes : previous.episodes;
  return mergeLegacyStory({ ...previous, coast }, { ...incoming, episodes: Array.isArray(episodes) ? episodes : [] });
}

export async function upsertBlob(
  owner: OwnerRef,
  domain: string,
  expectedVersion: number,
  data: unknown,
  q: SqlQuery = query,
): Promise<{ ok: true; row: DataBlobRow } | { ok: false; conflict: DataBlobRow | null }> {
  if (domain === 'bedtime_story' && expectedVersion > 0 && (isLegacyStory(data) || isEarlyCoastStory(data))) {
    // #3 #5 从同一账号、同一版本补齐。下方 UPDATE 再次校验版本，期间有写入或注销就返回冲突。
    const previous = await getBlob(owner, domain, q);
    if (previous?.version !== expectedVersion) return { ok: false, conflict: previous };
    if (isLegacyStory(data)) data = mergeLegacyStory(previous.data, data);
    else {
      data = mergeEarlyCoast(previous.data, data);
      // #4 旧端每次启动都会重新裁剪。补齐后相同就不再生成版本和同步日志。
      if (isDeepStrictEqual(data, previous.data)) return { ok: true, row: previous };
    }
  }
  if (domain === 'user_memory' || domain === 'user_facts' || domain === 'privacy_consent') {
    const previous = await getBlob(owner, domain, q);
    if ((previous?.version ?? 0) !== expectedVersion) return { ok: false, conflict: previous };
    if (domain === 'privacy_consent' && previous && keepExistingCloudDecision(previous.data, data)) {
      return { ok: true, row: previous };
    }
    data = mergeMemorySyncData(domain, previous?.data, data);
  }
  if (domain === 'sleep_audio_clips') data = projectSleepAudioSyncData(domain, data);
  const args = [owner.ownerType, owner.ownerId, domain, expectedVersion, JSON.stringify(data)];
  const change = expectedVersion === 0
    ? `INSERT INTO data_blobs (owner_type, owner_id, domain, data, version)
       SELECT $1, $2::uuid, $3, $5::jsonb, 1 WHERE $4::int = 0
       ON CONFLICT (owner_type, owner_id, domain) DO NOTHING`
    : `UPDATE data_blobs
       SET data = $5::jsonb, version = version + 1, updated_at = NOW()
       WHERE owner_type = $1 AND owner_id = $2 AND domain = $3 AND version = $4`;
  const { rows } = await q<{ domain: string; data: unknown; version: number; updated_at: Date }>(
    `WITH changed AS (
       ${change}
       RETURNING domain, data, version, updated_at
     ), logged AS (
       INSERT INTO sync_changelog (owner_type, owner_id, domain, version)
       SELECT $1, $2, domain, version FROM changed
     )
     SELECT domain, data, version, updated_at FROM changed`,
    args,
  );
  const row = rows[0];
  if (!row) return { ok: false, conflict: await getBlob(owner, domain, q) };
  return { ok: true, row: { domain: row.domain, data: projectSleepAudioSyncData(row.domain, row.data), version: row.version, updatedAt: row.updated_at.toISOString() } };
}

function keepExistingCloudDecision(previous: unknown, incoming: unknown): boolean {
  type Decision = { cloudHealthSync?: boolean; cloudHealthSyncUpdatedAt?: string; updatedAt?: string };
  const old = previous as Decision | null;
  const next = incoming as Decision | null;
  if (typeof old?.cloudHealthSync !== 'boolean') return false;
  if (typeof next?.cloudHealthSync !== 'boolean') return true;
  if (old.cloudHealthSyncUpdatedAt && !next.cloudHealthSyncUpdatedAt) return true;
  const before = Date.parse(old.cloudHealthSyncUpdatedAt ?? old.updatedAt ?? '');
  const after = Date.parse(next.cloudHealthSyncUpdatedAt ?? next.updatedAt ?? '');
  return Number.isFinite(before) && (!Number.isFinite(after) || after < before
    || (after === before && !old.cloudHealthSync && next.cloudHealthSync));
}

export async function upsertAuthorizedSyncBlob(owner: OwnerRef, domain: string, version: number, data: unknown) {
  const privateDomain = isMemoryPrivateDomain(domain);
  if (owner.ownerType === 'user' && !privateDomain) return upsertBlob(owner, domain, version, data);
  return withTransaction(async (q) => {
    if (owner.ownerType === 'guest') {
      const guest = await q<{ id: string }>(
        'SELECT id FROM guest_sessions WHERE id = $1 AND merged_to_user_id IS NULL FOR UPDATE', [owner.ownerId],
      );
      if (!guest.rows.length || privateDomain) return null;
    } else if (!await canAccessPrivateSync(owner, q, true)) {
      return null;
    }
    return upsertBlob(owner, domain, version, data, q);
  });
}

/** 仅填补目标账号空缺的同步域，不覆盖已有内容 */
export async function fillEmptyBlobsFromUserToUser(
  fromUserId: string,
  toUserId: string,
  q: SqlQuery = query,
): Promise<string[]> {
  const source = await q<{
    domain: string;
    data: unknown;
    version: number;
    updated_at: Date;
  }>(
    `SELECT domain, data, version, updated_at
     FROM data_blobs
     WHERE owner_type = 'user' AND owner_id = $1`,
    [fromUserId],
  );
  const filled: string[] = [];
  for (const blob of source.rows) {
    const inserted = await q<{ domain: string }>(
      `INSERT INTO data_blobs (owner_type, owner_id, domain, data, version, updated_at)
       VALUES ('user', $1, $2, $3::jsonb, $4, $5::timestamptz)
       ON CONFLICT (owner_type, owner_id, domain) DO NOTHING
       RETURNING domain`,
      [
        toUserId,
        blob.domain,
        JSON.stringify(blob.data),
        blob.version,
        blob.updated_at.toISOString(),
      ],
    );
    if (inserted.rows[0]) filled.push(inserted.rows[0].domain);
  }
  return filled;
}

export async function copyBlobsFromGuestToUser(guestId: string, userId: string): Promise<boolean> {
  return withTransaction(async (q) => {
    const guest = await q<{ merged_to_user_id: string | null }>(
      'SELECT merged_to_user_id FROM guest_sessions WHERE id = $1 FOR UPDATE', [guestId],
    );
    const session = guest.rows[0];
    if (!session) return false;
    if (session.merged_to_user_id) return session.merged_to_user_id === userId;

    // Preserve authoritative account data. A guest's blob version is unrelated to a user's version.
    await q(
      `INSERT INTO data_blobs (owner_type, owner_id, domain, data, version, updated_at)
       SELECT 'user', $2, domain, data, 1, NOW()
       FROM data_blobs WHERE owner_type = 'guest' AND owner_id = $1
         AND domain <> ALL($3::text[])
       ON CONFLICT (owner_type, owner_id, domain) DO NOTHING`,
      [guestId, userId, [...memoryPrivateDomains, 'privacy_consent']],
    );
    // Private memory and chat stay on the originating phone unless uploaded under the user's own consent.
    await q("DELETE FROM data_blobs WHERE owner_type = 'guest' AND owner_id = $1", [guestId]);
    await q("DELETE FROM sync_changelog WHERE owner_type = 'guest' AND owner_id = $1", [guestId]);
    await q('UPDATE guest_sessions SET merged_to_user_id = $2 WHERE id = $1', [guestId, userId]);
    return true;
  });
}

export async function canAccessPrivateSync(owner: OwnerRef, q: SqlQuery = query, lock = false): Promise<boolean> {
  if (owner.ownerType !== 'user') return false;
  const consent = await q<{ data: { cloudHealthSync?: boolean } }>(
    `SELECT data FROM data_blobs
     WHERE owner_type = 'user' AND owner_id = $1 AND domain = 'privacy_consent'${lock ? ' FOR UPDATE' : ''}`,
    [owner.ownerId],
  );
  return consent.rows[0]?.data?.cloudHealthSync === true;
}
