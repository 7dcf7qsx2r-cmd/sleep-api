import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { requireAdminAuth, requireAdminPermission, type AdminVariables } from '../../middleware/adminAuth.js';
import { writeAdminAuditLog } from '../../modules/admin/audit.js';
import { getTtsRenderSnapshot } from '../../services/ttsProviderSettings.js';
import { consumeFixedWindow } from '../../services/rateLimit.js';
import { MimoStreamError, streamMimoSpeech } from '../../lib/mimoTtsStream.js';
import { probeAliyunAsr } from '../../lib/aliyunRealtimeAsr.js';
import {
  activateAsr, getAsrManagementSettings, getAsrProbeTarget, getTtsStreamSettings, rolloutSchema,
  saveAsrDraft, saveAsrProbe, updateTtsStreamSettings, VoiceSettingsConflict,
} from '../../services/voiceStreamControl.js';

export const adminAsrProviderRoutes = new Hono<{ Variables: AdminVariables }>();
export const adminTtsStreamingRoutes = new Hono<{ Variables: AdminVariables }>();
type AdminContext = Context<{ Variables: AdminVariables }>;
const gate = requireAdminPermission('settings:admin');
adminTtsStreamingRoutes.use('*', requireAdminAuth, gate, bodyLimit({ maxSize: 12 * 1024 }));
adminAsrProviderRoutes.use('*', requireAdminAuth, gate, bodyLimit({ maxSize: 12 * 1024 }));

const version = z.string().uuid();
const drafts = z.object({
  revision: version.nullable(),
  provider: z.enum(['siliconflow', 'aliyun']),
  region: z.literal('cn-beijing'),
  workspaceId: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{1,62}$/).optional(),
  apiKey: z.string().trim().min(8).max(256).regex(/^[!-~]+$/).optional(),
  clearKey: z.boolean().optional(),
  rollout: rolloutSchema,
}).refine((value) => !(value.apiKey && value.clearKey), '请选择一种密钥更新方式');
const audit = (c: AdminContext, action: string, type: string) => (
  run: Parameters<typeof writeAdminAuditLog>[1], before: unknown, after: unknown,
) => writeAdminAuditLog({
  adminUserId: c.get('adminAuth').sub, action, resourceType: type, resourceId: 'default',
  before, after, ip: c.req.header('x-real-ip'),
}, run);

function errorResponse(c: AdminContext, error: unknown) {
  if (error instanceof VoiceSettingsConflict) return c.json({ error: 'voice_config_changed', message: error.message || '配置已更新，请重新加载' }, 409);
  throw error;
}

async function canProbe(c: AdminContext) {
  return (await consumeFixedWindow({
    action: 'voice_stream_configuration_check', key: c.get('adminAuth').sub, limit: 12, windowMs: 600_000,
  })).allowed;
}

adminAsrProviderRoutes.get('/', async (c) => c.json(await getAsrManagementSettings(), 200, { 'Cache-Control': 'no-store' }));
adminAsrProviderRoutes.put('/draft', zValidator('json', drafts), async (c) => {
  try {
    const { revision: expected, ...input } = c.req.valid('json');
    return c.json(await saveAsrDraft(input, expected, audit(c, 'asr_provider.save_draft', 'asr_provider')));
  } catch (err) { return errorResponse(c, err); }
});
adminAsrProviderRoutes.post('/test', zValidator('json', z.object({ revision: version })), async (c) => {
  try {
    const { revision } = c.req.valid('json');
    const target = await getAsrProbeTarget(revision);
    if (!await canProbe(c)) return c.json({ error: 'voice_rate_limited', message: '语音验证次数较多，请稍后重试' }, 429);
    if (target.provider !== 'aliyun' || !target.workspaceId || !target.apiKey) {
      return c.json({ error: 'voice_config_incomplete', message: '请先填写北京地域的业务空间 ID 和可用密钥' }, 400);
    }
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(13_000)]);
    const result = await probeAliyunAsr({ ...target, workspaceId: target.workspaceId, signal })
      .catch(() => ({ ok: false, stage: 'provider' }));
    const settings = await saveAsrProbe(revision, target.apiKey, result);
    return c.json(settings);
  } catch (err) { return errorResponse(c, err); }
});
adminAsrProviderRoutes.post('/activate', zValidator('json', z.object({ revision: version, activeRevision: version })), async (c) => {
  try {
    const value = c.req.valid('json');
    return c.json(await activateAsr(value.revision, value.activeRevision, audit(c, 'asr_provider.activate', 'asr_provider')));
  } catch (err) { return errorResponse(c, err); }
});
adminAsrProviderRoutes.post('/rollback', zValidator('json', z.object({ activeRevision: version })), async (c) => {
  try {
    return c.json(await activateAsr(null, c.req.valid('json').activeRevision, audit(c, 'asr_provider.rollback', 'asr_provider')));
  } catch (err) { return errorResponse(c, err); }
});

adminTtsStreamingRoutes.get('/', async (c) => c.json(await getTtsStreamSettings(), 200, { 'Cache-Control': 'no-store' }));
adminTtsStreamingRoutes.put('/', zValidator('json', z.object({ revision: version, rollout: rolloutSchema })), async (c) => {
  try {
    const { revision, rollout } = c.req.valid('json');
    let probe: { ok: boolean; stage: string; firstMs?: number; totalMs?: number } | null = null;
    if (rollout.mode !== 'off') {
      const target = await getTtsRenderSnapshot();
      if (target?.provider !== 'xiaomi' || !target.configured) {
        return c.json({ error: 'voice_config_incomplete', message: '请先验证并启用小米 MiMo 朗读供应商' }, 400);
      }
      if (!await canProbe(c)) return c.json({ error: 'voice_rate_limited', message: '语音验证次数较多，请稍后重试' }, 429);
      const start = Date.now();
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(14_000)]);
      const style = target.voiceMap.gentle_companion;
      let firstMs: number | undefined;
      try {
        for await (const chunk of streamMimoSpeech({
          apiKey: target.xiaomiApiKey, voice: style.voice, style: style.chat, text: '你好，这是一段小眠流式朗读测试。', signal,
        })) if (chunk.length) firstMs ??= Date.now() - start;
      } catch (err) {
        const stage = signal.aborted ? 'timeout' : err instanceof MimoStreamError ? err.code : 'provider';
        return c.json({ error: 'tts_validation_failed', message: '流式试合成失败，请查看密钥与模型权限', stage }, 422);
      }
      const current = await getTtsRenderSnapshot();
      if (!current || current.promptVersion !== target.promptVersion || current.circuitKey !== target.circuitKey) {
        throw new VoiceSettingsConflict('朗读供应商配置已更新，请重新验证');
      }
      probe = { ok: true, stage: 'end', firstMs, totalMs: Date.now() - start };
    }
    return c.json(await updateTtsStreamSettings(rollout, revision, probe, audit(c, 'tts_provider.streaming', 'tts_provider')));
  } catch (err) { return errorResponse(c, err); }
});
