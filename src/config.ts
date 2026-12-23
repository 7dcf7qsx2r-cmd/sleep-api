import 'dotenv/config';

function intEnv(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** QUOTA_*=0 表示该类型不限次数 */
function quotaLimit(name: string, fallback: number): number {
  return intEnv(name, fallback);
}

function csvEnv(name: string, fallback: string[]): string[] {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

/** #5/#6 Only a unique, verified digest may override the existing vendor default. */
export function parseRadarDeviceUtcOffsets(raw?: string): ReadonlyMap<string, string> {
  const offsets = new Map<string, string>();
  const seen = new Set<string>();
  for (const entry of raw?.split(',') ?? []) {
    const [key, value, extra] = entry.trim().split('=');
    const digest = key.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(digest)) continue;
    // #6 Even a malformed repeat invalidates this device, regardless of order.
    // Never log entries or accept plain MAC addresses as configuration keys.
    if (seen.has(digest)) {
      offsets.delete(digest);
      continue;
    }
    seen.add(digest);
    if (key !== digest || extra !== undefined || !value ||
        !/^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/.test(value)) continue;
    offsets.set(digest, value);
  }
  return offsets;
}

function parseReviewPhones(raw: string | undefined): string[] {
  if (raw === '') return [];
  const source = raw ?? '13800138000';
  return source
    .split(',')
    .map((item) => item.replace(/\D/g, ''))
    .filter((digits) => /^1[3-9]\d{9}$/.test(digits))
    .map((digits) => `+86${digits}`);
}

function parseReviewCode(raw: string | undefined): string {
  if (raw === '') return '';
  const code = (raw ?? '888888').trim();
  return /^\d{6}$/.test(code) ? code : '';
}

const databaseUrl = process.env.DATABASE_URL ?? 'postgres://sleep:sleep@localhost:5432/sleep_api';
const nodeEnv = process.env.NODE_ENV ?? 'development';
const jwtSecret = process.env.JWT_SECRET ?? 'dev-only-jwt-secret-change-me';
const semanticPlanMode = process.env.COMPANION_SEMANTIC_PLAN_MODE?.trim();
const companionSemanticPlanMode: 'off' | 'shadow' | 'active' =
  semanticPlanMode === 'active' || semanticPlanMode === 'shadow' ? semanticPlanMode : 'off';

export const config = {
  port: intEnv('PORT', 8787),
  nodeEnv,
  databaseUrl,
  usePglite:
    process.env.USE_PGLITE === '1' ||
    process.env.USE_PGLITE === 'true' ||
    databaseUrl === 'pglite',
  pgliteDataDir: process.env.PGLITE_DATA_DIR ?? 'data/pglite',
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '30d',
  deepseekApiKey: process.env.DEEPSEEK_API_KEY ?? '',
  deepseekApiUrl: process.env.DEEPSEEK_API_URL ?? 'https://api.deepseek.com/v1/chat/completions',
  deepseekModel: process.env.DEEPSEEK_MODEL ?? 'deepseek-chat',
  companionSemanticPlanMode,
  siliconflowApiKey: process.env.SILICONFLOW_API_KEY ?? '',
  /** 小米 MiMo 朗读。后台未保存密钥时使用；语音识别仍只用 SiliconFlow。 */
  mimoApiKey: process.env.MIMO_API_KEY?.trim() ?? '',
  sentryDsn: process.env.SENTRY_DSN ?? '',
  /** 厂商推送雷达数据时的 Bearer Token；留空时拒绝推送。 */
  radarPushSecret: process.env.RADAR_PUSH_SECRET ?? '',
  radarVendorPushSecrets: {
    radar: process.env.RADAR_VENDOR_RADAR_PUSH_SECRET ?? '',
    thin_mattress: process.env.RADAR_VENDOR_THIN_MATTRESS_PUSH_SECRET ?? '',
  },
  /** 仅在厂商确认无偏移时间对应的时区后配置，如 +08:00。 */
  radarVendorUtcOffset: process.env.RADAR_VENDOR_UTC_OFFSET?.trim() ?? '',
  radarVendorDeviceUtcOffsets: parseRadarDeviceUtcOffsets(process.env.RADAR_VENDOR_DEVICE_UTC_OFFSETS),
  sms: {
    secretId: process.env.TENCENT_SMS_SECRET_ID ?? '',
    secretKey: process.env.TENCENT_SMS_SECRET_KEY ?? '',
    sdkAppId: process.env.TENCENT_SMS_SDK_APP_ID ?? '',
    signName: process.env.TENCENT_SMS_SIGN_NAME ?? '',
    templateId: process.env.TENCENT_SMS_TEMPLATE_ID ?? '',
    region: process.env.TENCENT_SMS_REGION ?? 'ap-guangzhou',
    mock: process.env.SMS_MOCK === '1' || process.env.SMS_MOCK === 'true',
    mockCode: process.env.SMS_MOCK_CODE ?? '123456',
    /** 应用商店审核号。REVIEW_SMS_PHONES 或 REVIEW_SMS_CODE 设为空字符串可关闭。 */
    reviewPhones: parseReviewPhones(process.env.REVIEW_SMS_PHONES),
    reviewCode: parseReviewCode(process.env.REVIEW_SMS_CODE),
    codeTtlSec: intEnv('SMS_CODE_TTL_SEC', 300),
    sendIntervalSec: intEnv('SMS_SEND_INTERVAL_SEC', 60),
    dailyLimitPerPhone: intEnv('SMS_DAILY_LIMIT_PER_PHONE', 10),
    hourlyLimitPerIp: intEnv('SMS_HOURLY_LIMIT_PER_IP', 20),
    maxAttempts: intEnv('SMS_MAX_VERIFY_ATTEMPTS', 5),
  },
  /** 微信开放平台 · 移动应用 OAuth */
  wechat: {
    appId: process.env.WECHAT_APP_ID ?? '',
    appSecret: process.env.WECHAT_APP_SECRET ?? '',
  },
  /** 微信小程序 · wx.login → jscode2session */
  wechatMp: {
    appId: process.env.WECHAT_MP_APP_ID ?? '',
    appSecret: process.env.WECHAT_MP_APP_SECRET ?? '',
  },
  quota: {
    guestChat: quotaLimit('QUOTA_GUEST_CHAT', 15),
    guestInterpret: quotaLimit('QUOTA_GUEST_INTERPRET', 2),
    guestStt: quotaLimit('QUOTA_GUEST_STT', 30),
    guestSttSeconds: quotaLimit('QUOTA_GUEST_STT_SECONDS', 1_200),
    guestTts: quotaLimit('QUOTA_GUEST_TTS', 60),
    guestTtsChars: quotaLimit('QUOTA_GUEST_TTS_CHARS', 30_000),
    userChat: quotaLimit('QUOTA_USER_CHAT', 80),
    userInterpret: quotaLimit('QUOTA_USER_INTERPRET', 10),
    userStt: quotaLimit('QUOTA_USER_STT', 120),
    userSttSeconds: quotaLimit('QUOTA_USER_STT_SECONDS', 7_200),
    userTts: quotaLimit('QUOTA_USER_TTS', 300),
    userTtsChars: quotaLimit('QUOTA_USER_TTS_CHARS', 180_000),
  },
  voice: {
    maxSttBytes: intEnv('VOICE_STT_MAX_BYTES', 2 * 1024 * 1024),
    maxSttDurationSec: intEnv('VOICE_STT_MAX_DURATION_SEC', 60),
    maxTtsChars: intEnv('VOICE_TTS_MAX_CHARS', 1_800),
    sttConcurrency: intEnv('VOICE_STT_CONCURRENCY', 4),
    ttsConcurrency: intEnv('VOICE_TTS_CONCURRENCY', 6),
    sttConcurrencyPerSubject: intEnv('VOICE_STT_CONCURRENCY_PER_SUBJECT', 1),
    ttsConcurrencyPerSubject: intEnv('VOICE_TTS_CONCURRENCY_PER_SUBJECT', 2),
  },
  guestMint: {
    perMinuteDevice: intEnv('GUEST_MINT_PER_MINUTE_DEVICE', 1),
    perDayDevice: intEnv('GUEST_MINT_PER_DAY_DEVICE', 20),
    perHourIp: intEnv('GUEST_MINT_PER_HOUR_IP', 30),
  },
  allowedOrigins: csvEnv('CORS_ALLOWED_ORIGINS', [
    'https://xmianai.com',
    'https://www.xmianai.com',
    'https://admin.xmianai.com',
  ]),
  /** 聚合推送（PRD 10.2）。未配置的通道发送时记为 skipped，不报错。 */
  push: {
    fcmServerKey: process.env.FCM_SERVER_KEY?.trim() ?? '',
    fcmProjectId: process.env.FCM_PROJECT_ID?.trim() ?? '',
    getuiAppId: process.env.GETUI_APP_ID?.trim() ?? '',
    getuiAppKey: process.env.GETUI_APP_KEY?.trim() ?? '',
    getuiMasterSecret: process.env.GETUI_MASTER_SECRET?.trim() ?? '',
    jpushAppKey: process.env.JPUSH_APP_KEY?.trim() ?? '',
    jpushMasterSecret: process.env.JPUSH_MASTER_SECRET?.trim() ?? '',
    apnsProduction: process.env.PUSH_APNS_PRODUCTION === '1',
  },
  mqttControl: {
    url: process.env.MQTT_CONTROL_URL?.trim() ?? '',
    adminToken: process.env.MQTT_ADMIN_TOKEN?.trim() ?? '',
  },
  alipay: {
    appId: process.env.ALIPAY_APP_ID?.trim() ?? '',
    appPrivateKey: process.env.ALIPAY_APP_PRIVATE_KEY?.trim() ?? '',
    alipayPublicKey: process.env.ALIPAY_PUBLIC_KEY?.trim() ?? '',
    notifyUrl: process.env.ALIPAY_NOTIFY_URL?.trim() ?? 'https://api.xmianai.com/shop/alipay/notify',
    gateway: process.env.ALIPAY_GATEWAY?.trim() || 'https://openapi.alipay.com/gateway.do',
  },
};

export function assertProductionConfig(): void {
  if (config.nodeEnv !== 'production') return;

  const failures: string[] = [];
  if (jwtSecret === 'dev-only-jwt-secret-change-me' || jwtSecret.length < 32) {
    failures.push('JWT_SECRET 必须是至少 32 位的生产密钥');
  }
  if (!config.siliconflowApiKey) {
    failures.push('SILICONFLOW_API_KEY 未配置');
  }
  if (config.allowedOrigins.length === 0 || config.allowedOrigins.some((origin) => !origin.startsWith('https://'))) {
    failures.push('CORS_ALLOWED_ORIGINS 必须仅包含 HTTPS 来源');
  }
  if (
    config.quota.guestStt <= 0
    || config.quota.guestTts <= 0
    || config.quota.guestSttSeconds <= 0
    || config.quota.guestTtsChars <= 0
  ) {
    failures.push('生产环境 guest 语音配额不得设为无限');
  }

  if (failures.length > 0) {
    throw new Error(`生产配置不安全：${failures.join('；')}`);
  }
}
