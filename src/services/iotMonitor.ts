import { createHash, randomUUID } from 'node:crypto';
import { query } from '../db/client.js';
import { writeAdminAuditLog } from '../modules/admin/audit.js';
import { withIotBindingLock } from './iot.js';
import { IOT_WATCH_PRODUCT_LABEL, shortTopic } from './iotWatch.js';
import { brokerReportingConnection } from './iotConnection.js';
import { iotRawRetentionDays } from './iotRawRetention.js';
import { listIotArchivedEvents, listIotDayArchives } from './iotTelemetryArchive.js';

const DAY = 86_400_000;
const SHANGHAI_OFFSET = 8 * 3_600_000;
const SNAPSHOT_TTL = 5 * 60_000;
const OCCUPANCY_PRODUCTS = new Set(['cis_ip', 'cis_ib', 'cis_iswb', 'br_mattress']);
export type Scope = 'formal' | 'test' | 'retired' | 'reconcile';
export type Metric = 'all' | 'online' | 'active' | 'bound' | 'used' | 'covered';
export type Direction = 'up' | 'down' | 'unknown';
type Online = 'online' | 'offline' | 'never' | 'unknown';
type Usage = 'occupied' | 'idle' | 'unknown' | 'unsupported';

interface InventoryRow {
  sn: string;
  product_key: string;
  product_name: string | null;
  status: string;
  is_test: boolean;
  created_at: Date | null;
  last_upstream_at: Date | null;
  first_connected_at: Date | null;
  connection_at: Date | null;
  connected: boolean | null;
  occupancy: Usage | null;
  occupancy_at: Date | null;
  occupancy_observed_at: Date | null;
  alias: string | null;
  model: string | null;
  user_id: string | null;
  bound_at: Date | null;
  binding_count: number | null;
  binding_rows: BindingRow[] | null;
  username: string | null;
  nickname: string | null;
  phone: string | null;
  wechat_openid: string | null;
  wechat_unionid: string | null;
  last_used_at: Date | null;
  heartbeat_at: Date | null;
  continuous_since: Date | null;
  broker_started_at: Date | null;
  vendor_type: 'unknown' | 'radar' | 'thin_mattress' | null;
  vendor_at: Date | null;
  vendor_online: number | null;
  vendor_occupancy: Usage | null;
  vendor_occupancy_at: Date | null;
  report_mode: string | null;
  report_target: string | null;
  report_observed: string | null;
  report_observed_at: Date | null;
  report_state: string | null;
  report_connection_at: Date | null;
}

const ISO = (value: Date | null | undefined) => value?.toISOString() ?? null;
const productGroup = (row: InventoryRow) => row.product_key !== 'br_mattress' ? row.product_key
  : row.vendor_type === 'radar' ? 'vendor_radar' : row.vendor_type === 'thin_mattress' ? 'vendor_thin_mattress' : 'vendor_unclassified';
const vendorLabels: Record<string, string> = { vendor_radar: '小眠生物雷达', vendor_thin_mattress: '小眠智能床垫-薄',
  vendor_unclassified: '厂家云设备（型号待确认）' };
const productName = (row: InventoryRow) => vendorLabels[productGroup(row)]
  ?? IOT_WATCH_PRODUCT_LABEL[row.product_key] ?? (row.product_name || row.product_key);
const matchesProduct = (row: InventoryRow, filter: string) => filter === row.product_key || filter === productGroup(row);
function maskPhone(value: string | null) {
  return value ? value.replace(/\d(?=(?:\D*\d){4})/g, '*') : null;
}

