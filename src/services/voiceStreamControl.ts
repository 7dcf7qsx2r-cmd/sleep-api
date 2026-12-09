import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import { query, withTransaction, type SqlQuery } from '../db/client.js';
import type { AuthPayload } from '../lib/jwt.js';

export const ASR_CONSENT_REVISION = 'aliyun-asr-v1';
export const ALIYUN_ASR_MODEL = 'paraformer-realtime-v2';
export const rolloutSchema = z.object({
  mode: z.enum(['off', 'test', 'all']),
  userIds: z.array(z.string().uuid()).max(100),
}).refine((value) => value.mode !== 'test' || value.userIds.length > 0, '请输入测试账号 ID');
export type VoiceRollout = z.infer<typeof rolloutSchema>;
const off: VoiceRollout = { mode: 'off', userIds: [] };
export type AsrDraftInput = {
  provider: 'siliconflow' | 'aliyun';
  region: 'cn-beijing';
  workspaceId?: string;
  rollout: VoiceRollout;
  apiKey?: string;
  clearKey?: boolean;
};
type AsrSettings = Omit<AsrDraftInput, 'apiKey' | 'clearKey'> & { sealedKey?: string };
type TtsSettings = { rollout: VoiceRollout };
type Feature = 'tts' | 'stt';
type Probe = { ok: boolean; stage: string; firstMs?: number; totalMs?: number };
type Row<T> = {
  revision: string; active: T; draft: T | null; draft_revision: string | null;
  verified: (Probe & { at: number; keyId: string }) | null; updated_at: Date;
};
export class VoiceSettingsConflict extends Error {}

const caches = new Map<Feature, { at: number; value: Row<TtsSettings | AsrSettings> }>();
const approvedTasks = new Map<Feature, Set<AbortController>>();
function revoke(feature: Feature) {
  for (const controller of approvedTasks.get(feature) ?? []) controller.abort();
}

export function trackVoiceStream(feature: Feature, controller: AbortController): () => void {
  const tasks = approvedTasks.get(feature) ?? new Set();
  approvedTasks.set(feature, tasks);
  tasks.add(controller);
  return () => tasks.delete(controller);
}

export function cancelTtsCredentialStreams() { revoke('tts'); }

async function readSettings<T extends TtsSettings | AsrSettings>(feature: Feature, run: SqlQuery = query, lock = false): Promise<Row<T>> {
  const { rows } = await run<Row<T>>(
    'SELECT revision, active, draft, draft_revision, verified, updated_at FROM voice_stream_settings WHERE feature = $1' +
      (lock ? ' FOR UPDATE' : ''), [feature],
  );
  if (!rows[0]) throw new Error('voice_stream_settings_missing');
  return rows[0];
}

async function readRuntime<T extends TtsSettings | AsrSettings>(feature: Feature): Promise<Row<T>> {
  const cached = caches.get(feature);
  if (cached && Date.now() - cached.at < 2_000) return cached.value as Row<T>;
  const value = await readSettings<T>(feature);
  caches.set(feature, { at: Date.now(), value });
  return value;
}

function makeCipherKey() {
  return createHash('sha256').update('xiaomian/voice-settings/v1\0')
    .update(process.env.VOICE_SETTINGS_KEY || config.jwtSecret).digest();
}

