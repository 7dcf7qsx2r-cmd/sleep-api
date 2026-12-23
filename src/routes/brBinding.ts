import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { requireAdminAuth, requireAdminPermission, type AdminVariables } from '../middleware/adminAuth.js';
import { requireAuth, type AuthVariables } from '../middleware/auth.js';
import { consumeFixedWindow } from '../services/rateLimit.js';
import { normalizeRadarMac } from '../services/radar.js';
import {
  BrError, brAdminChange, brAdminStatus, brConfirm, brDelete, brStatus, type BrTarget,
} from '../services/brBinding.js';

const mac = z.string().trim().regex(/^(?:[\da-f]{12}|(?:[\da-f]{2}:){5}[\da-f]{2}|(?:[\da-f]{2}-){5}[\da-f]{2})$/i)
  .transform(normalizeRadarMac).refine((v) => !/^(?:0{12}|F{12})$/.test(v));
// #5: only the BR channel implemented by this app is provisionable. Never
// silently fall back to side 1 for a request explicitly specifying another side.
const address = z.object({ mac, radarNumber: z.literal(1) });
const querySchema = z.object({ mac, radar: z.literal('1').default('1') }).strict();
const confirmation = address.extend({ code: z.string().trim().min(1).max(64) }).strict();
const change = address.extend({
  revision: z.string().regex(/^[\da-f]{64}$/),
  reason: z.string().trim().min(6).max(200).refine((s) => !/[\x00-\x1f\x7f]/.test(s)),
}).strict();

function invalidInput() {
  return new BrError(400, 'invalid_input', '请检查 Wi-Fi MAC、床侧和必填信息。');
}

async function body<T extends z.ZodTypeAny>(c: Context, schema: T): Promise<z.output<T>> {
  if (!/^application\/json(?:;|$)/i.test(c.req.header('content-type') ?? '')) throw invalidInput();
  const result = schema.safeParse(await c.req.json().catch(() => null));
  if (!result.success) throw invalidInput();
  return result.data;
}

function target(c: Context): BrTarget {
  const result = querySchema.safeParse(c.req.query());
  if (!result.success || Object.values(c.req.queries()).some((values) => values.length !== 1)) throw invalidInput();
  return { mac: result.data.mac, radarNumber: 1 };
}

// #4: do not log request bodies, grant codes, or DB details on this route.
function reject(e: unknown, c: Context) {
  if (e instanceof BrError) return c.json({ error: e.code, message: e.message }, e.status);
  return c.json({ error: 'binding_unavailable', message: '暂时无法确认设备绑定，请稍后重试。' }, 503);
}

const noCache: MiddlewareHandler = async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
};
async function quota(c: Context, key: string, action: string, limit: number, minutes = 1) {
  const result = await consumeFixedWindow({ key, action: 'br.' + action, limit, windowMs: minutes * 60_000 });
  if (result.allowed) return null;
  c.header('Retry-After', String(result.retryAfterSec));
  return c.json({ error: 'rate_limited', message: '操作较频繁，请稍后重试。' }, 429);
}

export const brUserRoutes = new Hono<{ Variables: AuthVariables }>();
brUserRoutes.onError(reject);
brUserRoutes.use('*', noCache, requireAuth, async (c, next) => {
  const auth = c.get('auth');
  if (auth.type !== 'user') return c.json({ error: 'user_required', message: '请登录后再绑定薄床垫。' }, 403);
  const error = await quota(c, auth.sub, 'user', 90);
  if (error) return error;
  await next();
});

brUserRoutes.post('/start', async (c) => {
  const t = await body(c, address.strict());
  const current = await brStatus(t, c.get('auth').sub);
  return c.json({ ...t, state: current.state === 'bound' ? 'bound' : 'needs_code' });
});

brUserRoutes.post('/confirm', async (c) => {
  const user = c.get('auth').sub;
  const error = await quota(c, user, 'confirm', 10, 5);
  if (error) return error;
  const { code, mac, radarNumber } = await body(c, confirmation);
  return c.json(await brConfirm({ mac, radarNumber }, user, code));
});

brUserRoutes.get('/status', async (c) => c.json(await brStatus(target(c), c.get('auth').sub)));
brUserRoutes.delete('/', async (c) => c.json(await brDelete(await body(c, address.strict()), c.get('auth').sub)));

export const brAdminRoutes = new Hono<{ Variables: AdminVariables }>();
brAdminRoutes.onError(reject);
brAdminRoutes.use('*', noCache, requireAdminAuth, requireAdminPermission('iot:read'),
  requireAdminPermission('iot:accounts'), requireAdminPermission('iot:provision'),
  async (c, next) => {
    const error = await quota(c, c.get('adminAuth').sub, 'admin', 90);
    if (error) return error;
    await next();
  });

brAdminRoutes.get('/status', async (c) => c.json(await brAdminStatus(target(c))));
brAdminRoutes.use('/revoke', requireAdminPermission('iot:unbind'));
for (const action of ['issue', 'revoke'] as const) {
  brAdminRoutes.post('/' + action, async (c) => {
    const admin = c.get('adminAuth').sub;
    const error = await quota(c, admin, 'admin.' + action, 20);
    if (error) return error;
    const { mac, radarNumber, revision, reason } = await body(c, change);
    return c.json(await brAdminChange({ mac, radarNumber }, admin, action, revision, reason));
  });
}