async function readInventory(asOf: Date, scope: Scope, sn?: string) {
  const inventory = scope === 'reconcile'
    ? `SELECT DISTINCT ON (orphan.sn) orphan.sn, orphan.product_key, 'reconcile' AS status,
         FALSE AS is_test, NULL::timestamptz AS created_at
       FROM (
         SELECT sn, product_key, bound_at AS at FROM iot_device_bindings WHERE ($2::text IS NULL OR sn = $2)
         UNION ALL
         SELECT sn, product_key, received_at AS at FROM iot_messages_latest WHERE ($2::text IS NULL OR sn = $2)
       ) orphan
       WHERE NOT EXISTS (SELECT 1 FROM iot_devices d WHERE d.sn = orphan.sn)
       ORDER BY orphan.sn, orphan.at DESC, orphan.product_key`
    : `SELECT sn, product_key, status, is_test, created_at FROM iot_devices
       WHERE ($2::text IS NULL OR sn = $2)
       ${sn ? '' : scope === 'retired' ? "AND status <> 'active'" : `AND status = 'active' AND is_test = ${scope === 'test'}`}`;
  return (await query<InventoryRow>(
    `WITH inventory AS (${inventory})
     SELECT d.*, p.name AS product_name,
       GREATEST(s.last_upstream_at, legacy.last_upstream_at) AS last_upstream_at,
       s.first_connected_at, s.connection_at, s.connected, s.occupancy, s.occupancy_at, s.occupancy_observed_at,
       b.alias, b.model, b.user_id, b.bound_at, b.binding_count,
       ${sn ? `(SELECT jsonb_agg(jsonb_build_array(product_key, user_id::text, bound_at::text) ORDER BY product_key)
           FROM iot_device_bindings WHERE sn = d.sn)` : 'NULL'} AS binding_rows,
       u.username, u.phone, u.wechat_openid, u.wechat_unionid,
       profile.nickname, used.last_used_at, h.heartbeat_at, h.continuous_since, h.broker_started_at,
       vi.device_type AS vendor_type, v.vendor_at, v.vendor_online, v.vendor_occupancy, v.vendor_occupancy_at,
       rp.mode AS report_mode, rp.target AS report_target, rp.observed AS report_observed,
       rp.observed_at AS report_observed_at, rp.state AS report_state, rp.last_connection_at AS report_connection_at
     FROM inventory d
     LEFT JOIN iot_products p ON p.product_key = d.product_key
     LEFT JOIN iot_monitor_state s ON s.sn = d.sn
     LEFT JOIN iot_monitor_ingest h ON h.id = 1
     LEFT JOIN LATERAL (
       SELECT user_id, alias, model, bound_at, COUNT(*) OVER ()::int AS binding_count
       FROM iot_device_bindings WHERE sn = d.sn
       ORDER BY bound_at DESC, product_key LIMIT 1
     ) b ON TRUE
     LEFT JOIN iot_reporting_policies rp ON rp.sn = d.sn AND rp.product_key = d.product_key
       AND rp.user_id = b.user_id AND rp.bound_at = b.bound_at AND b.binding_count = 1
     LEFT JOIN radar_vendor_identity vi ON d.product_key = 'br_mattress' AND vi.iot_sn = d.sn
     LEFT JOIN LATERAL (
       SELECT MAX(time_stamp) FILTER (WHERE fresh) AS vendor_at,
         CASE WHEN bool_or(fresh AND online IN (1, 2)) THEN 1
              WHEN bool_and(COALESCE(fresh AND online = 0, false)) THEN 0 END AS vendor_online,
         CASE WHEN bool_or(fresh AND isbed = 1) THEN 'occupied'
              WHEN bool_and(COALESCE(fresh AND isbed = 0, false)) THEN 'idle' END AS vendor_occupancy,
         MAX(time_stamp) FILTER (WHERE fresh AND isbed IN (0, 1)) AS vendor_occupancy_at
       FROM (
         SELECT r.*, r.time_stamp BETWEEN $1::timestamptz - INTERVAL '180 seconds' AND $1::timestamptz AS fresh
         FROM radar_realtime_latest r WHERE r.mac = vi.mac
       ) vendor_sides
     ) v ON TRUE
     LEFT JOIN users u ON u.id = b.user_id AND u.deleted_at IS NULL
     LEFT JOIN user_profiles profile ON profile.user_id = u.id
     LEFT JOIN LATERAL (
       SELECT MAX(l.received_at) AS last_upstream_at
       FROM iot_messages_latest l WHERE s.last_upstream_at IS NULL
         AND l.sn = d.sn AND l.product_key = d.product_key AND l.received_at <= $1
         AND iot_monitor_direction(l.topic) = 'up' AND jsonb_typeof(l.raw_json) = 'object'
     ) legacy ON TRUE
     LEFT JOIN LATERAL (
       SELECT MAX(last_used_at) AS last_used_at FROM iot_monitor_usage_days
       WHERE sn = d.sn AND day >= (($1::timestamptz - INTERVAL '7 days') AT TIME ZONE 'Asia/Shanghai')::date
         AND last_used_at <= $1
     ) used ON TRUE
     ORDER BY last_upstream_at DESC NULLS LAST, d.sn`,
    [asOf.toISOString(), sn ?? null],
  )).rows;
}

