import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { config } from '../config.js';
import { requireAuth, type AuthVariables } from '../middleware/auth.js';
import {
  findRadarBinding,
  getLatestRealtime,
  getSleepReport,
  ingestRadarRealtime,
  ingestRadarReports,
  listOwnedRadarDevices,
  listSleepReports,
  type RadarRealtimeInput,
  type RadarReportInput,
  type RadarVendorType,
} from '../services/radar.js';
import { forwardRadarUploads, identifyRadarUploads } from '../services/radarMqtt.js';
import { brUserRoutes } from './brBinding.js';

export const radarRoutes = new Hono<{ Variables: AuthVariables }>();
radarRoutes.route('/bind', brUserRoutes);

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 厂商推送一般只能配一个 URL，无法加请求头：密钥可放 Bearer、?token= 或路径 /datapost/:token */
export function radarPushTokenOk(
  secret: string,
  input: { authorization?: string | null; queryToken?: string | null; pathToken?: string | null },
): boolean {
  if (!secret.trim()) return false;
  const bearer = input.authorization?.startsWith('Bearer ') ? input.authorization.slice(7) : null;
  return [bearer, input.queryToken, input.pathToken].some((t) => !!t && safeEqual(t, secret));
}

async function requireRadarPushAuth(c: Context, next: Next) {
  const ok = radarPushTokenOk(config.radarPushSecret, {
    authorization: c.req.header('Authorization'),
    queryToken: c.req.query('token'),
    pathToken: c.req.param('token'),
  });
  if (ok) {
    await next();
    return;
  }
  return c.json({ ret: 1, msg: 'unauthorized' }, 401);
}

type RadarContext = Context<{ Variables: AuthVariables }>;

function bindingForRequest(c: RadarContext) {
  c.header('Cache-Control', 'no-store');
  const auth = c.get('auth');
  const radar = c.req.query('radar') ?? '1';
  const mac = c.req.query('mac') ?? '';
  if (auth.type !== 'user' || !/^[12]$/.test(radar)) return null;
  return findRadarBinding(auth.sub, mac, Number(radar));
}

// BR #4: an operator or owner may revoke and reassign the side while the
// report query is running. Only return a result from the original grant.
async function sameGrant(c: RadarContext, previous: Date): Promise<boolean> {
  const current = await bindingForRequest(c);
  return current?.bound_at.getTime() === previous.getTime();
}

function callbackSide(value: unknown): 1 | 2 | null {
  if (value == null || value === 1 || value === '1') return 1;
  if (value === 2 || value === '2') return 2;
  return null;
}

function mapRealtimeItem(raw: Record<string, unknown>): RadarRealtimeInput | null {
  const mac = typeof raw.mac === 'string' ? raw.mac : '';
  const radarNumber = callbackSide(raw.radarNumber);
  if (!mac || radarNumber == null) return null;
  return {
    mac,
    radarNumber,
    heartRate: typeof raw.heartRate === 'number' ? raw.heartRate : undefined,
    respiratoryRate: typeof raw.respiratoryRate === 'number' ? raw.respiratoryRate : undefined,
    isbed: typeof raw.isbed === 'number' ? raw.isbed : undefined,
    signal: typeof raw.signal === 'number' ? raw.signal : undefined,
    alarmType: typeof raw.alarmType === 'number' ? raw.alarmType : undefined,
    online: typeof raw.online === 'number' ? raw.online : undefined,
    timeStamp: typeof raw.timeStamp === 'string' ? raw.timeStamp : undefined,
    raw,
  };
}

function mapReportItem(raw: Record<string, unknown>): RadarReportInput | null {
  const mac = typeof raw.mac === 'string' ? raw.mac : '';
  const sleep_id = typeof raw.sleep_id === 'string' ? raw.sleep_id : '';
  const radarNumber = callbackSide(raw.radar_number);
  if (!mac || !sleep_id || radarNumber == null) return null;
  return {
    sleep_id,
    mac,
    radar_number: radarNumber,
    inbed_time: typeof raw.inbed_time === 'number' ? raw.inbed_time : undefined,
    outbed_time: typeof raw.outbed_time === 'number' ? raw.outbed_time : undefined,
    deep_sleeptime: typeof raw.deep_sleeptime === 'number' ? raw.deep_sleeptime : undefined,
    light_sleeptime: typeof raw.light_sleeptime === 'number' ? raw.light_sleeptime : undefined,
    rem_time: typeof raw.rem_time === 'number' ? raw.rem_time : undefined,
    wake_time: typeof raw.wake_time === 'number' ? raw.wake_time : undefined,
    sleep_score: typeof raw.sleep_score === 'number' ? raw.sleep_score : undefined,
    sdate: typeof raw.sdate === 'string' ? raw.sdate : undefined,
    edate: typeof raw.edate === 'string' ? raw.edate : undefined,
    assess_result: raw.assess_result,
    datelist: raw.datelist,
    heartlist: raw.heartlist,
    resplist: raw.resplist,
    raw,
  };
}

