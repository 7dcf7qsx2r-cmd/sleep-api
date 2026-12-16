import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { ownerFromAuth } from '../lib/owner.js';
import { requireAuth, type AuthVariables } from '../middleware/auth.js';
import { nightSeedTransaction } from '../services/nightSeed.js';

export const nightSeedRoutes = new Hono<{ Variables: AuthVariables }>();
nightSeedRoutes.use('*', requireAuth);

const seed = z.object({
  nightDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  eventId: z.string().regex(/^E(0[1-9]|[12]\d|30)$/),
}).strict();

nightSeedRoutes.get('/', async (c) => {
  const result = await nightSeedTransaction(ownerFromAuth(c.get('auth')));
  return c.json(result, result.error ? 401 : 200);
});

nightSeedRoutes.post('/claim', zValidator('json', seed), async (c) => {
  const result = await nightSeedTransaction(ownerFromAuth(c.get('auth')), { kind: 'claim', ...c.req.valid('json') });
  return c.json(result, result.error === 'inactive_session' ? 401 : result.error ? 400 : 200);
});

nightSeedRoutes.post('/plant', zValidator('json', seed.extend({
  plotIndex: z.number().int().min(0).max(6),
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{8,72}$/),
})), async (c) => {
  const result = await nightSeedTransaction(ownerFromAuth(c.get('auth')), { kind: 'plant', ...c.req.valid('json') });
  return c.json(result, result.error === 'inactive_session' ? 401 : result.error ? 409 : 200);
});