function shape(row: InventoryRow, now: number, seeAccount: boolean) {
  const healthy = Number(row.heartbeat_at) >= now - 20_000;
  const hadUpstream = row.last_upstream_at != null;
  const fallback: Online = hadUpstream && Number(row.last_upstream_at) >= now - 180_000
    ? (healthy ? 'online' : 'unknown')
    : healthy ? (hadUpstream ? 'offline' : 'never') : 'unknown';
  const vendor = row.product_key === 'br_mattress';
  const connection = vendor ? (row.vendor_online === 1 ? 'online' : row.vendor_online === 0 ? 'offline' : 'unknown')
    : brokerReportingConnection({ heartbeatAt: Number(row.heartbeat_at), brokerStartedAt: Number(row.broker_started_at),
        connectionAt: Number(row.connection_at), connected: row.connected }, now);
  const online: Online = connection !== 'unknown' ? connection : vendor ? 'unknown' : fallback;
  const brokerConnected = vendor || connection === 'unknown' ? null : connection === 'online';
  const usageAt = vendor ? row.vendor_occupancy_at : row.occupancy_at;
  const occupancy = vendor ? row.vendor_occupancy : row.occupancy;
  const supportsUsage = OCCUPANCY_PRODUCTS.has(row.product_key);
  const usage: Usage = !supportsUsage ? 'unsupported' : (vendor ? connection !== 'offline' : online === 'online') &&
    Number(usageAt) >= now - 90_000 ? (occupancy ?? 'unknown') : 'unknown';
  const reportFresh = connection !== 'offline' && Number(row.report_observed_at) >= now -
    (row.report_observed === 'high' ? 10_000 : 90_000);
  const cutoff = now - 7 * DAY;
  const bound = row.user_id != null;
  const coverage = healthy && supportsUsage && bound && row.binding_count === 1 && row.username !== null &&
    row.occupancy_observed_at !== null && row.created_at !== null &&
    Number(row.continuous_since ?? Infinity) <= cutoff && Number(row.occupancy_observed_at) <= cutoff &&
    Number(row.created_at) <= cutoff && Number(row.bound_at) <= cutoff;
  return {
    sn: row.sn, productKey: row.product_key, productGroup: productGroup(row), productName: productName(row), alias: row.alias, model: row.model,
    scope: row.status === 'reconcile' ? 'reconcile' : row.status !== 'active' ? 'retired' : row.is_test ? 'test' : 'formal',
    status: row.status, createdAt: ISO(row.created_at), firstConnectedAt: ISO(row.first_connected_at),
    lastUpstreamAt: ISO(row.last_upstream_at), brokerConnected, online, usage, usageAt: ISO(usageAt),
    transport: vendor ? 'vendor_http' : 'mqtt',
    connection,
    dataFresh: vendor ? row.vendor_at != null : hadUpstream && Number(row.last_upstream_at) >= now - 180_000,
    reporting: row.report_mode ? { mode: row.report_mode, target: row.report_target,
      observed: reportFresh ? row.report_observed : 'unknown', observedAt: ISO(row.report_observed_at),
      state: row.report_state === 'verified' && (!reportFresh || connection !== 'online'
        || Number(row.report_connection_at) !== Number(row.connection_at)) ? 'pending' : row.report_state } : null,
    supportsUsage, coverage, used: coverage && Number(row.last_used_at) >= cutoff, bound,
    bindingCount: row.binding_count ?? 0, boundAt: ISO(row.bound_at),
    account: seeAccount && bound ? {
      userId: row.user_id, name: row.nickname || row.username, phone: maskPhone(row.phone),
    } : null,
  };
}

