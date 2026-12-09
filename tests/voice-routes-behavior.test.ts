import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dbDir = mkdtempSync(join(tmpdir(), 'sleep-api-voice-test-'));
process.env.DATABASE_URL = 'pglite';
process.env.USE_PGLITE = '1';
process.env.MIMO_API_KEY = '';
process.env.PGLITE_DATA_DIR = dbDir;
process.env.SILICONFLOW_API_KEY = 'test-provider-key';
process.env.JWT_SECRET = 'voice-tests-only-secret-with-32-characters';
process.env.GUEST_MINT_PER_MINUTE_DEVICE = '1';
process.env.GUEST_MINT_PER_DAY_DEVICE = '20';
process.env.GUEST_MINT_PER_HOUR_IP = '30';
process.env.QUOTA_GUEST_TTS = '100';
process.env.QUOTA_GUEST_TTS_CHARS = '100000';
process.env.VOICE_TTS_CONCURRENCY_PER_SUBJECT = '1';

const [
  { aiRoutes },
  { authRoutes },
  { config },
  { closeDb, query },
  { signToken },
  { TTS_VOICE_STYLE_IDS },
] = await Promise.all([
  import('../src/routes/ai.js'),
  import('../src/routes/auth.js'),
  import('../src/config.js'),
  import('../src/db/client.js'),
  import('../src/lib/jwt.js'),
  import('../src/lib/ttsVoiceProfiles.js'),
]);

const originalFetch = globalThis.fetch;
let guestToken = '';

// 合法的短静音 MPEG Layer III 帧。由测试构造，不包含用户音频。
function mockMp3(marker = 0): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(417 * 8);
  for (let index = 0; index < bytes.length; index += 417) bytes.set([255, 251, 144, 0], index);
  bytes[bytes.length - 1] = marker;
  return bytes;
}

function authHeaders(token = guestToken): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

function ttsRequest(
  voiceStyleId: typeof TTS_VOICE_STYLE_IDS[number],
  token = guestToken,
  text = '同一段用于验证声线差异的晚安文案。',
  extra?: { operationId?: string; configVersion?: string; playbackId?: string },
): Promise<Response> {
  return aiRoutes.request('/tts/speech', {
    method: 'POST',
    headers: { ...authHeaders(token), ...(extra?.operationId ? { 'Idempotency-Key': extra.operationId } : {}) },
    body: JSON.stringify({ text, voiceStyleId, configVersion: extra?.configVersion, playbackId: extra?.playbackId, scene: 'bedtime' }),
  });
}

test.before(async () => {
  await (await import('../src/db/migrate.js')).runMigrations();
  guestToken = await signToken({ sub: randomUUID(), type: 'guest' });
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  await query('SELECT 1');
  await closeDb();
  rmSync(dbDir, { recursive: true, force: true });
});

test('guest mint 按设备限流并返回稳定 429', async () => {
  const request = () => authRoutes.request('/guest', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.8',
    },
    body: JSON.stringify({ deviceId: 'voice-route-test-device' }),
  });

  const first = await request();
  assert.equal(first.status, 200);
  const payload = await first.json() as { token: string };
  assert.ok(payload.token);
  guestToken = payload.token;

  const second = await request();
  assert.equal(second.status, 429);
  assert.equal((await second.json() as { error: string }).error, 'guest_rate_limited');
  assert.ok(Number(second.headers.get('retry-after')) > 0);
});

