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

export async function upsertBlob(
  owner: OwnerRef,
  domain: string,
  expectedVersion: number,
  data: unknown,
  q: SqlQuery = query,
): Promise<{ ok: true; row: DataBlobRow } | { ok: false; conflict: DataBlobRow | null }> {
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