type Snapshot = { asOf: Date; scope: Scope; rows: InventoryRow[]; continuousSince: Date | null; healthy: boolean };
const snapshots = new Map<string, Snapshot>();
const latestByScope = new Map<Scope, string>();
const buildingSnapshots = new Map<Scope, Promise<{ id: string; value: Snapshot }>>();
let snapshotGeneration = 0;

async function freshSnapshot(scope: Scope) {
  const asOf = new Date();
  const previousId = latestByScope.get(scope);
  const previous = previousId && snapshots.get(previousId);
  if (previous && Date.now() - Number(previous.asOf) < 15_000) return { id: previousId, value: previous };
  const pending = buildingSnapshots.get(scope);
  if (pending) return pending;
  const generation = snapshotGeneration;
  const load = (async () => {
    const [rows, { rows: [health] }] = await Promise.all([
      readInventory(asOf, scope),
      query<{ heartbeat_at: Date; continuous_since: Date }>('SELECT heartbeat_at, continuous_since FROM iot_monitor_ingest WHERE id = 1'),
    ]);
    const id = randomUUID();
    const value = {
      asOf, scope, rows, continuousSince: health?.continuous_since ?? null,
      healthy: !!health && Number(health.heartbeat_at) >= Number(asOf) - 20_000,
    };
    for (const [key, item] of snapshots) {
      if (Date.now() - Number(item.asOf) >= SNAPSHOT_TTL) snapshots.delete(key);
    }
    if (snapshots.size >= 32) snapshots.delete(snapshots.keys().next().value!);
    snapshots.set(id, value);
    if (generation === snapshotGeneration) latestByScope.set(scope, id);
    return { id, value };
  })();
  buildingSnapshots.set(scope, load);
  try { return await load; } finally {
    if (buildingSnapshots.get(scope) === load) buildingSnapshots.delete(scope);
  }
}

class MonitorError extends Error {
  constructor(readonly code: string, readonly status: 400 | 404 | 409, message: string) { super(message); }
}
export { MonitorError };

function fitsMetric(row: ReturnType<typeof shape>, metric: Metric) {
  switch (metric) {
    case 'online': return row.online === 'online';
    case 'active': return row.usage === 'occupied';
    case 'bound': return row.bound;
    case 'used': return row.used;
    case 'covered': return row.coverage;
    default: return true;
  }
}

function counts(rows: ReturnType<typeof shape>[]) {
  const online = rows.filter((row) => row.online === 'online').length;
  const active = rows.filter((row) => row.usage === 'occupied').length;
  const bound = rows.filter((row) => row.bound).length;
  const coverage = rows.filter((row) => row.coverage).length;
  const used = rows.filter((row) => row.used).length;
  return { total: rows.length, online, active, bound, coverage, used,
    usageRate: coverage ? used / coverage : null, onlineRate: rows.length ? online / rows.length : null };
}

function shanghaiDate(ms: number) {
  return new Date(ms + SHANGHAI_OFFSET).toISOString().slice(0, 10);
}