/** 厂商推送实时数据 */
async function handleDatapost(c: Context, deviceType: RadarVendorType = 'unknown') {
  // BR #4: stamp the request before parsing or awaiting identity resolution.
  const receivedAt = new Date();
  const body = await c.req.json().catch(() => null);
  if (!Array.isArray(body)) {
    return c.json({ ret: 1, msg: 'payload must be array' }, 400);
  }

  const items = body
    .filter((x): x is Record<string, unknown> => x && typeof x === 'object')
    .map(mapRealtimeItem)
    .filter((x): x is RadarRealtimeInput => x !== null);

  const accepted = await ingestRadarRealtime(await identifyRadarUploads(items, deviceType), receivedAt);
  const mqtt = await forwardRadarUploads('realtime', accepted);
  console.log(`[radar] datapost stored=${accepted.length} mqtt=${mqtt}`);
  return c.json({ ret: 0, msg: 'ok', stored: accepted.length });
}

/** 厂商推送睡眠报告 */
async function handleReportpost(c: Context, deviceType: RadarVendorType = 'unknown') {
  // BR #4: parsing a batch and resolving its devices can span a transfer.
  const receivedAt = new Date();
  const body = await c.req.json().catch(() => null);
  if (!Array.isArray(body)) {
    return c.json({ ret: 1, msg: 'payload must be array' }, 400);
  }

  const items = body
    .filter((x): x is Record<string, unknown> => x && typeof x === 'object')
    .map(mapReportItem)
    .filter((x): x is RadarReportInput => x !== null);

  const accepted = await ingestRadarReports(await identifyRadarUploads(items, deviceType), receivedAt);
  const mqtt = await forwardRadarUploads('sleep_report', accepted);
  console.log(`[radar] reportpost stored=${accepted.length} mqtt=${mqtt}`);
  return c.json({ ret: 0, msg: 'ok', stored: accepted.length });
}

radarRoutes.post('/datapost', requireRadarPushAuth, (c) => handleDatapost(c));
radarRoutes.post('/datapost/:token', requireRadarPushAuth, (c) => handleDatapost(c));
radarRoutes.post('/reportpost', requireRadarPushAuth, (c) => handleReportpost(c));
radarRoutes.post('/reportpost/:token', requireRadarPushAuth, (c) => handleReportpost(c));

/** A product claim is trusted only on a route with its own distinct credential (constraint #7). */
function vendorPush(kind: Exclude<RadarVendorType, 'unknown'>, handler: typeof handleDatapost) {
  return async (c: Context) => {
    const secret = config.radarVendorPushSecrets[kind];
    const other = config.radarVendorPushSecrets[kind === 'radar' ? 'thin_mattress' : 'radar'];
    if (safeEqual(secret, config.radarPushSecret) || safeEqual(secret, other) ||
        !radarPushTokenOk(secret, {
          authorization: c.req.header('Authorization'),
          queryToken: c.req.query('token'),
          pathToken: c.req.param('token'),
        })) return c.json({ ret: 1, msg: 'unauthorized' }, 401);
    return handler(c, kind);
  };
}

for (const [slug, kind] of [['radar', 'radar'], ['thin-mattress', 'thin_mattress']] as const) {
  radarRoutes.post(`/vendor/${slug}/datapost`, vendorPush(kind, handleDatapost));
  radarRoutes.post(`/vendor/${slug}/datapost/:token`, vendorPush(kind, handleDatapost));
  radarRoutes.post(`/vendor/${slug}/reportpost`, vendorPush(kind, handleReportpost));
  radarRoutes.post(`/vendor/${slug}/reportpost/:token`, vendorPush(kind, handleReportpost));
}

/** App 查询最新实时数据（?radar=2 取双雷达设备的另一侧） */
radarRoutes.get('/latest', requireAuth, async (c) => {
  const binding = await bindingForRequest(c);
  if (!binding) return c.json({ error: 'not_bound' }, 404);
  const data = await getLatestRealtime(binding.mac, binding.radar_number, binding.bound_at);
  if (!data) return c.json({ error: 'no data' }, 404);
  if (!await sameGrant(c, binding.bound_at)) return c.json({ error: 'not_bound' }, 404);
  return c.json(data);
});

/** App 查询多日睡眠报告（趋势） */
radarRoutes.get('/reports', requireAuth, async (c) => {
  const binding = await bindingForRequest(c);
  if (!binding) return c.json({ error: 'not_bound' }, 404);
  const daysRaw = c.req.query('days') ?? '7';
  const days = Number(daysRaw);
  const reports = await listSleepReports(
    binding.mac,
    Number.isInteger(days) ? days : 7,
    binding.radar_number,
    binding.bound_at,
  );
  if (!await sameGrant(c, binding.bound_at)) return c.json({ error: 'not_bound' }, 404);
  return c.json({ reports });
});

/** App 查询睡眠报告 */
radarRoutes.get('/report', requireAuth, async (c) => {
  const binding = await bindingForRequest(c);
  if (!binding) return c.json({ error: 'not_bound' }, 404);
  const date = c.req.query('date');
  if (date != null) {
    const instant = Date.parse(`${date}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== date) {
      return c.json({ error: 'invalid_date' }, 400);
    }
  }
  const report = await getSleepReport(binding.mac, date, binding.radar_number, binding.bound_at);
  if (!report) return c.json({ error: 'no report' }, 404);
  if (!await sameGrant(c, binding.bound_at)) return c.json({ error: 'not_bound' }, 404);
  return c.json(report);
});

/** App 扫描：列出后端已收到数据的雷达 MAC */
radarRoutes.get('/my-devices', requireAuth, async (c) => {
  c.header('Cache-Control', 'no-store');
  const auth = c.get('auth');
  if (auth.type !== 'user') return c.json({ error: 'guest_not_allowed' }, 403);
  const devices = await listOwnedRadarDevices(auth.sub);
  return c.json(devices);
});
