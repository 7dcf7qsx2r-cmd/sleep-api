import { query, withTransaction, type SqlQuery } from '../db/client.js';
import { validateCisServiceCommand } from './iotCommands.js';
import { IotDownlinkError, publishIotDownlink } from './iotDownlink.js';
import { brokerReportingConnection } from './iotConnection.js';

export const DEFAULT_IOT_PRODUCT_KEY = 'xiaomian_mvp';

export const CIS_PRODUCT_KEYS = {
  'CIS-IB': 'cis_ib',
  'CIS-ISWB': 'cis_iswb',
  'CIS-IP': 'cis_ip',
} as const;

export function productKeyForCisModel(model?: string | null): string | null {
  const normalized = normalizeCisModel(model);
  return normalized ? CIS_PRODUCT_KEYS[normalized] : null;
}

export const CIS_MODELS = ['CIS-IB', 'CIS-ISWB', 'CIS-IP'] as const;
export type CisModel = (typeof CIS_MODELS)[number];

export function normalizeCisModel(input?: string | null): CisModel | null {
  if (!input) return null;
  const compact = input.trim().toUpperCase().replace(/\s+/g, '-').replace(/-+/g, '-');
  if (compact === 'CIS-IB' || compact === 'CISIB') return 'CIS-IB';
  if (compact === 'CIS-ISWB' || compact === 'CISISWB') return 'CIS-ISWB';
  if (compact === 'CIS-IP' || compact === 'CISIP') return 'CIS-IP';
  return null;
}

export function normalizeIotSn(input: string): string {
  return input.trim().toUpperCase();
}

export function isValidIotSn(input: string): boolean {
  const sn = normalizeIotSn(input);
  return /^[A-Z0-9][A-Z0-9_-]{5,63}$/.test(sn) && /[0-9]/.test(sn);
}

export class IotBindError extends Error {
  constructor(
    public readonly code:
      | 'invalid_sn'
      | 'invalid_model'
      | 'already_bound'
      | 'not_found'
      | 'not_bound'
      | 'invalid_command'
      | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'IotBindError';
  }
}

export interface IotBinding {
  productKey: string;
  sn: string;
  alias: string | null;
  model: CisModel | null;
  boundAt: string;
  lastSeenAt: string | null;
  online: boolean;
}

export interface IotLatestMessage {
  productKey: string;
  sn: string;
  topic: string;
  raw: unknown;
  receivedAt: string;
  sleepRaw?: unknown;
  sleepReceivedAt?: string;
  configRaw?: unknown;
  configReceivedAt?: string;
}

const ONLINE_MS = 3 * 60 * 1000;

function isOnline(lastSeenAt: Date | null): boolean {
  if (!lastSeenAt) return false;
  return Date.now() - lastSeenAt.getTime() < ONLINE_MS;
}

export async function withIotBindingLock<T>(sn: string, run: (q: SqlQuery) => Promise<T>): Promise<T> {
  return withTransaction(async (q) => {
    await q(`INSERT INTO iot_binding_locks (sn) VALUES ($1) ON CONFLICT (sn) DO NOTHING`, [sn]);
    await q(`SELECT sn FROM iot_binding_locks WHERE sn = $1 FOR UPDATE`, [sn]);
    return run(q);
  });
}