async function readStorage() {
  const result = await query<{ raw_bytes: string; database_bytes: string }>(
    `SELECT pg_total_relation_size('iot_messages'::regclass)::text AS raw_bytes,
            pg_database_size(current_database())::text AS database_bytes`,
  ).catch(() => null);
  const item = result?.rows[0];
  return { rawBytes: item ? Number(item.raw_bytes) : null, databaseBytes: item ? Number(item.database_bytes) : null,
    rawRetentionDays: iotRawRetentionDays() };
}

export async function monitorOverview(scope: Scope, days: 7 | 30, productKey?: string) {
  const { id, value } = await freshSnapshot(scope);
  const rows = value.rows.filter((row) => !productKey || matchesProduct(row, productKey));
  const now = Number(value.asOf);
  const devices = rows.map((row) => shape(row, now, false));
  const byProduct = new Map<string, typeof devices>();
  for (const row of devices) {
    const items = byProduct.get(row.productGroup) ?? [];
    items.push(row);
    byProduct.set(row.productGroup, items);
  }
  const firstDay = shanghaiDate(now - (days - 1) * DAY);
  const lastDay = shanghaiDate(now);
  const [{ rows: history }, storage] = await Promise.all([query<{ day: string; used: number }>(
    `SELECT day::text, COUNT(*)::int AS used FROM iot_monitor_usage_days
     WHERE day BETWEEN $1::date AND $2::date AND sn = ANY($3::text[]) AND last_used_at <= $4
     GROUP BY day`,
    [firstDay, lastDay, devices.map((row) => row.sn), value.asOf.toISOString()],
  ), readStorage()]);
  const usageByDay = new Map(history.map((row) => [row.day, row.used]));
  const trend = Array.from({ length: days }, (_, index) => {
    const day = shanghaiDate(now - (days - 1 - index) * DAY);
    const covered = value.healthy && value.continuousSince != null &&
      Number(value.continuousSince) <= Date.parse(day + 'T00:00:00+08:00');
    return { day, used: covered ? usageByDay.get(day) ?? 0 : null, partial: day === lastDay };
  });
  return { snapshot: id, asOf: value.asOf.toISOString(), healthy: value.healthy,
    continuousSince: ISO(value.continuousSince), ...counts(devices), trend, storage,
    reportingFailures: devices.filter((device) => device.reporting?.state === 'failed').length,
    productOptions: [...new Map(value.rows.map((row) => [productGroup(row), productName(row)]))].map(([productKey, name]) => ({ productKey, name })),
    products: [...byProduct].map(([key, items]) => ({ productKey: key, name: items[0]!.productName, ...counts(items) }))
      .sort((a, b) => b.total - a.total || a.productKey.localeCompare(b.productKey)) };
}

export async function monitorList(input: {
  scope: Scope; snapshot?: string; productKey?: string; metric: Metric; search?: string;
  cursor?: string; limit: number; seeAccount: boolean;
}) {
  const result = input.snapshot ? { id: input.snapshot, value: snapshots.get(input.snapshot) } : await freshSnapshot(input.scope);
  if (!result.value || result.value.scope !== input.scope || Date.now() - Number(result.value.asOf) >= SNAPSHOT_TTL) {
    throw new MonitorError('snapshot_expired', 409, '统计快照已过期，请刷新列表');
  }
  const search = input.search?.trim().toLowerCase() ?? '';
  const matching = result.value.rows.filter((row) => {
    if (input.productKey && !matchesProduct(row, input.productKey)) return false;
    if (!search) return true;
    const fields = [row.sn, row.alias, row.model, row.product_key, productName(row)];
    if (input.seeAccount) fields.push(row.username, row.nickname, row.phone, row.wechat_openid, row.wechat_unionid);
    return fields.some((field) => field?.toLowerCase().includes(search));
  }).map((row) => shape(row, Number(result.value!.asOf), input.seeAccount)).filter((row) => fitsMetric(row, input.metric));
  if (search) matching.sort((a, b) => Number(b.sn.toLowerCase() === search) - Number(a.sn.toLowerCase() === search));
  const previous = input.cursor ? matching.findIndex((row) => row.sn === input.cursor) : -1;
  if (input.cursor && previous < 0) throw new MonitorError('invalid_cursor', 400, '设备游标已失效');
  const items = matching.slice(previous + 1, previous + 1 + input.limit);
  return { items, total: matching.length, snapshot: result.id, asOf: result.value.asOf.toISOString(),
    healthy: result.value.healthy, nextCursor: previous + 1 + items.length < matching.length ? items.at(-1)?.sn ?? null : null,
    products: [...new Map(result.value.rows.map((row) => [productGroup(row), productName(row)]))].map(([productKey, name]) => ({ productKey, name })) };
}

