import { createHash, randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { query, withTransaction, type SqlQuery } from '../db/client.js';
import { MIMO_TTS_MODEL } from '../lib/mimoTts.js';
import { TTS_MODEL, TTS_PROMPT_VERSION, TTS_VOICE_STYLE_IDS, type TtsVoiceStyleId } from '../lib/ttsVoiceProfiles.js';
import { getVoiceProviderStatus } from './providerCircuit.js';
import { cancelTtsCredentialStreams } from './voiceStreamControl.js';

export const TTS_PROVIDER_IDS = ['siliconflow', 'xiaomi'] as const;
export type TtsProviderId = typeof TTS_PROVIDER_IDS[number];

export const MIMO_CHINESE_VOICES = ['冰糖', '茉莉', '苏打', '白桦'] as const;
export type MimoChineseVoice = typeof MIMO_CHINESE_VOICES[number];

export interface XiaomiStyleBinding {
  voice: MimoChineseVoice;
  chat: string;
  bedtime: string;
}

export type XiaomiVoiceMap = Record<TtsVoiceStyleId, XiaomiStyleBinding>;

export const DEFAULT_XIAOMI_VOICE_MAP: XiaomiVoiceMap = {
  gentle_companion: {
    voice: '茉莉',
    chat: '语气轻柔，语速正常，句子清楚。',
    bedtime: '语速稍慢，语气轻、平稳，适合睡前。',
  },
  moon_rational: {
    voice: '冰糖',
    chat: '语速平稳，吐字清楚，少起伏。',
    bedtime: '语速偏慢，语气平稳、安静。',
  },
  morning_light: {
    voice: '冰糖',
    chat: '语气清亮，语速正常。',
    bedtime: '语气清亮但放轻，语速稍慢。',
  },
  playful_cute: {
    voice: '茉莉',
    chat: '语气轻快，句子短，不拖长。',
    bedtime: '语气轻快但放低，语速稍慢。',
  },
};

export interface TtsProviderPublic {
  provider: TtsProviderId;
  siliconflowConfigured: boolean;
  xiaomiConfigured: boolean;
  xiaomiKeySource: 'none' | 'database' | 'environment';
  xiaomiKeyLast4: string | null;
  voiceMap: XiaomiVoiceMap;
  promptVersion: string;
  updatedAt: string | null;
  previousConfigVersion: string | null;
}

export interface ResolvedTtsProvider {
  provider: TtsProviderId;
  voiceMap: XiaomiVoiceMap;
  promptVersion: string;
  xiaomiApiKey: string;
  xiaomiKeySource: TtsProviderPublic['xiaomiKeySource'];
  updatedAt: string | null;
  previousConfigVersion: string | null;
  model: string;
  configured: boolean;
  circuitKey: `tts:${string}`;
}

interface SettingsRow {
  provider: string;
  xiaomi_api_key: string | null;
  voice_map_json: unknown;
  updated_at: Date | string | null;
  previous_config_version?: string | null;
}

export interface TtsProviderSettingsInput {
  provider: TtsProviderId;
  voiceMap: XiaomiVoiceMap;
  xiaomiApiKey?: string;
  clearXiaomiApiKey?: boolean;
}

const CACHE_MS = 5_000;
let cached: { at: number; row: SettingsRow } | null = null;
let warnedMissingTable = false;

export class TtsProviderInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TtsProviderInputError';
  }
}

export class TtsProviderStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TtsProviderStoreError';
  }
}

export function clearTtsProviderCache(): void {
  cached = null;
}

export function ttsPromptVersion(provider: TtsProviderId, voiceMap: XiaomiVoiceMap): string {
  if (provider !== 'xiaomi') return TTS_PROMPT_VERSION;
  const digest = createHash('sha256').update(JSON.stringify([
    MIMO_TTS_MODEL, 'mimo-render-v2-preserve-body', mergeXiaomiVoiceMap(voiceMap),
  ])).digest('hex').slice(0, 24);
  return `xiaomi-${digest}`;
}

function cleanSentence(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return cleaned || fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value) as unknown);
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function mergeXiaomiVoiceMap(raw: unknown): XiaomiVoiceMap {
  const source = asRecord(raw);
  const map = {} as XiaomiVoiceMap;
  for (const id of TTS_VOICE_STYLE_IDS) {
    const fallback = DEFAULT_XIAOMI_VOICE_MAP[id];
    const record = asRecord(source[id]);
    const voice = typeof record.voice === 'string'
      && (MIMO_CHINESE_VOICES as readonly string[]).includes(record.voice)
      ? record.voice as MimoChineseVoice
      : fallback.voice;
    map[id] = {
      voice,
      chat: cleanSentence(record.chat, fallback.chat),
      bedtime: cleanSentence(record.bedtime, fallback.bedtime),
    };
  }
  return map;
}