export async function bindIotDevice(input: {
  userId: string;
  sn: string;
  productKey?: string;
  alias?: string;
  model?: string;
}): Promise<IotBinding> {
  const sn = normalizeIotSn(input.sn);
  if (!isValidIotSn(sn)) {
    throw new IotBindError('invalid_sn', '设备 SN 无效，请填写机身序列号');
  }
  let model: CisModel | null = null;
  if (input.model != null && input.model.trim() !== '') {
    model = normalizeCisModel(input.model);
    if (!model) {
      throw new IotBindError('invalid_model', '设备型号无效');
    }
  }
  const alias = input.alias?.trim() || null;
  const binding = await withIotBindingLock(sn, async (q) => {
    const registered = await q<{ product_key: string }>(
      `SELECT product_key FROM iot_devices WHERE sn = $1`,
      [sn],
    );
    const existing = await q<{ user_id: string; product_key: string; model: string | null; bound_at: Date }>(
      `SELECT user_id, product_key, model, bound_at FROM iot_device_bindings WHERE sn = $1 ORDER BY bound_at DESC`,
      [sn],
    );
    // BR #4: MQTT mirrors are for operators. A regular CIS serial-number
    // registration must never confer access to either side of a BR mattress.
    if (input.productKey?.trim().toLowerCase() === 'br_mattress'
      || registered.rows.some((r) => r.product_key === 'br_mattress')
      || existing.rows.some((r) => r.product_key === 'br_mattress')) {
      throw new IotBindError('invalid_model', '请从对应的厂家云设备入口完成归属验证');
    }
    const owner = existing.rows[0]?.user_id;
    if (owner && existing.rows.some((row) => row.user_id !== input.userId)) {
      throw new IotBindError('already_bound', '该设备已绑定其他账号');
    }
    if (!model && existing.rows[0]?.model) {
      model = normalizeCisModel(existing.rows[0].model);
    }
    const productKey = (
      productKeyForCisModel(model)
      || input.productKey?.trim()
      || existing.rows[0]?.product_key
      || registered.rows[0]?.product_key
      || DEFAULT_IOT_PRODUCT_KEY
    );
    const result = await q<{ bound_at: Date; alias: string | null }>(
      `INSERT INTO iot_device_bindings (product_key, sn, user_id, alias, model, bound_at)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, NOW()))
       ON CONFLICT (product_key, sn) DO UPDATE SET
         alias = COALESCE(EXCLUDED.alias, iot_device_bindings.alias),
         model = COALESCE(EXCLUDED.model, iot_device_bindings.model)
       WHERE iot_device_bindings.user_id = EXCLUDED.user_id
       RETURNING bound_at, alias`,
      [productKey, sn, input.userId, alias, model, existing.rows[0]?.bound_at ?? null],
    );
    if (result.rowCount === 0) throw new IotBindError('already_bound', '该设备已绑定其他账号');
    await q(
      `DELETE FROM iot_device_bindings
       WHERE user_id = $1 AND sn = $2 AND product_key <> $3`,
      [input.userId, sn, productKey],
    );
    return { productKey, boundAt: result.rows[0]!.bound_at.toISOString(), alias: result.rows[0]!.alias };
  });

  const listed = await listBoundIotDevices(input.userId);
  const bound = listed.find((d) => d.sn === sn && d.productKey === binding.productKey);
  return bound ?? {
    ...binding,
    sn,
    model,
    lastSeenAt: null,
    online: false,
  };
}

export async function unbindIotDevice(userId: string, sn: string, _productKey?: string): Promise<void> {
  const id = normalizeIotSn(sn);
  const { rowCount } = await withIotBindingLock(id, (q) => q(
    `DELETE FROM iot_device_bindings
     WHERE user_id = $1 AND sn = $2`,
    [userId, id],
  ));
  if (rowCount === 0) {
    throw new IotBindError('not_bound', '未绑定该设备');
  }
}

/** 运营解绑：按序列号删掉账号占用。不删设备登记和历史上报。 */
export async function releaseIotBinding(sn: string): Promise<{
  sn: string;
  removed: number;
  productKeys: string[];
}> {
  const id = normalizeIotSn(sn);
  if (!isValidIotSn(id)) {
    throw new IotBindError('invalid_sn', '设备 SN 无效');
  }
  const { rows } = await withIotBindingLock(id, (q) => q<{ product_key: string }>(
    `DELETE FROM iot_device_bindings
     WHERE sn = $1
     RETURNING product_key`,
    [id],
  ));
  if (rows.length === 0) {
    throw new IotBindError('not_bound', '这台设备当前没有绑定账号');
  }
  return {
    sn: id,
    removed: rows.length,
    productKeys: rows.map((row) => row.product_key),
  };
}