test('语音路由拒绝未认证、超大和伪造音频', async () => {
  const unauthorized = await aiRoutes.request('/tts/speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: '晚安',
      voiceStyleId: 'gentle_companion',
      scene: 'bedtime',
    }),
  });
  assert.equal(unauthorized.status, 401);

  const tooLarge = await aiRoutes.request('/stt/transcribe', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${guestToken}`,
      'Content-Type': 'multipart/form-data; boundary=x',
      'Content-Length': String(config.voice.maxSttBytes + 128 * 1024 + 1),
    },
    body: '--x--\r\n',
  });
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json() as { error: string }).error, 'audio_too_large');

  const form = new FormData();
  form.append('file', new File(['not an audio stream'], 'fake.wav', { type: 'audio/wav' }));
  const unsupported = await aiRoutes.request('/stt/transcribe', {
    method: 'POST',
    headers: { Authorization: `Bearer ${guestToken}` },
    body: form,
  });
  assert.equal(unsupported.status, 415);
  assert.equal((await unsupported.json() as { error: string }).error, 'audio_type_unsupported');
});

test('四声线只映射服务端白名单且模拟音频哈希互异', async () => {
  const providerBodies: Array<{ input: string; voice: string; speed: number }> = [];
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { input: string; voice: string; speed: number };
    providerBodies.push(body);
    const marker = mockMp3(providerBodies.length);
    return new Response(marker, {
      status: 200,
      headers: { 'X-Request-Id': `provider-${providerBodies.length}` },
    });
  };

  const hashes: string[] = [];
  for (const style of TTS_VOICE_STYLE_IDS) {
    const response = await ttsRequest(style);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-voice-style'), style);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.byteLength > 0);
    hashes.push(createHash('sha256').update(bytes).digest('hex'));
  }

  assert.equal(new Set(providerBodies.map((body) => body.voice)).size, 4);
  assert.equal(new Set(hashes).size, 4);
  assert.ok(providerBodies.every((body) => !/benjamin/i.test(body.voice)));
  assert.ok(providerBodies.every((body) => !body.input.includes('<|endofprompt|>')));
  assert.ok(providerBodies.every((body) => body.input === '同一段用于验证声线差异的晚安文案。'));
});

test('并发租约拒绝同主体第二个 TTS 且释放后恢复', async () => {
  let releaseProvider!: () => void;
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  globalThis.fetch = async () => {
    markEntered();
    await new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    return new Response(mockMp3(1), { status: 200 });
  };

  const firstPromise = ttsRequest('gentle_companion');
  await entered;
  const second = await ttsRequest('moon_rational');
  assert.equal(second.status, 429);
  assert.equal((await second.json() as { error: string }).error, 'voice_busy');

  releaseProvider();
  assert.equal((await firstPromise).status, 200);

  globalThis.fetch = async () => new Response(mockMp3(2), { status: 200 });
  assert.equal((await ttsRequest('moon_rational')).status, 200);
});

test('原子配额超限不继续调用供应商', async () => {
  const token = await signToken({ sub: randomUUID(), type: 'guest' });
  const previousCountLimit = config.quota.guestTts;
  config.quota.guestTts = 1;
  let providerCalls = 0;
  globalThis.fetch = async () => {
    providerCalls += 1;
    return new Response(mockMp3(), { status: 200 });
  };

  try {
    assert.equal((await ttsRequest('gentle_companion', token)).status, 200);
    const denied = await ttsRequest('gentle_companion', token);
    assert.equal(denied.status, 429);
    assert.equal((await denied.json() as { error: string }).error, 'voice_quota_exceeded');
    assert.equal(providerCalls, 1);
  } finally {
    config.quota.guestTts = previousCountLimit;
  }
});

test('供应商错误正文不透传，断连会中止上游请求', async () => {
  const errorToken = await signToken({ sub: randomUUID(), type: 'guest' });
  globalThis.fetch = async () => new Response('SECRET provider internal detail', {
    status: 500,
    headers: { 'X-Request-Id': 'safe-trace-id' },
  });
  const failed = await ttsRequest('gentle_companion', errorToken);
  assert.equal(failed.status, 503);
  const failedText = await failed.text();
  assert.match(failedText, /voice_provider_unavailable/);
  assert.doesNotMatch(failedText, /SECRET|internal detail/);

  const abortToken = await signToken({ sub: randomUUID(), type: 'guest' });
  let upstreamSignal: AbortSignal | undefined;
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  globalThis.fetch = async (_input, init) => {
    upstreamSignal = init?.signal ?? undefined;
    markEntered();
    return new Promise<Response>((_resolve, reject) => {
      upstreamSignal?.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'));
      }, { once: true });
    });
  };

  const controller = new AbortController();
  const request = new Request('http://local/tts/speech', {
    method: 'POST',
    headers: authHeaders(abortToken),
    body: JSON.stringify({
      text: '这次请求会在断连时取消。',
      voiceStyleId: 'gentle_companion',
      scene: 'bedtime',
    }),
    signal: controller.signal,
  });
  const responsePromise = aiRoutes.fetch(request);
  await entered;
  controller.abort();
  const cancelled = await responsePromise;
  assert.equal(cancelled.status, 408);
  assert.equal((await cancelled.json() as { error: string }).error, 'request_cancelled');
  assert.equal(upstreamSignal?.aborted, true);
});

function sttFixtureForm(name: string, type = 'audio/mp4'): FormData {
  const bytes = readFileSync(join(import.meta.dirname, 'fixtures', 'stt', name));
  const form = new FormData();
  form.append('file', new File([bytes], 'voice.m4a', { type }));
  return form;
}

async function sttUsage(token: string): Promise<{ count: number; seconds: number }> {
  const sub = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).sub as string;
  const rows = await query<{ stt_count: number; stt_seconds: number }>(
    `SELECT stt_count, stt_seconds FROM ai_usage_daily WHERE subject_id = $1 AND usage_date = CURRENT_DATE`,
    [sub],
  );
  return { count: rows.rows[0]?.stt_count ?? 0, seconds: rows.rows[0]?.stt_seconds ?? 0 };
}

test('STT 接受 iOS M4A 与华为 3gp4 品牌录音，并清洗 SenseVoice 标签与表情', async () => {
  const token = await signToken({ sub: randomUUID(), type: 'guest' });
  const providerTypes: string[] = [];
  globalThis.fetch = async (_input, init) => {
    const file = (init?.body as FormData).get('file') as File;
    providerTypes.push(file.type);
    return Response.json({ text: '<|zh|><|NEUTRAL|>今天晚上睡得怎么样？😊' });
  };

  for (const name of ['ios-m4a-brand.m4a', 'android-3gp-brand.m4a']) {
    const response = await aiRoutes.request('/stt/transcribe', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: sttFixtureForm(name),
    });
    assert.equal(response.status, 200, name);
    assert.deepEqual(await response.json(), { text: '今天晚上睡得怎么样？', quality: 'unknown' });
  }
  assert.deepEqual(providerTypes, ['audio/mp4', 'audio/mp4']);
  assert.equal((await sttUsage(token)).count, 2);
});

test('STT 无语音返回 no_speech，不扣额度也不触发熔断', async () => {
  const token = await signToken({ sub: randomUUID(), type: 'guest' });
  globalThis.fetch = async () => Response.json({ text: ' 😊 ' });

  for (let i = 0; i < 3; i += 1) {
    const response = await aiRoutes.request('/stt/transcribe', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: sttFixtureForm('android-3gp-brand.m4a', 'video/3gpp'),
    });
    assert.equal(response.status, 422);
    assert.equal((await response.json() as { error: string }).error, 'no_speech');
  }
  assert.deepEqual(await sttUsage(token), { count: 0, seconds: 0 });

  const throttled = await aiRoutes.request('/stt/transcribe', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: sttFixtureForm('ios-m4a-brand.m4a'),
  });
  assert.equal(throttled.status, 429);
  assert.equal((await throttled.json() as { error: string }).error, 'voice_attempt_limited');
  globalThis.fetch = async () => Response.json({ text: '你好' });
  const another = await signToken({ sub: randomUUID(), type: 'guest' });
  const ok = await aiRoutes.request('/stt/transcribe', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + another },
    body: sttFixtureForm('ios-m4a-brand.m4a', 'audio/x-m4a'),
  });
  assert.equal(ok.status, 200);
});

test('MiMo 切换后仍能按朗读快照合成并隔离熔断和统计', async () => {
  const settings = await import('../src/services/ttsProviderSettings.js');
  const circuit = await import('../src/services/providerCircuit.js');
  const { getVoiceMetricsSummary } = await import('../src/services/voiceMetrics.js');
  const initial = await settings.getTtsProviderPublic();
  const old = await settings.getResolvedTtsProvider();
  const snapshot = await settings.updateTtsProviderSettings({
    provider: 'xiaomi', voiceMap: initial.voiceMap, xiaomiApiKey: 'fixture-xiaomi-key',
  });
  const hits: string[] = [];
  globalThis.fetch = async (url, init) => {
    hits.push(String(url));
    if (String(url).includes('xiaomimimo')) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.messages[1].content, '（不要自行停药）请与医生确认。');
      return Response.json({ choices: [{ message: { audio: { data: Buffer.from(mockMp3()).toString('base64') } } }] });
    }
    return new Response(mockMp3());
  };
  for (let i = 0; i < 5; i += 1) circuit.recordVoiceProviderResult(old.circuitKey, false);
  const token = await signToken({ sub: randomUUID(), type: 'guest' });
  try {
    const opts = { configVersion: snapshot.promptVersion, playbackId: 'story_fixture' };
    assert.equal((await ttsRequest('gentle_companion', token, '（不要自行停药）请与医生确认。', { ...opts, operationId: 'chunk_0' })).status, 200);
    await settings.updateTtsProviderSettings({ provider: 'siliconflow', voiceMap: initial.voiceMap });
    const pinned = await ttsRequest('gentle_companion', token, '（不要自行停药）请与医生确认。', { ...opts, operationId: 'chunk_1' });
    assert.equal(pinned.status, 200);
    assert.equal(pinned.headers.get('X-Tts-Provider'), 'xiaomi');
    assert.equal(pinned.headers.get('X-Tts-Prompt-Version'), snapshot.promptVersion);
    assert.equal(hits.length, 2);
    assert.ok(hits.every((url) => url.includes('xiaomimimo')));
    const current = await ttsRequest('gentle_companion', token);
    assert.equal(current.status, 503);
    assert.equal(hits.length, 2);
    const metrics = await getVoiceMetricsSummary(24);
    assert.ok(metrics.providerAttempts.some((row) => (row as { provider: string }).provider === 'xiaomi'));
  } finally {
    circuit.recordVoiceProviderResult(old.circuitKey, true);
    await settings.updateTtsProviderSettings({ provider: 'siliconflow', voiceMap: initial.voiceMap, clearXiaomiApiKey: true });
  }
});

test('合成失败释放预留。同一片段重试只结算一次，换正文将被拒绝', async () => {
  const subject = randomUUID();
  const token = await signToken({ sub: subject, type: 'guest' });
  const operation = { operationId: 'same_fragment' };
  let attempts = 0;
  globalThis.fetch = async () => new Response(attempts++ === 0 ? 'not an MP3' : mockMp3());
  const request = () => ttsRequest('gentle_companion', token, '这是一段需要重试的朗读。', operation);
  const usage = async () => (await query<{ tts_count: number }>('SELECT tts_count FROM ai_usage_daily WHERE subject_id = $1', [subject])).rows[0]?.tts_count;
  assert.equal((await request()).status, 503);
  assert.equal(await usage(), 0);
  assert.equal((await request()).status, 200);
  assert.equal((await request()).status, 200);
  assert.equal(await usage(), 1);
  assert.equal((await ttsRequest('gentle_companion', token, '内容不同。', operation)).status, 409);
  assert.equal(attempts, 3);
});

test('管理端试合成失败保留草稿和现用配置，随后可启用并回退', async () => {
  const { adminTtsProviderRoutes } = await import('../src/routes/admin/ttsProvider.js');
  const { signAdminToken } = await import('../src/lib/adminJwt.js');
  const { getTtsProviderPublic } = await import('../src/services/ttsProviderSettings.js');
  const { rows: [role] } = await query<{ id: string }>(
    "INSERT INTO admin_roles (name, permissions_json) VALUES ('voice-fixture-admin', '[\"settings:admin\"]') RETURNING id",
  );
  const { rows: [admin] } = await query<{ id: string }>(
    "INSERT INTO admin_users (username, password_hash, role_id) VALUES ('voice-fixture-admin', 'unused', $1) RETURNING id", [role!.id],
  );
  const token = await signAdminToken({ sub: admin!.id, role: 'voice-fixture-admin', permissions: ['settings:admin'] });
  const current = await getTtsProviderPublic();
  const fixtureSecret = 'voice-fixture-key';
  const request = (path: string, method: string, data?: unknown) => adminTtsProviderRoutes.request(path, {
    headers: authHeaders(token), method, body: data == null ? undefined : JSON.stringify(data),
  });
  const save = await request('/draft', 'PUT', { provider: 'xiaomi', xiaomiApiKey: fixtureSecret, voiceMap: current.voiceMap });
  assert.equal(save.status, 200);
  const { revision } = await save.json() as { revision: string };
  const draft = await request('/draft', 'GET');
  assert.equal(draft.status, 200);
  assert.doesNotMatch(await draft.text(), new RegExp(fixtureSecret));
  assert.equal((await getTtsProviderPublic()).promptVersion, current.promptVersion);

  globalThis.fetch = async () => new Response(null, { status: 401 });
  assert.equal((await request('/activate', 'POST', { revision })).status, 422);
  assert.equal((await getTtsProviderPublic()).promptVersion, current.promptVersion);
  assert.equal((await (await request('/draft', 'GET')).json() as { revision: string }).revision, revision);

  globalThis.fetch = async (url) => String(url).includes('xiaomimimo')
    ? Response.json({ choices: [{ message: { audio: { data: Buffer.from(mockMp3()).toString('base64') } } }] })
    : new Response(mockMp3());
  const enabled = await request('/activate', 'POST', { revision });
  assert.equal(enabled.status, 200);
  assert.equal((await enabled.json() as { provider: string }).provider, 'xiaomi');
  assert.equal(await (await request('/draft', 'GET')).json(), null);
  assert.equal((await request('/activate', 'POST', { revision })).status, 409);
  assert.equal((await request('/rollback', 'POST')).status, 200);
  assert.equal((await getTtsProviderPublic()).promptVersion, current.promptVersion);
  const { rows } = await query<{ action: string }>(
    'SELECT action, after_json FROM admin_audit_logs WHERE admin_user_id = $1 ORDER BY created_at', [admin!.id],
  );
  assert.deepEqual(rows.map((row) => row.action), ['tts_provider.activate', 'tts_provider.rollback']);
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(fixtureSecret));
  globalThis.fetch = originalFetch;
});

test('旧手机鼾声只留作追溯，保留设备结果，声音同步只接收标量元数据', async () => {
  const { projectSleepAudioSyncData } = await import('../src/services/sleepAudioProjection.js');
  const source = [
    { primarySource: 'phone_audio', snoreMinutes: 7, snoreEvents: 9 },
    { primarySource: 'radar', snoreMinutes: 3, fieldSources: { snore: { source: 'radar' } } },
  ];
  const [phone, radar] = projectSleepAudioSyncData('sleep_nights', source) as Array<Record<string, unknown>>;
  assert.equal(phone?.snoreMinutes, undefined);
  assert.deepEqual(phone?.legacyPhoneAudio, { snoreMinutes: 7, snoreEvents: 9 });
  assert.deepEqual(radar, source[1]);
  assert.equal(source[0]?.snoreMinutes, 7);
  assert.deepEqual(projectSleepAudioSyncData('sleep_audio_clips', { localUri: 'file:///sample.m4a' }), []);
  const [clip] = projectSleepAudioSyncData('sleep_audio_clips', [{
    id: 'clip-fixture', localUri: 'file:///sample.m4a', candidate: { confidence: 0.9 },
    durationMillis: 500, sessionId: { rawAudio: 'test-bytes' }, type: 'snore', confidence: 0.9,
  }]) as Array<Record<string, unknown>>;
  assert.equal(clip?.localUri, undefined);
  assert.equal(clip?.candidate, undefined);
  assert.equal(clip?.analysisStatus, 'legacy_heuristic');
  assert.equal(clip?.sessionId, '');
  assert.equal(clip?.durationMillis, 500);
  assert.equal(clip?.confidence, 0);
});

test('跨日过期预留只冲回实际预留日', async () => {
  const { reserveVoiceQuota, reapVoiceQuota } = await import('../src/services/voiceQuota.js');
  const subjectId = randomUUID();
  const held = await reserveVoiceQuota({
    subjectType: 'guest', subjectId, feature: 'tts', operationId: 'expiry', payloadHash: 'fixture', units: 100,
  });
  assert.equal(held.ok, true);
  if (!held.ok) return;
  await query("UPDATE voice_quota_reservations SET usage_date = CURRENT_DATE - 1, expires_at = NOW() - INTERVAL '2 seconds' WHERE subject_id = $1", [subjectId]);
  await query('UPDATE ai_usage_daily SET usage_date = CURRENT_DATE - 1 WHERE subject_id = $1', [subjectId]);
  await query("INSERT INTO ai_usage_daily (subject_type, subject_id, tts_count, tts_chars) VALUES ('guest', $1, 1, 9)", [subjectId]);
  await reapVoiceQuota();
  assert.equal(await held.settle(true), false);
  const { rows } = await query('SELECT tts_count, tts_chars FROM ai_usage_daily WHERE subject_id = $1 ORDER BY usage_date', [subjectId]);
  assert.deepEqual(rows, [{ tts_count: 0, tts_chars: 0 }, { tts_count: 1, tts_chars: 9 }]);
});

test('无长度头的超大 multipart 和重复文件均被拒绝，Web 允许幂等及版本响应头', async () => {
  const { createApp } = await import('../src/app.js');
  let paidCalls = 0;
  globalThis.fetch = async () => { paidCalls += 1; return Response.json({ text: 'test' }); };
  const oversized = new FormData();
  oversized.append('oversized', 'a'.repeat(config.voice.maxSttBytes + 128 * 1024));
  assert.equal((await aiRoutes.request('/stt/transcribe', {
    method: 'POST', headers: { Authorization: 'Bearer ' + guestToken }, body: oversized,
  })).status, 413);
  const duplicate = sttFixtureForm('ios-m4a-brand.m4a');
  duplicate.append('file', new Blob(['duplicate']));
  assert.equal((await aiRoutes.request('/stt/transcribe', {
    method: 'POST', headers: { Authorization: 'Bearer ' + guestToken }, body: duplicate,
  })).status, 400);
  const app = createApp();
  const preflight = await app.request('/ai/tts/speech', { method: 'OPTIONS', headers: {
    Origin: 'https://xmianai.com', 'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'content-type,authorization,x-request-id,idempotency-key',
  } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /Idempotency-Key/i);
  const health = await app.request('/health/providers', { headers: { Origin: 'https://xmianai.com' } });
  assert.match(health.headers.get('access-control-expose-headers') ?? '', /X-Tts-Prompt-Version/i);
  assert.equal(paidCalls, 0);
});
