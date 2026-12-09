import { Hono, type Context } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import {
  requireAdminAuth,
  requireAdminPermission,
  type AdminVariables,
} from '../../middleware/adminAuth.js';
import { writeAdminAuditLog } from '../../modules/admin/audit.js';
import {
  MIMO_CHINESE_VOICES,
  TTS_PROVIDER_IDS,
  TtsProviderInputError,
  TtsProviderStoreError,
  type TtsProviderSettingsInput,
  getTtsProviderPublic,
  getTtsRenderSnapshot,
  previewTtsProviderSettings,
  readTtsProviderDraft,
  saveTtsProviderDraft,
  updateTtsProviderSettings,
} from '../../services/ttsProviderSettings.js';
import { TTS_VOICE_STYLE_IDS } from '../../lib/ttsVoiceProfiles.js';
import { consumeFixedWindow } from '../../services/rateLimit.js';
import { synthesizeTts } from '../../services/ttsSynthesis.js';

export const adminTtsProviderRoutes = new Hono<{ Variables: AdminVariables }>();

adminTtsProviderRoutes.use('*', requireAdminAuth, requireAdminPermission('settings:admin'));

function requestIp(c: { req: { header: (name: string) => string | undefined } }) {
  return c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip');
}

const styleBindingSchema = z.object({
  voice: z.enum(MIMO_CHINESE_VOICES),
  chat: z.string().trim().min(1).max(80),
  bedtime: z.string().trim().min(1).max(80),
});

const updateSchema = z.object({
  provider: z.enum(TTS_PROVIDER_IDS),
  xiaomiApiKey: z.string().max(200).optional(),
  clearXiaomiApiKey: z.boolean().optional(),
  revision: z.string().uuid().optional(),
  voiceMap: z.object({
    gentle_companion: styleBindingSchema,
    moon_rational: styleBindingSchema,
    morning_light: styleBindingSchema,
    playful_cute: styleBindingSchema,
  }),
}).superRefine((value, ctx) => {
  if (value.clearXiaomiApiKey && value.xiaomiApiKey?.trim()) {
    ctx.addIssue({ code: 'custom', message: '请只选择一种密钥更新方式', path: ['clearXiaomiApiKey'] });
  }
  for (const id of TTS_VOICE_STYLE_IDS) {
    if (!value.voiceMap[id]) {
      ctx.addIssue({ code: 'custom', message: '声线配置不完整', path: ['voiceMap', id] });
    }
  }
});

adminTtsProviderRoutes.get('/', async (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(await getTtsProviderPublic());
});

type AdminContext = Context<{ Variables: AdminVariables }>;

function settingsError(c: AdminContext, err: unknown) {
  if (err instanceof TtsProviderInputError) {
    return c.json({ error: 'invalid_tts_provider', message: err.message }, 400);
  }
  if (err instanceof TtsProviderStoreError) {
    return c.json({ error: 'tts_provider_unavailable', message: err.message }, 503);
  }
  throw err;
}

async function validateAndActivate(c: AdminContext, input: TtsProviderSettingsInput, action: string, draftId?: string, rollbackFrom?: string | null) {
  try {
    const { base, snapshot } = await previewTtsProviderSettings(input);
    if (rollbackFrom !== undefined && base.updatedAt !== rollbackFrom) {
      return c.json({ error: 'tts_config_changed', message: '配置已更新，请重试回退' }, 409);
    }
    if (!snapshot.configured) {
      return c.json({ error: 'tts_provider_not_configured', message: '请配置可用密钥后再启用' }, 400);
    }
    const auth = c.get('adminAuth');
    const budget = await consumeFixedWindow({ action: 'tts_configuration_check', key: auth.sub, limit: 12, windowMs: 600_000 });
    if (!budget.allowed) return c.json({ error: 'voice_busy', message: '验证次数较多，请稍后重试' }, 429);
    const probe = await synthesizeTts(snapshot, {
      text: '你好，这是一段小眠朗读测试。', voiceStyleId: 'gentle_companion', scene: 'chat',
      signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(15_000)]),
    });
    if (!probe.bytes || c.req.raw.signal.aborted) {
      return c.json({ error: 'tts_validation_failed', message: '试合成未通过，请检查密钥、供应商额度或服务状态。' }, 422);
    }
    const after = await updateTtsProviderSettings(input, {
      expectedUpdatedAt: base.updatedAt,
      draftId,
      audit: (run, before, saved) => writeAdminAuditLog({
        adminUserId: auth.sub,
        action,
        resourceType: 'tts_provider_settings',
        resourceId: 'default',
        before,
        after: {
          ...saved,
          keyUpdated: Boolean(input.xiaomiApiKey?.trim()) || Boolean(input.clearXiaomiApiKey),
        },
        ip: requestIp(c),
      }, run),
    });
    return c.json(after, 200, { 'Cache-Control': 'no-store' });
  } catch (err) {
    return settingsError(c, err);
  }
}

// 兼容已部署的旧管理端。原保存按钮仍可使用，生效前做同样的验证。
const validateUpdate = zValidator('json', updateSchema, (result, c) => {
  if (!result.success) return c.json({ error: 'invalid_tts_provider', message: '语音供应商配置无效' }, 400);
});

adminTtsProviderRoutes.put('/', validateUpdate, (c) =>
  validateAndActivate(c, c.req.valid('json'), 'tts_provider.update'));

adminTtsProviderRoutes.get('/draft', async (c) => {
  const draft = await readTtsProviderDraft();
  c.header('Cache-Control', 'no-store');
  if (!draft) return c.json(null);
  const { snapshot } = await previewTtsProviderSettings(draft.input_json);
  return c.json({
    revision: draft.revision, provider: snapshot.provider, voiceMap: snapshot.voiceMap,
    configured: snapshot.configured, keyChanged: Boolean(draft.input_json.xiaomiApiKey || draft.input_json.clearXiaomiApiKey),
  });
});

adminTtsProviderRoutes.put('/draft', validateUpdate, async (c) => {
  try {
    const { revision: expected, ...input } = c.req.valid('json');
    const revision = await saveTtsProviderDraft(input, expected);
    return c.json({ revision }, 200, { 'Cache-Control': 'no-store' });
  } catch (err) {
    return settingsError(c, err);
  }
});

adminTtsProviderRoutes.post('/activate', zValidator('json', z.object({ revision: z.string().uuid() })), async (c) => {
  const draft = await readTtsProviderDraft();
  if (!draft || draft.revision !== c.req.valid('json').revision) {
    return c.json({ error: 'tts_draft_changed', message: '草稿已更新，请重新加载' }, 409);
  }
  return validateAndActivate(c, draft.input_json, 'tts_provider.activate', draft.revision);
});

adminTtsProviderRoutes.post('/rollback', async (c) => {
  const active = await getTtsProviderPublic();
  const previous = active.previousConfigVersion ? await getTtsRenderSnapshot(active.previousConfigVersion) : null;
  if (!previous) return c.json({ error: 'tts_rollback_unavailable', message: '上一版语音配置不可用' }, 409);
  return validateAndActivate(c, {
    provider: previous.provider, voiceMap: previous.provider === 'xiaomi' ? previous.voiceMap : active.voiceMap,
  }, 'tts_provider.rollback', undefined, active.updatedAt);
});