function seal(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', makeCipherKey(), iv);
  return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

function effectiveKey(settings: AsrSettings): string {
  if (!settings.sealedKey) return (process.env.DASHSCOPE_API_KEY ?? '').trim();
  try {
    const data = Buffer.from(settings.sealedKey, 'base64url');
    const cipher = createDecipheriv('aes-256-gcm', makeCipherKey(), data.subarray(0, 12));
    cipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}
const keyId = (key: string) => createHmac('sha256', config.jwtSecret).update('asr:' + key).digest('hex');

function showAsr(settings: AsrSettings) {
  const apiKey = effectiveKey(settings);
  return {
    provider: settings.provider, model: settings.provider === 'aliyun' ? ALIYUN_ASR_MODEL : 'SenseVoiceSmall',
    region: settings.region, workspaceId: settings.workspaceId, rollout: settings.rollout,
    keyConfigured: Boolean(apiKey), keyLast4: apiKey.length >= 4 ? apiKey.slice(-4) : null,
    keySource: apiKey ? (settings.sealedKey ? 'database' : 'environment') : 'none',
  };
}

function allowed(rollout: VoiceRollout, auth: AuthPayload): boolean {
  return rollout.mode === 'all' || (rollout.mode === 'test' && auth.type === 'user' && rollout.userIds.includes(auth.sub));
}

export async function canStreamTts(auth: AuthPayload): Promise<boolean> {
  return allowed((await readRuntime<TtsSettings>('tts')).active.rollout, auth);
}
export async function realtimeAsrFor(auth: AuthPayload) {
  const row = await readRuntime<AsrSettings>('stt');
  if (row.active.provider !== 'aliyun' || !row.active.workspaceId || !allowed(row.active.rollout, auth)) return null;
  const apiKey = effectiveKey(row.active);
  return apiKey ? { apiKey, workspaceId: row.active.workspaceId, revision: row.revision } : null;
}

export async function getTtsStreamSettings() {
  const row = await readSettings<TtsSettings>('tts');
  return { rollout: row.active.rollout, revision: row.revision, updatedAt: row.updated_at, probe: row.verified };
}

export async function updateTtsStreamSettings(rollout: VoiceRollout, revision: string, probe: Probe | null, audit: VoiceAudit) {
  await withTransaction(async (run) => {
    const current = await readSettings<TtsSettings>('tts', run, true);
    if (revision !== current.revision) throw new VoiceSettingsConflict();
    await run('UPDATE voice_stream_settings SET active=$1::jsonb, revision=$2, verified=$3::jsonb, updated_at=NOW() WHERE feature=\'tts\'',
      [JSON.stringify({ rollout }), randomUUID(), probe ? JSON.stringify(probe) : null]);
    await audit(run, current.active, { rollout });
  });
  caches.delete('tts');
  return getTtsStreamSettings();
}

export async function getAsrManagementSettings() {
  const row = await readSettings<AsrSettings>('stt');
  const { keyId: _key, ...probe } = row.verified ?? { keyId: '', ok: false, stage: '', at: 0 };
  return {
    active: showAsr(row.active), revision: row.revision, updatedAt: row.updated_at,
    draft: row.draft && { ...showAsr(row.draft), revision: row.draft_revision },
    probe: row.verified ? { ...probe, ok: probe.ok && Date.now() - probe.at < 15 * 60_000 } : null,
  };
}

type VoiceAudit = (run: SqlQuery, before: unknown, after: unknown) => Promise<void>;

export async function saveAsrDraft(input: AsrDraftInput, expected: string | null, audit: VoiceAudit) {
  await withTransaction(async (run) => {
    const row = await readSettings<AsrSettings>('stt', run, true);
    if (expected !== row.draft_revision) throw new VoiceSettingsConflict();
    const previous = row.draft ?? row.active;
    const { apiKey, clearKey, ...settings } = input;
    const draft: AsrSettings = {
      ...settings,
      sealedKey: clearKey ? undefined : apiKey ? seal(apiKey) : previous.sealedKey,
    };
    await run('UPDATE voice_stream_settings SET draft=$1::jsonb, draft_revision=$2, verified=NULL WHERE feature=\'stt\'',
      [JSON.stringify(draft), randomUUID()]);
    await audit(run, showAsr(previous), showAsr(draft));
  });
  return getAsrManagementSettings();
}

export async function getAsrProbeTarget(draftRevision: string) {
  const row = await readSettings<AsrSettings>('stt');
  if (!row.draft || row.draft_revision !== draftRevision) throw new VoiceSettingsConflict();
  return {
    apiKey: effectiveKey(row.draft), workspaceId: row.draft.workspaceId,
    provider: row.draft.provider, activeRevision: row.revision,
  };
}

export async function saveAsrProbe(draftRevision: string, apiKey: string, probe: Probe) {
  const status = { ...probe, at: Date.now(), keyId: keyId(apiKey) };
  const result = await query(
    "UPDATE voice_stream_settings SET verified=$1::jsonb WHERE feature='stt' AND draft_revision=$2 RETURNING feature",
    [JSON.stringify(status), draftRevision],
  );
  if (!result.rowCount) throw new VoiceSettingsConflict();
  return getAsrManagementSettings();
}

export async function activateAsr(draftRevision: string | null, activeRevision: string, audit: VoiceAudit) {
  let revoked = false;
  await withTransaction(async (run) => {
    const row = await readSettings<AsrSettings>('stt', run, true);
    if (row.revision !== activeRevision) throw new VoiceSettingsConflict();
    let next: AsrSettings;
    if (draftRevision) {
      if (!row.draft || row.draft_revision !== draftRevision) throw new VoiceSettingsConflict();
      next = row.draft;
      if (next.provider === 'aliyun' && (!next.workspaceId || !row.verified?.ok
        || Date.now() - row.verified.at >= 15 * 60_000 || row.verified.keyId !== keyId(effectiveKey(next)))) {
        throw new VoiceSettingsConflict('请先完成当前草稿的试识别');
      }
      revoked = row.active.provider === 'aliyun' && effectiveKey(row.active) !== effectiveKey(next);
    } else {
      next = { ...row.active, provider: 'siliconflow', rollout: off };
    }
    await run(
      `UPDATE voice_stream_settings SET active=$1::jsonb, revision=$2, updated_at=NOW(),
       draft=CASE WHEN $3::boolean THEN NULL ELSE draft END,
       draft_revision=CASE WHEN $3::boolean THEN NULL ELSE draft_revision END,
       verified=CASE WHEN $3::boolean THEN NULL ELSE verified END WHERE feature='stt'`,
      [JSON.stringify(next), randomUUID(), Boolean(draftRevision)],
    );
    await audit(run, showAsr(row.active), showAsr(next));
  });
  caches.delete('stt');
  if (revoked) revoke('stt');
  return getAsrManagementSettings();
}