function isMissingTable(err: unknown): boolean {
  if (typeof err === 'object' && err && 'code' in err && (err as { code?: string }).code === '42P01') {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return message.includes('tts_provider_settings') && message.includes('does not exist');
}

function defaultRow(): SettingsRow {
  return {
    provider: 'siliconflow',
    xiaomi_api_key: null,
    voice_map_json: {},
    updated_at: null,
  };
}

function normalizeProvider(value: string): TtsProviderId {
  return value === 'xiaomi' ? 'xiaomi' : 'siliconflow';
}

function normalizeStoredKey(value: string): string {
  const key = value.trim();
  if (key.length < 8 || key.length > 200 || /\s/.test(key)) {
    throw new TtsProviderInputError('小米密钥格式不正确');
  }
  return key;
}

function resolveRow(row: SettingsRow): ResolvedTtsProvider {
  const provider = normalizeProvider(row.provider);
  const voiceMap = mergeXiaomiVoiceMap(row.voice_map_json);
  const storedKey = row.xiaomi_api_key?.trim() ?? '';
  const envKey = config.mimoApiKey.trim();
  const xiaomiApiKey = storedKey || envKey;
  const xiaomiKeySource = storedKey ? 'database' : envKey ? 'environment' : 'none';
  const model = provider === 'xiaomi' ? MIMO_TTS_MODEL : TTS_MODEL;
  const key = provider === 'xiaomi' ? xiaomiApiKey : config.siliconflowApiKey;
  const updatedAt = row.updated_at
    ? new Date(row.updated_at).toISOString()
    : null;
  return {
    provider,
    voiceMap,
    promptVersion: ttsPromptVersion(provider, voiceMap),
    xiaomiApiKey,
    xiaomiKeySource,
    updatedAt,
    previousConfigVersion: row.previous_config_version ?? null,
    model,
    configured: Boolean(key),
    circuitKey: `tts:${provider}:${model}:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`,
  };
}

function toPublic(resolved: ResolvedTtsProvider): TtsProviderPublic {
  const key = resolved.xiaomiApiKey;
  return {
    provider: resolved.provider,
    siliconflowConfigured: Boolean(config.siliconflowApiKey),
    xiaomiConfigured: Boolean(key),
    xiaomiKeySource: resolved.xiaomiKeySource,
    xiaomiKeyLast4: key.length >= 4 ? key.slice(-4) : null,
    voiceMap: resolved.voiceMap,
    promptVersion: resolved.promptVersion,
    updatedAt: resolved.updatedAt,
    previousConfigVersion: resolved.previousConfigVersion,
  };
}

async function loadRow(): Promise<SettingsRow> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.row;
  try {
    const row = await selectRow(query);
    cached = { at: Date.now(), row };
    return row;
  } catch (err) {
    if (!isMissingTable(err)) {
      throw err;
    }
    if (!warnedMissingTable) {
      warnedMissingTable = true;
      console.warn('[sleep-api] tts_provider_settings missing; using siliconflow until migrations run');
    }
    const row = defaultRow();
    cached = { at: Date.now(), row };
    return row;
  }
}

async function selectRow(run: SqlQuery, lock = false): Promise<SettingsRow> {
  const result = await run<SettingsRow>(
    `SELECT provider, xiaomi_api_key, voice_map_json, updated_at, previous_config_version
     FROM tts_provider_settings WHERE id = 'default'${lock ? ' FOR UPDATE' : ''}`,
  );
  return result.rows[0] ?? defaultRow();
}

export async function getResolvedTtsProvider(): Promise<ResolvedTtsProvider> {
  return resolveRow(await loadRow());
}

// 约束 #18：短期保留历史渲染参数。密钥始终使用当前服务端凭证，撤销后旧任务也不能使用旧密钥。
export async function getTtsRenderSnapshot(expectedVersion?: string): Promise<ResolvedTtsProvider | null> {
  const active = await loadRow();
  const resolved = resolveRow(active);
  if (!expectedVersion || expectedVersion === resolved.promptVersion) return resolved;
  const { rows } = await query<Pick<SettingsRow, 'provider' | 'voice_map_json'>>(
    `SELECT provider, voice_map_json FROM tts_render_revisions
     WHERE version = $1 AND (last_active_at >= NOW() - INTERVAL '7 days' OR version = $2)`,
    [expectedVersion, resolved.previousConfigVersion],
  );
  if (!rows[0]) return null;
  const snapshot = resolveRow({ ...active, ...rows[0] });
  return snapshot.promptVersion === expectedVersion ? snapshot : null;
}

export async function getTtsProviderPublic(): Promise<TtsProviderPublic> {
  return toPublic(await getResolvedTtsProvider());
}

function applyInput(existing: SettingsRow, input: TtsProviderSettingsInput): SettingsRow {
  let key = existing.xiaomi_api_key;
  if (input.xiaomiApiKey?.trim()) key = normalizeStoredKey(input.xiaomiApiKey);
  else if (input.clearXiaomiApiKey) key = null;
  return {
    ...existing,
    provider: input.provider,
    xiaomi_api_key: key,
    voice_map_json: mergeXiaomiVoiceMap(input.voiceMap),
  };
}

export async function previewTtsProviderSettings(input: TtsProviderSettingsInput) {
  const active = await selectRow(query);
  return { base: toPublic(resolveRow(active)), snapshot: resolveRow(applyInput(active, input)) };
}