type BindingRow = [productKey: string, userId: string, boundAt: string];
const BINDING_QUERY = `SELECT jsonb_build_array(product_key, user_id::text, bound_at::text) AS version
  FROM iot_device_bindings WHERE sn = $1 ORDER BY product_key`;
function bindingVersion(rows: BindingRow[]) {
  return rows.length ? createHash('sha256').update(JSON.stringify(rows)).digest('hex') : null;
}

export async function monitorDevice(sn: string, seeAccount: boolean, canUnbind: boolean, canReadEvents = false) {
  const now = new Date();
  const [row] = await readInventory(now, 'formal', sn);
  const device = row ?? (await readInventory(now, 'reconcile', sn))[0];
  if (!device) throw new MonitorError('device_not_found', 404, '找不到该设备');
  const [earliest, history, firmware, archivedDays, archivedEvents] = await Promise.all([
    query<{ received_at: Date }>(`SELECT received_at FROM iot_messages
      WHERE sn = $1 AND iot_monitor_direction(topic) = 'up' ORDER BY received_at, id LIMIT 1`, [sn]),
    query<{ created_at: Date; username: string | null; reason: string | null }>(
      `SELECT l.created_at, a.username, l.after_json->>'reason' AS reason
       FROM admin_audit_logs l LEFT JOIN admin_users a ON a.id = l.admin_user_id
       WHERE l.resource_type = 'iot_device' AND l.resource_id = $1 AND l.action = 'iot.unbind'
       ORDER BY l.created_at DESC LIMIT 20`, [sn]),
    query<{ version: string }>(
      `SELECT COALESCE(raw_json->'params'->>'firmwareVer', raw_json->>'firmwareVer',
                      raw_json->'params'->>'softwareVersion', raw_json->>'softwareVersion') AS version
       FROM iot_messages_latest WHERE sn = $1 AND product_key = $2 AND iot_monitor_direction(topic) = 'up'
         AND COALESCE(raw_json->'params'->>'firmwareVer', raw_json->>'firmwareVer',
                      raw_json->'params'->>'softwareVersion', raw_json->>'softwareVersion') IS NOT NULL
       ORDER BY received_at DESC LIMIT 1`, [sn, device.product_key]),
    listIotDayArchives(sn, device.product_key),
    canReadEvents ? listIotArchivedEvents(sn, device.product_key) : Promise.resolve([]),
  ]);
  return { ...shape(device, Number(now), seeAccount), archivedDays, archivedEvents, earliestReportAt: ISO(earliest.rows[0]?.received_at),
    firmwareVersion: firmware.rows[0]?.version.slice(0, 80) ?? null,
    bindingVersion: canUnbind && device.binding_rows ? bindingVersion(device.binding_rows) : null,
    audit: history.rows.map((event) => ({ at: ISO(event.created_at), operator: canUnbind ? event.username : null,
      reason: canUnbind ? event.reason : null })) };
}

export async function monitorArchiveEvents(sn: string, day: string) {
  const [registered] = await readInventory(new Date(), 'formal', sn);
  const device = registered ?? (await readInventory(new Date(), 'reconcile', sn))[0];
  if (!device) throw new MonitorError('device_not_found', 404, '找不到该设备');
  return listIotArchivedEvents(sn, device.product_key, day);
}