export async function listBoundIotDevices(userId: string): Promise<IotBinding[]> {
  const { rows } = await query<{
    product_key: string;
    sn: string;
    alias: string | null;
    model: string | null;
    bound_at: Date;
    last_seen_at: Date | null;
    property_seen_at: Date | null;
    heartbeat_at: Date | null;
    broker_started_at: Date | null;
    connection_at: Date | null;
    connected: boolean | null;
  }>(
    // 每台设备沿 (sn, received_at) 取最近一条属性/实时报文。
    // 不要对整张 iot_messages 做 GROUP BY，那会并行扫全表。
    `SELECT b.product_key, b.sn, b.alias, b.model, b.bound_at,
            d.last_seen_at,
            p.received_at AS property_seen_at, h.heartbeat_at, h.broker_started_at, s.connection_at, s.connected
     FROM iot_device_bindings b
     LEFT JOIN iot_devices d ON d.sn = b.sn AND d.product_key = b.product_key
     LEFT JOIN iot_monitor_state s ON s.sn = d.sn
     LEFT JOIN iot_monitor_ingest h ON h.id = 1
     LEFT JOIN LATERAL (
       SELECT candidates.received_at
       FROM (
         SELECT m.received_at FROM iot_messages_latest m
         WHERE m.sn = b.sn AND m.product_key = b.product_key AND m.received_at >= b.bound_at
           AND (m.topic LIKE '%/thing/property/post' OR m.topic LIKE '%/up/realtime'
                OR m.topic LIKE '%/thing/event/property/post')
         UNION ALL
         (SELECT m.received_at FROM iot_messages m
         WHERE m.sn = b.sn AND m.product_key = b.product_key AND m.received_at >= b.bound_at
           AND m.received_at >= NOW() - INTERVAL '3 minutes'
           AND (m.topic LIKE '%/thing/property/post' OR m.topic LIKE '%/up/realtime'
                OR m.topic LIKE '%/thing/event/property/post')
         ORDER BY m.received_at DESC LIMIT 1)
       ) candidates
       ORDER BY received_at DESC
       LIMIT 1
     ) p ON true
     WHERE b.user_id = $1 AND b.product_key <> 'br_mattress'
     ORDER BY b.bound_at DESC`,
    [userId],
  );
  return rows.map((r) => {
    const connection = brokerReportingConnection({ heartbeatAt: Number(r.heartbeat_at),
      brokerStartedAt: Number(r.broker_started_at), connectionAt: Number(r.connection_at), connected: r.connected }, Date.now());
    return {
      productKey: r.product_key,
      sn: r.sn,
      alias: r.alias,
      model: normalizeCisModel(r.model),
      boundAt: r.bound_at.toISOString(),
      lastSeenAt: (r.property_seen_at ?? r.last_seen_at)?.toISOString() ?? null,
      online: connection === 'online' || (connection === 'unknown' && isOnline(r.property_seen_at)),
    };
  });
}

export async function requireOwnedIotBinding(userId: string, sn: string, q: typeof query = query) {
  const { rows } = await q<{ user_id: string; bound_at: Date }>(
    `SELECT user_id, bound_at FROM iot_device_bindings WHERE sn = $1 AND product_key <> 'br_mattress'`,
    [sn],
  );
  if (!rows[0] || rows.some((row) => row.user_id !== userId)) {
    throw new IotBindError('not_found', '未绑定该设备');
  }
  // If old data contains duplicate mappings, use the shortest proven interval.
  return { boundAt: new Date(Math.max(...rows.map((row) => row.bound_at.getTime()))) };
}

function iotParams(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)) {
    return obj.params as Record<string, unknown>;
  }
  return obj;
}

function payloadHasSleepReport(raw: unknown): boolean {
  const params = iotParams(raw);
  return params != null && (params.SleepReportNew != null || params.sleepReportNew != null);
}

function payloadHasConfig(raw: unknown): boolean {
  const params = iotParams(raw);
  return params != null && params.characteristic != null;
}

async function getLatestParamRaw(
  sn: string,
  sqlFilter: string,
  boundAt: Date,
): Promise<{ raw: unknown; receivedAt: string } | null> {
  const { rows } = await query<{ raw_json: unknown; received_at: Date }>(
    `SELECT raw_json, received_at
     FROM iot_messages
     WHERE sn = $1 AND product_key <> 'br_mattress' AND received_at >= $2 AND (${sqlFilter})
     ORDER BY received_at DESC
     LIMIT 1`,
    [sn, boundAt],
  );
  const row = rows[0];
  if (!row) return null;
  return { raw: row.raw_json, receivedAt: row.received_at.toISOString() };
}

function getLatestSleepRaw(sn: string, boundAt: Date) {
  return getLatestParamRaw(
    sn,
    `raw_json->'params'->'SleepReportNew' IS NOT NULL
     OR raw_json->'params'->'sleepReportNew' IS NOT NULL`, boundAt,
  );
}

