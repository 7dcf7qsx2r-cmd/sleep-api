import { createHash } from 'node:crypto';
import type { SqlQuery } from '../../db/client.js';
import { normalizeIotSn, productKeyForCisModel } from '../iot.js';
import { normalizeRadarMac } from '../radar.js';
import type { CbtiDevice } from './plans.js';

const CIS_KINDS = new Set(['cis_ib', 'cis_iswb', 'cis_ip']);

export interface BoundFactDevice {
  kind: 'radar' | 'cis_ib' | 'cis_iswb' | 'cis_ip' | 'unknown';
  id: string;
  radarNumber?: number;
  bindingId: string;
  boundAt: string;
  productKey?: string;
  model?: string;
  alias?: string;
}

export function factDeviceKey(device: { kind: string; id: string; radarNumber?: number; productKey?: string }): string {
  return `${device.kind}:${device.id}:${device.kind === 'radar' ? device.radarNumber ?? 1 : device.kind === 'unknown' ? device.productKey ?? '' : ''}`;
}

export function factBindingId(kind: string, id: string, channel: string, boundAt: string): string {
  return createHash('sha256').update(JSON.stringify([kind, id, channel, boundAt])).digest('hex');
}

/** 绑定信息来自各设备接入服务；未知协议设备保留在清单中，不能当作无设备。 */
export async function listBoundFactDevices(userId: string, q: SqlQuery): Promise<BoundFactDevice[]> {
  const iot = await q<{ product_key: string; sn: string; model: string | null; alias: string | null; bound_at: Date | string }>(
    `SELECT product_key, sn, model, alias, bound_at FROM iot_device_bindings
       WHERE user_id = $1 AND product_key <> 'br_mattress' ORDER BY sn, product_key`, [userId],
  );
  const radars = await q<{ mac: string; radar_number: number; bound_at: Date | string }>(
    'SELECT mac, radar_number, bound_at FROM radar_authorized_bindings WHERE user_id = $1 ORDER BY mac, radar_number', [userId],
  );
  const devices: BoundFactDevice[] = [];
  for (const row of iot.rows) {
    const protocol = productKeyForCisModel(row.model) ?? row.product_key;
    const kind = CIS_KINDS.has(protocol) ? protocol as BoundFactDevice['kind'] : 'unknown';
    const id = normalizeIotSn(row.sn);
    const boundAt = new Date(row.bound_at).toISOString();
    devices.push({ kind, id, productKey: row.product_key, ...(row.model ? { model: row.model } : {}),
      ...(row.alias ? { alias: row.alias } : {}), boundAt,
      bindingId: factBindingId('iot', id, row.product_key, boundAt) });
  }
  for (const row of radars.rows) {
    const boundAt = new Date(row.bound_at).toISOString();
    devices.push({ kind: 'radar', id: row.mac, radarNumber: row.radar_number, boundAt,
      bindingId: factBindingId('radar', row.mac, String(row.radar_number), boundAt) });
  }
  return devices;
}

export async function findFactBinding(
  userId: string,
  device: { kind: string; id: string; radarNumber?: number; productKey?: string },
  q: SqlQuery,
): Promise<BoundFactDevice | null> {
  const normalized = device.kind === 'radar'
    ? { ...device, id: normalizeRadarMac(device.id), radarNumber: device.radarNumber ?? 1 }
    : { ...device, id: normalizeIotSn(device.id) };
  return (await listBoundFactDevices(userId, q)).find((bound) => factDeviceKey(bound) === factDeviceKey(normalized)) ?? null;
}

/** 新口径以服务端真实绑定为设备清单，客户端仅选择角色与床侧。 */
export async function resolveFactDevices(q: SqlQuery, userId: string, selected: CbtiDevice[]): Promise<CbtiDevice[] | null> {
  const bound = await listBoundFactDevices(userId, q);
  const configured = new Map<string, CbtiDevice>();
  for (const device of selected) {
    const normalized = device.kind === 'radar'
      ? { ...device, id: normalizeRadarMac(device.id), radarNumber: device.radarNumber ?? 1 }
      : device.kind === 'wearable' ? device : { ...device, id: normalizeIotSn(device.id) };
    const key = factDeviceKey(normalized);
    if (configured.has(key)) return null;
    const owned = bound.find((candidate) => factDeviceKey(candidate) === key);
    if (device.kind !== 'wearable' && !owned) return null;
    // 可信绑定身份由服务端覆盖，客户端不能提交另一绑定代次。
    configured.set(key, owned ? { ...normalized, ...owned } : normalized);
  }
  for (const device of bound) if (!configured.has(factDeviceKey(device))) configured.set(factDeviceKey(device), device);
  return [...configured.values()];
}
