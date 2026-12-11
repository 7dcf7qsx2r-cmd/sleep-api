import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { hasPermission } from '../../lib/adminJwt.js';
import { requireAdminAuth, requireAdminPermission, type AdminVariables } from '../../middleware/adminAuth.js';
import { isValidIotSn, normalizeIotSn } from '../../services/iot.js';
import { MonitorError, monitorArchiveEvents, monitorDevice, monitorList, monitorOverview, monitorPacket, monitorPackets, monitorUnbind } from '../../services/iotMonitor.js';

export const adminIotMonitorRoutes = new Hono<{ Variables: AdminVariables }>();
const scope = z.enum(['formal', 'test', 'retired', 'reconcile']).default('formal');
const productKey = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional();
const sn = z.string().transform(normalizeIotSn).refine(isValidIotSn, '设备 SN 无效');
const packetId = z.string().regex(/^\d{1,19}$/).pipe(z.string().refine((id) => BigInt(id) <= 9_223_372_036_854_775_807n));
const instant = z.string().datetime({ offset: true });

adminIotMonitorRoutes.use('*', requireAdminAuth, requireAdminPermission('iot:read'), async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
});
adminIotMonitorRoutes.onError((error, c) => {
  if (error instanceof MonitorError) return c.json({ error: error.code, message: error.message }, error.status);
  console.error('[iot-monitor]', error);
  return c.json({ error: 'iot_unavailable', message: '设备数据暂时无法读取，请稍后重试' }, 500);
});

adminIotMonitorRoutes.get('/overview',
  zValidator('query', z.object({ scope, days: z.enum(['7', '30']).default('7'), productKey })),
  async (c) => {
    const input = c.req.valid('query');
    return c.json(await monitorOverview(input.scope, input.days === '7' ? 7 : 30, input.productKey));
  });

adminIotMonitorRoutes.get('/devices',
  zValidator('query', z.object({
    scope, productKey, snapshot: z.string().uuid().optional(), search: z.string().trim().max(80).optional(),
    metric: z.enum(['all', 'online', 'active', 'bound', 'used', 'covered']).default('all'),
    cursor: sn.optional(), limit: z.coerce.number().int().min(1).max(100).default(50),
  })),
  async (c) => c.json(await monitorList({
    ...c.req.valid('query'), seeAccount: hasPermission(c.get('adminAuth').permissions, 'iot:accounts'),
  })));

adminIotMonitorRoutes.get('/devices/:sn', zValidator('param', z.object({ sn })), async (c) => {
  const permissions = c.get('adminAuth').permissions;
  const seeAccount = hasPermission(permissions, 'iot:accounts');
  return c.json(await monitorDevice(c.req.valid('param').sn, seeAccount,
    seeAccount && hasPermission(permissions, 'iot:unbind'), hasPermission(permissions, 'iot:raw')));
});

adminIotMonitorRoutes.get('/devices/:sn/archive-events', requireAdminPermission('iot:raw'),
  zValidator('param', z.object({ sn })), zValidator('query', z.object({ day: z.string().date() })),
  async (c) => c.json({ events: await monitorArchiveEvents(c.req.valid('param').sn, c.req.valid('query').day) }));

adminIotMonitorRoutes.get('/devices/:sn/messages',
  zValidator('param', z.object({ sn })),
  zValidator('query', z.object({
    mode: z.enum(['live', 'history']).default('history'),
    afterId: packetId.optional(), beforeId: packetId.optional(), beforeAt: instant.optional(),
    from: instant.optional(), to: instant.optional(), limit: z.coerce.number().int().min(1).max(200).default(80),
    direction: z.enum(['up', 'down', 'unknown']).optional(), topic: z.string().max(160).optional(),
    type: z.enum(['morning', 'ota', 'service', 'property', 'other']).optional(),
  })), async (c) => {
    const input = c.req.valid('query');
    const to = input.to ?? new Date().toISOString();
    const from = input.from ?? new Date(Date.parse(to) - 86_400_000).toISOString();
    const period = Date.parse(to) - Date.parse(from);
    if (!Number.isFinite(period) || period < 0 || period > 31 * 86_400_000 || !!input.beforeAt !== !!input.beforeId) {
      throw new MonitorError('invalid_time_window', 400, '请查询 31 天以内的有效时间范围');
    }
    return c.json(await monitorPackets(c.req.valid('param').sn, { ...input, from, to, live: input.mode === 'live' }));
  });

adminIotMonitorRoutes.get('/devices/:sn/messages/:id', requireAdminPermission('iot:raw'),
  zValidator('param', z.object({ sn, id: packetId })), async (c) => {
    const input = c.req.valid('param');
    return c.json(await monitorPacket(input.sn, input.id));
  });

adminIotMonitorRoutes.post('/devices/:sn/unbind', requireAdminPermission('iot:accounts'), requireAdminPermission('iot:unbind'),
  zValidator('param', z.object({ sn })),
  zValidator('json', z.object({ bindingVersion: z.string().regex(/^[a-f0-9]{64}$/), reason: z.string().trim().min(1).max(240) })),
  async (c) => {
    const { bindingVersion, reason } = c.req.valid('json');
    const result = await monitorUnbind(c.req.valid('param').sn, bindingVersion, reason, c.get('adminAuth').sub);
    return c.json({ ok: true, ...result });
  });