function getLatestConfigRaw(sn: string, boundAt: Date) {
  return getLatestParamRaw(sn, `raw_json->'params'->'characteristic' IS NOT NULL`, boundAt);
}

const REALTIME_TOPIC_FILTER = `(topic LIKE '%/thing/property/post' OR topic LIKE '%/up/realtime')`;

/**
 * 睡眠包、配置包同走 property/post，不能当作在线实时包。
 * 三机实时字段：枕头 deviceStatus，床垫 HR/气囊/电机，撑腰垫 heartData/heatData。
 * 与 App cisPayloadHasRealtime 保持一致。兼容根上直接带 hr 的旧报文。
 */
const REALTIME_BODY = `COALESCE(raw_json->'params', raw_json->'payload', raw_json)`;
const REALTIME_ARRAY_KEYS = [
  'airbagsPerson', 'heartData', 'airbagsPressure', 'motorHeight',
  'motorStatus', 'airbagsMode', 'adaptive', 'snoreStatus', 'heatData',
];
/** HR/hr 不限类型：老 xiaomian_mvp 报文把 hr 直接放在根上且是数字。 */
const REALTIME_SCALAR_KEYS = [
  'HR', 'hr', 'pressureLeft', 'pressureRight', 'sleepMaxPressure',
];
const REALTIME_PAYLOAD_FILTER = `(
  ${REALTIME_BODY}->'deviceStatus' IS NOT NULL
  OR ${REALTIME_ARRAY_KEYS.map((k) => `jsonb_typeof(${REALTIME_BODY}->'${k}') = 'array'`).join('\n  OR ')}
  OR ${REALTIME_SCALAR_KEYS.map((k) => `${REALTIME_BODY}->'${k}' IS NOT NULL`).join('\n  OR ')}
)`;

/**
 * 只在该设备最近若干条属性/实时报文里挑实时包。
 * 直接在整表上按 JSON 过滤并排序会让优化器并行扫全表（实测约 0.7s）。
 * 实时包大约每秒一条，中间夹少量睡眠/配置包，80 条覆盖得住。
 */
const REALTIME_LOOKBACK = 80;

/** 以 iot_messages 流水为准，避免 latest 表未同步时 App 卡在旧物模型。 */
async function getLatestRealtimeRow(sn: string, boundAt: Date): Promise<{
  product_key: string;
  sn: string;
  topic: string;
  raw_json: unknown;
  received_at: Date;
} | null> {
  const { rows } = await query<{
    product_key: string;
    sn: string;
    topic: string;
    raw_json: unknown;
    received_at: Date;
  }>(
    `SELECT product_key, sn, topic, raw_json, received_at
     FROM (
       SELECT product_key, sn, topic, raw_json, received_at
       FROM iot_messages
       WHERE sn = $1 AND product_key <> 'br_mattress' AND received_at >= $2 AND ${REALTIME_TOPIC_FILTER}
       ORDER BY received_at DESC
       LIMIT ${REALTIME_LOOKBACK}
     ) recent
     WHERE ${REALTIME_PAYLOAD_FILTER}
     ORDER BY
       CASE WHEN topic LIKE '%/thing/property/post' THEN 0 ELSE 1 END,
       received_at DESC
     LIMIT 1`,
    [sn, boundAt],
  );
  return rows[0] ?? null;
}

export async function getOwnedIotLatest(
  userId: string,
  sn: string,
  _productKey?: string,
): Promise<IotLatestMessage | null> {
  const id = normalizeIotSn(sn);
  const { boundAt } = await requireOwnedIotBinding(userId, id);
  const row = await getLatestRealtimeRow(id, boundAt);
  if (!row) return null;
  const receivedAt = row.received_at.toISOString();
  const [sleep, config] = await Promise.all([
    payloadHasSleepReport(row.raw_json)
      ? Promise.resolve({ raw: row.raw_json, receivedAt })
      : getLatestSleepRaw(id, boundAt),
    payloadHasConfig(row.raw_json)
      ? Promise.resolve({ raw: row.raw_json, receivedAt })
      : getLatestConfigRaw(id, boundAt),
  ]);
  return {
    productKey: row.product_key,
    sn: row.sn,
    topic: row.topic,
    raw: row.raw_json,
    receivedAt,
    ...(sleep ? { sleepRaw: sleep.raw, sleepReceivedAt: sleep.receivedAt } : {}),
    ...(config ? { configRaw: config.raw, configReceivedAt: config.receivedAt } : {}),
  };
}