export async function monitorUnbind(sn: string, expectedVersion: string, reason: string, adminUserId: string, ip?: string) {
  const result = await withIotBindingLock(sn, async (q) => {
    const current = (await q<{ version: BindingRow }>(BINDING_QUERY, [sn])).rows.map((row) => row.version);
    if (!current.length) {
      const { rows: [prior] } = await q<{ removed: number }>(
        `SELECT (after_json->>'removed')::int AS removed FROM admin_audit_logs
         WHERE resource_type = 'iot_device' AND resource_id = $1 AND action = 'iot.unbind'
           AND after_json->>'bindingVersion' = $2 AND admin_user_id = $3 LIMIT 1`, [sn, expectedVersion, adminUserId],
      );
      if (prior) return { removed: prior.removed, repeated: true };
    }
    if (bindingVersion(current) !== expectedVersion || new Set(current.map((row) => row[1])).size !== 1) {
      throw new MonitorError('binding_changed', 409, '设备绑定已变化或存在冲突，请刷新后核对');
    }
    const { rowCount } = await q('DELETE FROM iot_device_bindings WHERE sn = $1', [sn]);
    const removed = rowCount ?? 0;
    await writeAdminAuditLog({
      adminUserId, action: 'iot.unbind', resourceType: 'iot_device', resourceId: sn,
      before: current, after: { bindingVersion: expectedVersion, removed, reason }, ip,
    }, q);
    return { removed, repeated: false };
  });
  latestByScope.clear();
  snapshotGeneration += 1;
  buildingSnapshots.clear();
  return result;
}

interface PacketRow { id: string; received_at: Date; cursor_at: string; topic: string; direction: Direction; raw_json: unknown; product_key: string }
const PACKET_SELECT = `SELECT id::text, received_at,
  to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at, topic,
  iot_monitor_direction(topic) AS direction, raw_json, product_key FROM iot_messages`;
const MORNING_COMMANDS = ['setTimeRange', 'setRegularTime', 'stopMorning'] as const;
const MORNING_REPORTS = ['TimeRange', 'regularTime', 'LeftRegularTime', 'RightRegularTime'] as const;
const sqlArray = (keys: readonly string[]) => `ARRAY[${keys.map((key) => "'" + key + "'").join(', ')}]`;
const MORNING_FIELDS = sqlArray([...MORNING_COMMANDS, ...MORNING_REPORTS]);
const PACKET_PARAMS = `CASE WHEN jsonb_typeof(raw_json->'params') = 'object' THEN raw_json->'params'
  WHEN jsonb_typeof(raw_json->'payload') = 'object' THEN raw_json->'payload' ELSE raw_json END`;
const PACKET_TYPE = `CASE
  WHEN (${PACKET_PARAMS}) ?| ${MORNING_FIELDS}
    OR (${PACKET_PARAMS})->'deviceStatus' ?| ${MORNING_FIELDS}
    OR raw_json->>'method' = ANY(${MORNING_FIELDS}) THEN 'morning'
  WHEN topic LIKE '%ota/%' THEN 'ota' WHEN topic LIKE '%service/%' THEN 'service'
  WHEN topic LIKE '%property/%' THEN 'property' ELSE 'other' END`;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function printablePacket(row: PacketRow, sn: string) {
  const body = record(row.raw_json);
  const params = record(body?.params) ?? record(body?.payload) ?? body;
  const deviceStatus = record(params?.deviceStatus);
  const short = shortTopic(row.topic, sn, row.product_key);
  const morning = [...MORNING_COMMANDS, ...MORNING_REPORTS].filter((name) => body?.method === name ||
    (!!params && Object.hasOwn(params, name)) || (!!deviceStatus && Object.hasOwn(deviceStatus, name)));
  const type = morning.length ? 'morning' : row.topic.includes('ota/') ? 'ota' : row.topic.includes('service/') ? 'service'
    : row.topic.includes('property/') ? 'property' : 'other';
  const summaries = { morning: morning.join(' · '), ota: '固件报文', service: '设备服务', property: '设备属性', other: '设备报文' };
  return { id: row.id, receivedAt: ISO(row.received_at), direction: row.direction, topic: row.topic,
    shortTopic: short, type, summary: summaries[type] };
}

