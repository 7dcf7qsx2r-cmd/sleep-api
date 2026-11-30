import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { requireAuth, type AuthVariables } from '../middleware/auth.js';
import { query } from '../db/client.js';
import { ownerFromAuth } from '../lib/owner.js';
import {
  listBlobs,
  canAccessPrivateSync,
  type DataBlobRow,
  listBlobsSince,
  upsertAuthorizedSyncBlob,
  SYNC_DOMAINS,
  type SyncDomain,
} from '../services/dataBlob.js';
import { isMemoryPrivateDomain, isValidMemorySyncData, memoryForLegacyClient, mergeMemorySyncData } from '../services/memorySync.js';
import { ensureEnergyAccount } from '../services/energy.js';

export const syncRoutes = new Hono<{ Variables: AuthVariables }>();

syncRoutes.use('*', requireAuth, async (c, next) => {
  const auth = c.get('auth');
  if (auth.type === 'guest') {
    const guest = await query<{ id: string }>(
      'SELECT id FROM guest_sessions WHERE id = $1 AND merged_to_user_id IS NULL', [auth.sub],
    );
    if (!guest.rows.length) return c.json({ error: 'guest_session_inactive' }, 401);
  }
  await next();
});

function visibleBlobs(blobs: DataBlobRow[], privateSync: boolean, modern: boolean): DataBlobRow[] {
  return blobs.filter((blob) => privateSync || !isMemoryPrivateDomain(blob.domain)).map((blob) => {
    if (!modern && blob.domain === 'user_memory') return { ...blob, data: memoryForLegacyClient(blob.data) };
    if (blob.domain === 'user_facts') return { ...blob, data: mergeMemorySyncData(blob.domain, blob.data, null) };
    return blob;
  });
}

syncRoutes.get('/bootstrap', async (c) => {
  const auth = c.get('auth');
  const owner = ownerFromAuth(auth);
  const blobs = visibleBlobs(await listBlobs(owner), await canAccessPrivateSync(owner), c.req.query('memoryVersion') === '2');

  let energy = null;
  if (auth.type === 'user') {
    energy = await ensureEnergyAccount(auth.sub);
  }

  const serverTime = new Date().toISOString();
  return c.json({
    serverTime,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    domains: blobs,
    energy,
    supportedDomains: SYNC_DOMAINS,
  });
});

syncRoutes.get('/delta', async (c) => {
  const auth = c.get('auth');
  const owner = ownerFromAuth(auth);
  const sinceRaw = c.req.query('since');
  if (!sinceRaw) {
    return c.json({ error: 'missing_since', message: 'since query param required' }, 400);
  }
  const since = new Date(sinceRaw);
  if (Number.isNaN(since.getTime())) {
    return c.json({ error: 'invalid_since' }, 400);
  }

  const blobs = visibleBlobs(await listBlobsSince(owner, since), await canAccessPrivateSync(owner), c.req.query('memoryVersion') === '2');
  let energy = null;
  if (auth.type === 'user') {
    energy = await ensureEnergyAccount(auth.sub);
  }

  return c.json({
    serverTime: new Date().toISOString(),
    domains: blobs,
    energy,
  });
});

syncRoutes.put(
  '/:domain',
  zValidator(
    'json',
    z.object({
      version: z.number().int().min(0),
      data: z.unknown(),
    }),
  ),
  async (c) => {
    const auth = c.get('auth');
    const owner = ownerFromAuth(auth);
    const domain = c.req.param('domain');

    if (!SYNC_DOMAINS.includes(domain as SyncDomain)) {
      return c.json({ error: 'invalid_domain', message: `Unknown domain: ${domain}` }, 400);
    }

    const body = c.req.valid('json');
    if (!isValidMemorySyncData(domain, body.data)) {
      return c.json({ error: 'invalid_sync_data' }, 400);
    }
    const result = await upsertAuthorizedSyncBlob(owner, domain, body.version, body.data);
    if (!result) return c.json({ error: 'cloud_sync_consent_required' }, 403);

    if (!result.ok) {
      return c.json({
        error: 'version_conflict',
        message: 'Server has newer data',
        server: result.conflict,
      }, 409);
    }

    return c.json({
      domain: result.row.domain,
      version: result.row.version,
      updatedAt: result.row.updatedAt,
    });
  },
);
