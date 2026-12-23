import { config } from '../config.js';
import {
  normalizeRadarMac, parseRadarTimestamp, radarVendorUtcOffsetFor, resolveRadarVendorIdentity, type RadarVendorType,
} from './radar.js';

export const BR_MATTRESS_PRODUCT_KEY = 'br_mattress';
export const BR_MATTRESS_PRODUCT_NAME = '小眠智能床垫-薄';

const SN_RE = /^[A-Z0-9][A-Z0-9_-]{5,63}$/;

export type RadarMqttKind = 'realtime' | 'sleep_report';

export function radarDeviceSn(raw: Record<string, unknown>, mac: string): string | null {
  const fromSn = typeof raw.sn === 'string' ? raw.sn.trim().toUpperCase() : '';
  if (fromSn && SN_RE.test(fromSn) && /[0-9]/.test(fromSn)) return fromSn;
  const fromMac = mac.replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  if (fromMac && SN_RE.test(fromMac) && /[0-9]/.test(fromMac)) return fromMac;
  return null;
}

export function radarMqttTopic(kind: RadarMqttKind, sn: string, side: 1 | 2 = 1): string {
  const id = sn.trim().toUpperCase();
  return kind === 'realtime'
    ? `/sys/${BR_MATTRESS_PRODUCT_KEY}/${id}/up/telemetry/side_${side}`
    : `/sys/${BR_MATTRESS_PRODUCT_KEY}/${id}/thing/event/sleep_report_side_${side}/post`;
}

type RadarMqttPublication = {
  sn: string;
  topic: string;
  payload: unknown;
  sourceAt?: string;
};

export type RadarMqttPublisher = (input: RadarMqttPublication) => Promise<void>;

type RadarMirrorRecord = {
  mac: string;
  raw?: Record<string, unknown>;
  radarNumber?: number;
  radar_number?: number;
  timeStamp?: string;
  edate?: string;
};

/** Classify only by the authenticated callback route and retain the serial chosen at first ingress (constraints #5–#7). */
export async function identifyRadarUploads<T extends RadarMirrorRecord>(records: T[], deviceType: RadarVendorType) {
  const byMac = new Map<string, Awaited<ReturnType<typeof resolveRadarVendorIdentity>>>();
  const identified: Array<T & { iotSn: string }> = [];
  for (const record of records) {
    const mac = normalizeRadarMac(record.mac);
    const side = record.radarNumber ?? record.radar_number ?? 1;
    if (!/^[0-9A-F]{12}$/.test(mac) || (side !== 1 && side !== 2)) continue;
    if (!byMac.has(mac)) {
      const serial = radarDeviceSn(record.raw ?? {}, mac) ?? mac;
      byMac.set(mac, await resolveRadarVendorIdentity(mac, serial, deviceType));
    }
    const identity = byMac.get(mac);
    if (identity) identified.push({ ...record, mac, iotSn: identity.iot_sn });
  }
  return identified;
}

let publisher: RadarMqttPublisher | null = null;

export function setRadarMqttPublisher(fn: RadarMqttPublisher | null): void {
  publisher = fn;
}

async function publishViaControl(input: RadarMqttPublication): Promise<void> {
  const base = config.mqttControl.url.replace(/\/$/, '');
  const token = config.mqttControl.adminToken;
  if (!base || !token) return;
  const res = await fetch(`${base}/v1/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      productKey: BR_MATTRESS_PRODUCT_KEY,
      productName: BR_MATTRESS_PRODUCT_NAME,
      sn: input.sn,
      topic: input.topic,
      payload: input.payload,
      sourceAt: input.sourceAt,
    }),
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`mqtt ingest ${res.status} ${text.slice(0, 160)}`);
  }
}

/** 厂家原文转发到 MQTT 平台。单条失败只记日志，不影响推送接口的成功响应。 */
export async function forwardRadarUploads(
  kind: RadarMqttKind,
  records: Array<RadarMirrorRecord & { iotSn?: string }>,
): Promise<number> {
  const send = publisher ?? publishViaControl;
  let forwarded = 0;
  for (const record of records) {
    const payload = record.raw ?? { mac: record.mac };
    const side = record.radarNumber ?? record.radar_number ?? 1;
    const sn = record.iotSn ?? radarDeviceSn(payload, record.mac);
    if (!sn || (side !== 1 && side !== 2)) continue;
    // #5/#6 Match storage by Wi-Fi MAC, even when the monitoring serial differs.
    const sourceAt = parseRadarTimestamp(
      kind === 'realtime' ? record.timeStamp : record.edate, radarVendorUtcOffsetFor(record.mac),
    )?.toISOString();
    try {
      await send({ sn, topic: radarMqttTopic(kind, sn, side), payload, ...(sourceAt ? { sourceAt } : {}) });
      forwarded += 1;
    } catch {
      // BR #4: upstream errors may contain vendor credentials or a raw serial.
      console.warn('[radar] mqtt forward failed', kind);
    }
  }
  return forwarded;
}