export async function saveTtsProviderDraft(input: TtsProviderSettingsInput, expectedRevision?: string): Promise<string> {
  // 校验格式后保存草稿，响应不返回凭证（约束 #11）。
  applyInput(defaultRow(), input);
  const revision = randomUUID();
  return withTransaction(async (run) => {
    await selectRow(run, true);
    const current = await readTtsProviderDraft(run);
    if ((current?.revision ?? undefined) !== expectedRevision) {
      throw new TtsProviderInputError('草稿已更新，请重新加载');
    }
    const preserved = input.xiaomiApiKey?.trim() || input.clearXiaomiApiKey ? input : {
      ...input,
      xiaomiApiKey: current?.input_json.xiaomiApiKey,
      clearXiaomiApiKey: current?.input_json.clearXiaomiApiKey,
    };
    await run(
      `INSERT INTO tts_provider_drafts (id, revision, input_json) VALUES ('default', $1, $2::jsonb)
       ON CONFLICT (id) DO UPDATE SET revision = EXCLUDED.revision, input_json = EXCLUDED.input_json`,
      [revision, JSON.stringify(preserved)],
    );
    return revision;
  });
}

export async function readTtsProviderDraft(run: SqlQuery = query): Promise<{ revision: string; input_json: TtsProviderSettingsInput } | null> {
  const { rows } = await run<{ revision: string; input_json: TtsProviderSettingsInput }>(
    `SELECT revision, input_json FROM tts_provider_drafts WHERE id = 'default'`,
  );
  return rows[0] ?? null;
}

async function rememberRevision(run: SqlQuery, snapshot: ResolvedTtsProvider): Promise<void> {
  await run(
    `INSERT INTO tts_render_revisions (version, provider, voice_map_json) VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (version) DO UPDATE SET last_active_at = NOW()`,
    [snapshot.promptVersion, snapshot.provider, JSON.stringify(snapshot.voiceMap)],
  );
}

export async function updateTtsProviderSettings(input: TtsProviderSettingsInput, options?: {
  expectedUpdatedAt: string | null;
  draftId?: string;
  audit: (run: SqlQuery, before: TtsProviderPublic, after: TtsProviderPublic) => Promise<void>;
}): Promise<TtsProviderPublic> {
  try {
    const applied = await withTransaction(async (run) => {
      const existing = await selectRow(run, true);
      const before = resolveRow(existing);
      if (options && before.updatedAt !== options.expectedUpdatedAt) {
        throw new TtsProviderInputError('当前配置已更新，请重新验证后启用');
      }
      if (options?.draftId) {
        const result = await run(`DELETE FROM tts_provider_drafts WHERE id = 'default' AND revision = $1 RETURNING id`, [options.draftId]);
        if (!result.rowCount) throw new TtsProviderInputError('草稿已更新，请重新加载');
      }
      const next = applyInput(existing, input);
      const proposed = resolveRow(next);
      const previousVersion = before.promptVersion === proposed.promptVersion
        ? before.previousConfigVersion : before.promptVersion;
      await rememberRevision(run, before);
      await rememberRevision(run, proposed);
      const updated = await run<SettingsRow>(
        `UPDATE tts_provider_settings
         SET provider = $1, xiaomi_api_key = $2, voice_map_json = $3::jsonb,
             previous_config_version = $4, updated_at = GREATEST(CLOCK_TIMESTAMP(), updated_at + INTERVAL '1 millisecond')
         WHERE id = 'default'
         RETURNING provider, xiaomi_api_key, voice_map_json, updated_at, previous_config_version`,
        [next.provider, next.xiaomi_api_key, JSON.stringify(next.voice_map_json), previousVersion],
      );
      if (!updated.rows[0]) throw new TtsProviderStoreError('语音供应商配置尚未完成数据库迁移');
      await run(`DELETE FROM tts_render_revisions WHERE last_active_at < NOW() - INTERVAL '7 days' AND version <> COALESCE($1, '')`, [previousVersion]);
      const after = toPublic(resolveRow(updated.rows[0]));
      await options?.audit(run, toPublic(before), after);
      return { after, changedKey: before.xiaomiApiKey !== proposed.xiaomiApiKey };
    });
    if (applied.changedKey) cancelTtsCredentialStreams();
    return applied.after;
  } catch (err) {
    if (isMissingTable(err)) {
      throw new TtsProviderStoreError('语音供应商配置尚未完成数据库迁移');
    }
    throw err;
  } finally {
    clearTtsProviderCache();
  }
}

export async function assembleVoiceProviderStatus() {
  const resolved = await getResolvedTtsProvider();
  const voice = getVoiceProviderStatus({
    stt: Boolean(config.siliconflowApiKey),
    tts: resolved.provider === 'xiaomi'
      ? Boolean(resolved.xiaomiApiKey)
      : Boolean(config.siliconflowApiKey),
  }, resolved.circuitKey);
  return {
    stt: voice.stt,
    tts: {
      ...voice.tts,
      provider: resolved.provider,
      model: resolved.model,
      promptVersion: resolved.promptVersion,
    },
  };
}
