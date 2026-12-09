import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';

process.env.DATABASE_URL = 'pglite';
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = mkdtempSync(join(tmpdir(), 'sleep-api-voice-stream-'));
process.env.DASHSCOPE_API_KEY = '';
process.env.MIMO_API_KEY = '';

const [db, migration, settings, tts, { aiRoutes }, { signToken }, { installRealtimeAsr }, { openAliyunAsr }, quota] = await Promise.all([
  import('../src/db/client.js'), import('../src/db/migrate.js'), import('../src/services/voiceStreamControl.js'),
  import('../src/services/ttsProviderSettings.js'), import('../src/routes/ai.js'), import('../src/lib/jwt.js'),
  import('../src/services/realtimeAsrGateway.js'), import('../src/lib/aliyunRealtimeAsr.js'), import('../src/services/voiceQuota.js'),
]);
const audit = async () => {};
const fetchBefore = globalThis.fetch;
const testUser = randomUUID();
let token: string;
let guest: string;

test.before(async () => {
  await migration.runMigrations();
  await migration.runMigrations();
  await db.query('INSERT INTO users(id, username, password_hash) VALUES($1, $2, $3)', [testUser, 'test-voice-stream', '!']);
  token = await signToken({ sub: testUser, type: 'user' });
  guest = await signToken({ sub: randomUUID(), type: 'guest' });
});

test.after(async () => { globalThis.fetch = fetchBefore; await db.closeDb(); });

test('流式朗读默认关，仅测试账号可见。校验 PCM 顺序、版本和结算', async () => {
  const baseline = await settings.getTtsStreamSettings();
  assert.equal(baseline.rollout.mode, 'off');
  const original = await tts.getTtsProviderPublic();
  const xiaomi = await tts.updateTtsProviderSettings({ provider: 'xiaomi', voiceMap: original.voiceMap, xiaomiApiKey: 'sk-test-only-mimo-1234' });
  await settings.updateTtsStreamSettings({ mode: 'test', userIds: [testUser] }, baseline.revision, { ok: true, stage: 'end' }, audit);
  const operation = randomUUID();
  const request = (bearer: string) => aiRoutes.request('/tts/stream', {
    method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', 'Idempotency-Key': operation },
    body: JSON.stringify({ text: '（每次五分钟）先做三次。', scene: 'chat', voiceStyleId: 'gentle_companion',
      configVersion: xiaomi.promptVersion, playbackId: 'mock-playback-id' }),
  });
  let upstream = 0;
  globalThis.fetch = async (_url, init) => {
    upstream += 1;
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.stream, true);
    assert.equal(payload.audio.format, 'pcm16');
    assert.match(payload.messages[1].content, /每次五分钟/);
    const frame = (audio: string) => `data: ${JSON.stringify({ choices: [{ delta: { audio: { data: audio } } }] })}\n\n`;
    return new Response(frame('AQID') + frame('BAUG') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    assert.equal((await request(guest)).status, 403);
    const response = await request(token);
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    const body = await response.text();
    assert.match(body, /event: start[\s\S]*event: audio[\s\S]*"sequence":0[\s\S]*event: audio[\s\S]*"sequence":1[\s\S]*event: end/);
    const samples = [...body.matchAll(/"audio":"([^"]+)"/g)].map((match) => Buffer.from(match[1], 'base64'));
    assert.deepEqual(Buffer.concat(samples), Buffer.from([1, 2, 3, 4, 5, 6]));
    assert.equal(upstream, 1);
    assert.equal((await db.query('SELECT state FROM voice_quota_reservations WHERE operation_id=$1', [operation])).rows[0]?.state, 'committed');
  } finally { globalThis.fetch = fetchBefore; }
});

