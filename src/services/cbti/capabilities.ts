import { query } from '../../db/client.js';
import { listBoundFactDevices } from './factDevices.js';
import { getWakeCandidates } from './wakeSchedules.js';

const KEYS = ['settlementSummary','realTimePresence','awakeEvidence','personSideAttribution','airCue','pillowAudio','recurringWake','wakeReadback','wakeRevoke'] as const;
type State = { state: 'verified' | 'pending_verification' | 'unavailable'; reason: string };

/** 真实绑定作为清单；能力逐项返回，不把识别到商品名等同于支持自动控制。 */
export async function getCbtiDeviceCapabilities(userId: string) {
  const [devices, wake] = await Promise.all([listBoundFactDevices(userId, query), getWakeCandidates(userId)]);
  const result = [];
  for (const device of devices) {
    const capabilities = Object.fromEntries(KEYS.map((key) => [key, { state: 'pending_verification', reason: 'not_verified' }])) as Record<typeof KEYS[number], State>;
    const summary = await query(`SELECT 1 FROM cbti_device_source_summaries s
      JOIN cbti_summary_adapter_policies p ON p.adapter_id = s.adapter_id AND p.algorithm_version = s.algorithm_version
      WHERE s.user_id = $1 AND s.binding_id = $2 AND p.verified LIMIT 1`, [userId, device.bindingId]);
    if (summary.rows.length) capabilities.settlementSummary = { state: 'verified', reason: 'trusted_adapter_verified' };
    if (device.kind === 'unknown') for (const key of KEYS) capabilities[key] = { state: 'pending_verification', reason: 'protocol_unknown' };
    const candidates = wake.filter((candidate) => candidate.target.deviceId === device.id
      && candidate.target.productKey === (device.productKey ?? device.kind));
    const verifiedWake = candidates.some((candidate) => candidate.state === 'verified');
    for (const key of ['recurringWake','wakeReadback','wakeRevoke'] as const) {
      capabilities[key] = { state: verifiedWake ? 'verified' : 'pending_verification', reason: verifiedWake ? 'firmware_protocol_verified' : candidates[0]?.reason ?? 'wake_protocol_unverified' };
    }
    const labels: Record<string, string> = { cis_ib: '智能床垫', cis_iswb: '智能撑腰垫', cis_ip: '智能枕', radar: '生物雷达' };
    result.push({ device, label: device.alias ?? device.model ?? labels[device.kind] ?? '已绑定设备',
      bindingId: device.bindingId, boundAt: device.boundAt, capabilities });
  }
  return { devices: result };
}