export async function monitorPackets(sn: string, input: {
  afterId?: string; live: boolean; from: string; to: string; beforeAt?: string; beforeId?: string; limit: number;
  direction?: Direction; topic?: string; type?: string;
}) {
  const filter = input.direction ?? null;
  const topic = input.topic?.trim() || null;
  if (input.live) {
    // Advance the device cursor even if all received packets were hidden by a filter.
    const { rows } = input.afterId
      ? await query<PacketRow>(`${PACKET_SELECT} WHERE sn = $1 AND iot_messages.id > $2::bigint ORDER BY iot_messages.id LIMIT $3`,
        [sn, input.afterId, input.limit + 1])
      : await query<PacketRow>(`${PACKET_SELECT} WHERE sn = $1 ORDER BY iot_messages.id DESC LIMIT $2`, [sn, input.limit]);
    const next = input.afterId ? rows.slice(0, input.limit) : rows.reverse();
    return { items: next.filter((row) => (!filter || row.direction === filter) && (!topic || row.topic.includes(topic))).map((row) => printablePacket(row, sn)),
      afterId: next.at(-1)?.id ?? input.afterId ?? '0', hasMore: rows.length > input.limit };
  }
  const { rows } = await query<PacketRow>(
    `${PACKET_SELECT} WHERE sn = $1 AND received_at BETWEEN $2::timestamptz AND $3::timestamptz
     AND ($4::timestamptz IS NULL OR (received_at, iot_messages.id) < ($4::timestamptz, $5::bigint))
     AND ($6::text IS NULL OR iot_monitor_direction(topic) = $6)
     AND ($7::text IS NULL OR strpos(topic, $7) > 0)
     AND ($8::text IS NULL OR (${PACKET_TYPE}) = $8)
     ORDER BY received_at DESC, iot_messages.id DESC LIMIT $9`,
    [sn, input.from, input.to, input.beforeAt ?? null, input.beforeId ?? null, filter, topic, input.type ?? null, input.limit + 1],
  );
  const items = rows.slice(0, input.limit);
  const last = items.at(-1);
  const { rows: [earliest] } = await query<{ received_at: Date }>(
    'SELECT received_at FROM iot_messages WHERE sn = $1 ORDER BY received_at, id LIMIT 1', [sn],
  );
  return { items: items.map((row) => printablePacket(row, sn)), from: input.from, to: input.to,
    next: rows.length > input.limit && last ? { at: last.cursor_at, id: last.id } : null, earliestAt: ISO(earliest?.received_at) };
}

function redactPacket(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactPacket);
  if (typeof value === 'string') return value.replace(/\b1[3-9]\d{9}\b/g, (phone) => maskPhone(phone)!).replace(/(bearer\s+)\S+/gi, '$1[已脱敏]');
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, /secret|token|password|passwd|authorization|credential|signature|signkey|accesskey|apikey|openid|unionid|(^|_)key$/i.test(key)
      ? '[已脱敏]' : /phone|mobile/i.test(key) && item != null ? maskPhone(String(item)) : redactPacket(item),
  ]));
}

export async function monitorPacket(sn: string, id: string) {
  const { rows: [row] } = await query<PacketRow>(`${PACKET_SELECT} WHERE sn = $1 AND iot_messages.id = $2::bigint`, [sn, id]);
  if (!row) throw new MonitorError('packet_not_found', 404, '该设备的报文不存在或已超过留存期');
  return { ...printablePacket(row, sn), payload: redactPacket(row.raw_json) };
}