export async function listOwnedIotMessages(
  userId: string,
  sn: string,
  _productKey?: string,
  limit = 50,
): Promise<IotLatestMessage[]> {
  const id = normalizeIotSn(sn);
  const { boundAt } = await requireOwnedIotBinding(userId, id);
  const clamped = Math.min(Math.max(Math.floor(limit), 1), 200);
  const { rows } = await query<{
    product_key: string;
    sn: string;
    topic: string;
    raw_json: unknown;
    received_at: Date;
  }>(
    `SELECT product_key, sn, topic, raw_json, received_at
     FROM iot_messages
     WHERE sn = $1 AND product_key <> 'br_mattress' AND received_at >= $3
     ORDER BY received_at DESC
     LIMIT $2`,
    [id, clamped, boundAt],
  );
  return rows.map((row) => ({
    productKey: row.product_key,
    sn: row.sn,
    topic: row.topic,
    raw: row.raw_json,
    receivedAt: row.received_at.toISOString(),
  }));
}

interface OwnedIotCommand {
  userId: string;
  sn: string;
  productKey?: string;
  service: string;
  params: Record<string, unknown>;
}

export async function invokeOwnedIotCommand(input: OwnedIotCommand) {
  const sn = normalizeIotSn(input.sn);
  if (!isValidIotSn(sn)) {
    throw new IotBindError('invalid_sn', '设备 SN 无效');
  }
  const service = input.service.trim();
  if (!service) {
    throw new IotBindError('invalid_command', '缺少服务名');
  }
  const invoke = (q: SqlQuery) => invokeOwnedCommand(q, input, sn, service);
  return service === 'socketStatus' ? withIotBindingLock(sn, invoke) : invoke(query);
}

async function invokeOwnedCommand(q: SqlQuery, input: OwnedIotCommand, sn: string, service: string) {
  const { boundAt } = await requireOwnedIotBinding(input.userId, sn, q);
  if (service === 'socketStatus') {
    const allowed = (process.env.IOT_REPORTING_MANAGED_SNS ?? '').split(',').map(normalizeIotSn);
    const active = allowed.includes(sn) && (await q(
      `SELECT 1 FROM iot_reporting_policies p
       JOIN iot_device_bindings b USING (sn, product_key, user_id, bound_at)
       JOIN iot_devices d USING (sn, product_key)
       WHERE p.sn = $1 AND p.user_id = $2 AND p.bound_at = $3 AND d.status = 'active'`,
      [sn, input.userId, boundAt],
    )).rows.length > 0;
    if (active) throw new IotBindError('invalid_command', '设备正在执行云端监测策略，请在睡眠监测模式中调整');
  }
  const { rows } = await q<{ product_key: string; model: string | null }>(
    `SELECT product_key, model FROM iot_device_bindings
     WHERE sn = $1 AND user_id = $2 AND product_key <> 'br_mattress'
     ORDER BY CASE WHEN product_key IN ('cis_ib', 'cis_iswb', 'cis_ip') THEN 0 ELSE 1 END
     LIMIT 1`,
    [sn, input.userId],
  );
  const binding = rows[0];
  if (!binding) {
    throw new IotBindError('not_found', '未绑定该设备');
  }
  const fromModel = productKeyForCisModel(binding.model);
  const fromInput = input.productKey === 'cis_ib' || input.productKey === 'cis_iswb' || input.productKey === 'cis_ip'
    ? input.productKey
    : null;
  if (fromInput && fromModel && fromInput !== fromModel) {
    throw new IotBindError('invalid_command', '设备型号不匹配');
  }
  const productKey = fromModel || fromInput || binding.product_key;
  const validated = validateCisServiceCommand(productKey, service, input.params);
  if (!validated.ok) {
    throw new IotBindError('invalid_command', validated.message);
  }
  try {
    const published = await publishIotDownlink({
      productKey,
      sn,
      payload: validated.payload,
    });
    return { topic: published.topic, service, payload: validated.payload };
  } catch (err) {
    if (err instanceof IotDownlinkError) {
      throw new IotBindError(err.code === 'unavailable' ? 'unavailable' : 'invalid_command', err.message);
    }
    throw err;
  }
}
