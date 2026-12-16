import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { requireAuth, type AuthVariables } from '../middleware/auth.js';
import {
  DEFAULT_IOT_PRODUCT_KEY,
  IotBindError,
  bindIotDevice,
  getOwnedIotLatest,
  invokeOwnedIotCommand,
  listBoundIotDevices,
  listOwnedIotMessages,
  unbindIotDevice,
} from '../services/iot.js';
import { getOwnedSleepEpochs, getOwnedSleepHistoryDetail, getOwnedSleepSummary, listOwnedSleepHistory } from '../services/iotSleepEpochs.js';
import { getOwnedReportingPolicy, setOwnedReportingPolicy } from '../services/iotReportingPolicy.js';
import { sleepDisplayNightDate } from '../utils/civilDate.js';

export const iotRoutes = new Hono<{ Variables: AuthVariables }>();

iotRoutes.use('*', requireAuth);

function requireUser(c: { get: (key: 'auth') => { sub: string; type: string } }): string | null {
  const auth = c.get('auth');
  if (auth.type !== 'user') return null;
  return auth.sub;
}

const snParam = z.string().min(3).max(64);
const iotNightDate = z.string().date().refine((value) => !value.startsWith('0000'));

function bindErrorStatus(err: IotBindError): 400 | 404 | 409 | 503 {
  if (err.code === 'already_bound') return 409;
  if (err.code === 'not_found' || err.code === 'not_bound') return 404;
  if (err.code === 'unavailable') return 503;
  return 400;
}

iotRoutes.post(
  '/devices/bind',
  zValidator(
    'json',
    z.object({
      sn: snParam,
      productKey: z.string().min(1).max(64).optional(),
      alias: z.string().max(40).optional(),
      model: z.string().min(2).max(32).optional(),
    }),
  ),
  async (c) => {
    const userId = requireUser(c);
    if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录后再绑定设备' }, 403);
    const body = c.req.valid('json');
    try {
      const device = await bindIotDevice({
        userId,
        sn: body.sn,
        productKey: body.productKey,
        alias: body.alias,
        model: body.model,
      });
      return c.json({ device });
    } catch (err) {
      if (err instanceof IotBindError) {
        return c.json({ error: err.code, message: err.message }, bindErrorStatus(err));
      }
      throw err;
    }
  },
);

iotRoutes.get('/devices', async (c) => {
  const userId = requireUser(c);
  if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录' }, 403);
  const devices = await listBoundIotDevices(userId);
  return c.json({ devices });
});

iotRoutes.get('/devices/:sn/reporting-policy', async (c) => {
  const userId = requireUser(c);
  if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录' }, 403);
  try {
    return c.json({ policy: await getOwnedReportingPolicy(userId, c.req.param('sn')) });
  } catch (err) {
    if (err instanceof IotBindError) return c.json({ error: err.code, message: err.message }, bindErrorStatus(err));
    throw err;
  }
});

iotRoutes.put('/devices/:sn/reporting-policy',
  zValidator('json', z.object({ mode: z.enum(['legacy', 'adaptive', 'high_frequency']) })), async (c) => {
    const userId = requireUser(c);
    if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录' }, 403);
    try {
      return c.json({ policy: await setOwnedReportingPolicy(userId, c.req.param('sn'), c.req.valid('json').mode) });
    } catch (err) {
      if (err instanceof IotBindError) return c.json({ error: err.code, message: err.message }, bindErrorStatus(err));
      throw err;
    }
  },
);

iotRoutes.get('/devices/:sn/latest', async (c) => {
  const userId = requireUser(c);
  if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录' }, 403);
  const sn = c.req.param('sn');
  const productKey = c.req.query('productKey') || DEFAULT_IOT_PRODUCT_KEY;
  try {
    const latest = await getOwnedIotLatest(userId, sn, productKey);
    if (!latest) return c.json({ error: 'no_data', message: '暂无上报数据' }, 404);
    return c.json(latest);
  } catch (err) {
    if (err instanceof IotBindError) {
      return c.json({ error: err.code, message: err.message }, bindErrorStatus(err));
    }
    throw err;
  }
});