test('实时识别草稿默认关闭，试识别后发布，模拟供应商 WS 收到 PCM 和结束指令', { timeout: 15_000 }, async () => {
  const baseline = await settings.getAsrManagementSettings();
  assert.equal(baseline.active.provider, 'siliconflow');
  const key = 'test-only-aliyun-key-2468';
  const draft = await settings.saveAsrDraft({ provider: 'aliyun', region: 'cn-beijing', workspaceId: 'llm-test', apiKey: key,
    rollout: { mode: 'test', userIds: [testUser] } }, null, audit);
  assert.ok(draft.draft?.revision);
  const revision = draft.draft.revision;
  assert.equal(draft.draft.keyLast4, '2468');
  assert.equal(JSON.stringify(draft).includes(key), false);
  assert.equal(JSON.stringify((await db.query("SELECT draft FROM voice_stream_settings WHERE feature='stt'")).rows).includes(key), false);
  await assert.rejects(() => settings.activateAsr(revision, baseline.revision, audit), settings.VoiceSettingsConflict);
  await settings.saveAsrProbe(revision, key, { ok: true, stage: 'final' });
  const active = await settings.activateAsr(revision, baseline.revision, audit);

  const vendor = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let frames = 0;
  let finished = false;
  vendor.on('connection', (socket) => {
    let taskId = '';
    const send = (event: string, payload: object = {}) => socket.send(JSON.stringify({ header: { event, task_id: taskId }, payload }));
    socket.on('message', (raw, binary) => {
      if (binary) {
        frames += 1;
        if (frames === 1) send('result-generated', { output: { sentence: { begin_time: 0, text: '小眠', sentence_end: false } } });
        return;
      }
      const body = JSON.parse(raw.toString());
      if (body.header.action === 'run-task') {
        assert.equal(body.payload.model, 'paraformer-realtime-v2');
        assert.equal(body.payload.parameters.sample_rate, 16000);
        taskId = body.header.task_id;
        send('task-started');
      } else {
        assert.equal(body.header.action, 'finish-task');
        finished = true;
        for (const [begin_time, text] of [[300, '听得清。'], [0, '小眠，'], [0, '小眠，']]) {
          send('result-generated', { output: { sentence: { begin_time, text, sentence_end: true } }, usage: { duration: 2 } });
        }
        send('task-finished');
      }
    });
  });
  await once(vendor, 'listening');
  const server = createServer();
  installRealtimeAsr(server, (input) => openAliyunAsr(input, (url, options) => {
    assert.equal(url, 'wss://llm-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference');
    assert.equal((options.headers as Record<string, string>).Authorization, `Bearer ${key}`);
    return new WebSocket(`ws://127.0.0.1:${(vendor.address() as AddressInfo).port}`, options);
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ai/stt/realtime`;
  function record(bearer: string, operationId: string) {
    return new Promise<Array<{ type: string; text?: string; reason?: string }>>((resolve, reject) => {
      const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${bearer}` } });
      const messages: Array<{ type: string; text?: string; reason?: string }> = [];
      socket.on('error', reject);
      socket.on('close', () => resolve(messages));
      socket.on('open', () => socket.send(JSON.stringify({ type: 'start', captureId: operationId, consentRevision: settings.ASR_CONSENT_REVISION })));
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        messages.push(message);
        if (message.type === 'ready') {
          for (let i = 0; i < 11; i += 1) socket.send(Buffer.alloc(3200));
          socket.send(JSON.stringify({ type: 'finish' }));
        }
      });
    });
  }
  try {
    const operationId = 'asr_rt_' + randomUUID();
    await assert.rejects(() => record('unavailable-token', operationId), /401/);
    assert.equal((await record(guest, operationId))[0]?.reason, 'disabled');
    const received = await record(token, operationId);
    assert.ok(received.some((event) => event.type === 'partial' && event.text === '小眠'));
    assert.deepEqual(received.filter((event) => event.type === 'final').map((event) => event.text), ['小眠，听得清。']);
    assert.equal(frames, 11);
    assert.ok(finished);
    const row = (await db.query('SELECT state, units FROM voice_quota_reservations WHERE operation_id=$1', [operationId])).rows[0];
    assert.deepEqual(row, { state: 'committed', units: 2 });
    assert.deepEqual(await quota.reserveVoiceQuota({ subjectType: 'user', subjectId: testUser, feature: 'stt', operationId,
      units: 2, payloadHash: 'wav-hash', requireNewResult: true, predecessorHash: quota.realtimeAsrDigest(operationId) }),
    { ok: false, reason: 'completed' });
    const reverted = await settings.activateAsr(null, active.revision, audit);
    assert.equal(reverted.active.provider, 'siliconflow');
    assert.equal((await record(token, 'asr_rt_' + randomUUID()))[0]?.reason, 'disabled');
  } finally {
    vendor.close();
    server.close();
  }
});

test('整段识别用同一录音重开已退回的预留，只结算一次', async () => {
  const operationId = 'asr_rt_' + randomUUID();
  const input = { subjectType: 'user' as const, subjectId: testUser, feature: 'stt' as const, operationId };
  const baseline = (await db.query('SELECT stt_count, stt_seconds FROM ai_usage_daily WHERE subject_id=$1', [testUser])).rows[0];
  const marker = quota.realtimeAsrDigest(operationId);
  const live = await quota.reserveVoiceQuota({ ...input, units: 1, payloadHash: marker });
  assert.ok(live.ok);
  assert.equal(await live.extendStt(4), true);
  assert.equal(await live.settle(false), true);
  const batch = await quota.reserveVoiceQuota({ ...input, units: 3, payloadHash: 'verified-wav', predecessorHash: marker, requireNewResult: true });
  assert.ok(batch.ok);
  assert.equal(await batch.settle(true), true);
  const consumed = (await db.query('SELECT stt_count, stt_seconds FROM ai_usage_daily WHERE subject_id=$1', [testUser])).rows[0];
  assert.equal(Number(consumed.stt_count) - Number(baseline.stt_count), 1);
  assert.equal(Number(consumed.stt_seconds) - Number(baseline.stt_seconds), 3);
});