iotRoutes.get('/devices/:sn/sleep-epochs', async (c) => {
  const userId = requireUser(c);
  if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录' }, 403);
  const sn = c.req.param('sn');
  const nightDate = c.req.query('nightDate') || sleepDisplayNightDate();
  if (!iotNightDate.safeParse(nightDate).success) {
    return c.json({ error: 'invalid_date', message: 'nightDate 需为 YYYY-MM-DD' }, 400);
  }
  try {
    c.header('Cache-Control', 'no-store');
    const epochs = await getOwnedSleepEpochs(userId, sn, nightDate);
    return c.json({ sn: sn.toUpperCase(), nightDate, epochs });
  } catch (err) {
    if (err instanceof IotBindError) {
      return c.json({ error: err.code, message: err.message }, bindErrorStatus(err));
    }
    throw err;
  }
});

iotRoutes.get('/devices/:sn/sleep-summary', async (c) => {
  const userId = requireUser(c);
  if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录' }, 403);
  const sn = c.req.param('sn');
  const nightDate = c.req.query('nightDate') || sleepDisplayNightDate();
  if (!iotNightDate.safeParse(nightDate).success) {
    return c.json({ error: 'invalid_date', message: 'nightDate 需为 YYYY-MM-DD' }, 400);
  }
  try {
    c.header('Cache-Control', 'no-store');
    const summary = await getOwnedSleepSummary(userId, sn, nightDate);
    return c.json({ summary });
  } catch (err) {
    if (err instanceof IotBindError) {
      return c.json({ error: err.code, message: err.message }, bindErrorStatus(err));
    }
    throw err;
  }
});

iotRoutes.get('/devices/:sn/sleep-history',
  zValidator('query', z.object({ before: iotNightDate.optional(), limit: z.coerce.number().int().min(1).max(14).default(7) })),
  async (c) => {
    const userId = requireUser(c);
    if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录' }, 403);
    const { before, limit } = c.req.valid('query');
    c.header('Cache-Control', 'no-store');
    try {
      return c.json(await listOwnedSleepHistory(userId, c.req.param('sn'), before, limit));
    } catch (err) {
      if (err instanceof IotBindError) return c.json({ error: err.code, message: err.message }, bindErrorStatus(err));
      throw err;
    }
  });

iotRoutes.get('/devices/:sn/sleep-history/:nightDate',
  zValidator('param', z.object({ sn: snParam, nightDate: iotNightDate })),
  async (c) => {
    const userId = requireUser(c);
    if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录' }, 403);
    const { sn, nightDate } = c.req.valid('param');
    c.header('Cache-Control', 'no-store');
    try {
      return c.json(await getOwnedSleepHistoryDetail(userId, sn, nightDate));
    } catch (err) {
      if (err instanceof IotBindError) return c.json({ error: err.code, message: err.message }, bindErrorStatus(err));
      throw err;
    }
  });

iotRoutes.get('/devices/:sn/messages', async (c) => {
  const userId = requireUser(c);
  if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录' }, 403);
  const sn = c.req.param('sn');
  const productKey = c.req.query('productKey') || DEFAULT_IOT_PRODUCT_KEY;
  const daysRaw = c.req.query('limit') ?? '50';
  const limit = Number.parseInt(daysRaw, 10);
  try {
    const messages = await listOwnedIotMessages(
      userId,
      sn,
      productKey,
      Number.isFinite(limit) ? limit : 50,
    );
    return c.json({ messages });
  } catch (err) {
    if (err instanceof IotBindError) {
      return c.json({ error: err.code, message: err.message }, bindErrorStatus(err));
    }
    throw err;
  }
});

iotRoutes.delete('/devices/:sn', async (c) => {
  const userId = requireUser(c);
  if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录' }, 403);
  const sn = c.req.param('sn');
  try {
    await unbindIotDevice(userId, sn);
    return c.json({ ok: true });
  } catch (err) {
    if (err instanceof IotBindError) {
      return c.json({ error: err.code, message: err.message }, bindErrorStatus(err));
    }
    throw err;
  }
});

iotRoutes.post(
  '/devices/:sn/command',
  zValidator(
    'json',
    z.object({
      productKey: z.string().min(1).max(64).optional(),
      service: z.string().min(1).max(64),
      params: z.record(z.unknown()).default({}),
    }),
  ),
  async (c) => {
    const userId = requireUser(c);
    if (!userId) return c.json({ error: 'guest_not_allowed', message: '请先登录后再控制设备' }, 403);
    const sn = c.req.param('sn');
    const body = c.req.valid('json');
    try {
      const result = await invokeOwnedIotCommand({
        userId,
        sn,
        productKey: body.productKey,
        service: body.service,
        params: body.params,
      });
      return c.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof IotBindError) {
        return c.json({ error: err.code, message: err.message }, bindErrorStatus(err));
      }
      throw err;
    }
  },
);
