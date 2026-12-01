import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DeepSeekCallOptions } from '../src/lib/deepseek.js';

const dbDir = mkdtempSync(join(tmpdir(), 'sleep-api-semantic-test-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dbDir;
process.env.JWT_SECRET = 'semantic-plan-test-secret-at-least-32-chars';
process.env.DEEPSEEK_API_KEY = 'test-provider-key';
process.env.DEEPSEEK_API_URL = 'https://example.invalid/chat/completions';
process.env.COMPANION_SEMANTIC_PLAN_MODE = 'unrecognized-mode';

const { getOntologyCatalog } = await import('../src/domain/ontology/catalog.js');
const { companionSemanticInputSchema, planCompanionSemantics } = await import('../src/services/companionSemanticPlan.js');
const { checksum, ontologyVersion, schemaVersion } = getOntologyCatalog();

const input = {
  schemaVersion,
  ontologyVersion,
  ontologyChecksum: checksum,
  message: '帮我看看最近七天睡得怎么样。',
  history: [{ role: 'assistant', content: '很高兴你来聊聊。' }],
  mode: 'auto',
} as const;

const summary = { type: 'sleep.summary', days: 7 };
const summaryPlan = {
  responseStyle: 'explain', caseRelation: 'none', intents: ['sleep.query'], actions: [summary], risk: 'none',
};

const allow = async () => true;
const modelResponse = (value: unknown) => async () => ({
  text: JSON.stringify(value), isFallback: false, latencyMs: 12,
});
const run = (value: unknown, consultation?: Parameters<typeof planCompanionSemantics>[0]['consultation']) =>
  planCompanionSemantics(companionSemanticInputSchema.parse({ ...input, consultation }), 'active', allow, modelResponse(value));

test('语义规划关闭、版本或校验和不匹配时均不消耗预算或调用模型', async () => {
  const unexpected = async (): Promise<never> => assert.fail('unexpected dependency call');
  const request = companionSemanticInputSchema.parse(input);
  assert.deepEqual(await planCompanionSemantics(request, 'off', unexpected, unexpected), { kind: 'disabled', reason: 'off' });
  for (const delta of [{ schemaVersion: 2 }, { ontologyVersion: '2.0.0' }, { ontologyChecksum: '0'.repeat(64) }]) {
    assert.deepEqual(await planCompanionSemantics({ ...request, ...delta }, 'active', unexpected, unexpected), {
      kind: 'disabled', reason: 'incompatible_version',
    });
  }
});

test('请求接受受限上下文，拒绝额外个人信息或越界字段', () => {
  assert.ok(companionSemanticInputSchema.safeParse(input).success);
  for (const delta of [
    { message: ' '.repeat(5_000) + '问' },
    { history: Array(9).fill(input.history[0]) },
    { history: [{ role: 'assistant', content: '睡'.repeat(801) }] },
    { history: [{ role: 'system', content: '说明' }] },
    { consultation: { status: 'active', topic: '睡'.repeat(161) } },
    { consultation: { status: 'paused', topic: '多梦', question: '睡'.repeat(241) } },
    { ontologyChecksum: 'A'.repeat(64) },
    { userId: 'unneeded-user-id' },
  ]) {
    assert.equal(companionSemanticInputSchema.safeParse({ ...input, ...delta }).success, false);
  }
});

test('影子规划保留版本和校验和，并把历史作为模型数据发送', async () => {
  const request = companionSemanticInputSchema.parse(input);
  let actualOptions: DeepSeekCallOptions | undefined;
  const result = await planCompanionSemantics(request, 'shadow', allow, async (options) => {
    actualOptions = options;
    return { text: '```json\n' + JSON.stringify(summaryPlan) + '\n```', isFallback: false, latencyMs: 1 };
  });
  assert.deepEqual(result, { kind: 'plan', mode: 'shadow', schemaVersion, ontologyVersion, ontologyChecksum: checksum, plan: summaryPlan });
  assert.ok(actualOptions);
  const [system, user] = actualOptions.messages;
  assert.equal(actualOptions.messages.length, 2);
  assert.equal(system.role, 'system');
  assert.match(system.content, /dream\.interpret_request/);
  assert.equal(user.role, 'user');
  assert.deepEqual(JSON.parse(user.content), { message: input.message, history: input.history, mode: input.mode });
  assert.equal(actualOptions.timeoutMs, 3_000);
});

test('限流、模型不可用和无效 JSON 使用不同的降级原因', async () => {
  const request = companionSemanticInputSchema.parse(input);
  assert.deepEqual(await planCompanionSemantics(request, 'shadow', async () => false, async () => assert.fail()), {
    kind: 'fallback', mode: 'shadow', reason: 'quota_exceeded',
  });
  assert.deepEqual(await planCompanionSemantics(request, 'active', allow, async () => ({ text: '{}', isFallback: true, latencyMs: 1 })), {
    kind: 'fallback', mode: 'active', reason: 'model_unavailable',
  });
  assert.deepEqual(await planCompanionSemantics(request, 'active', allow, async () => ({ text: '说明：' + JSON.stringify(summaryPlan), isFallback: false, latencyMs: 1 })), {
    kind: 'fallback', mode: 'active', reason: 'invalid_plan',
  });
});

test('拒绝未知、重复、风险或澄清相冲突的行动及参数', async () => {
  for (const delta of [
    { actions: [{ type: 'hardware.wake' }] },
    { actions: [{ type: 'sleep.summary', days: 14 }] },
    { actions: [{ ...summary, userId: 'other-owner' }] },
    { actions: [{ type: 'dream.interpret', result: 'fabricated result' }] },
    { actions: [summary, summary] },
    { intents: ['sleep.query', 'sleep.query'] },
    { intents: ['unknown', 'sleep.query'] },
    { intents: ['education'] },
    { risk: 'possible', riskReason: 'self_harm' },
    { riskReason: 'overdose' },
    { clarify: '你说的是最近七天吗？' },
  ]) {
    assert.deepEqual(await run({ ...summaryPlan, ...delta }), { kind: 'fallback', mode: 'active', reason: 'invalid_plan' });
  }
  assert.equal((await run({ ...summaryPlan, actions: [], risk: 'possible', riskReason: 'self_harm' })).kind, 'plan');
});

test('校验咨询状态、案例关系、明确咨询控制和新案条件', async () => {
  const active = { status: 'active', topic: '多梦', question: '几点起床？' } as const;
  const paused = { ...active, status: 'paused' } as const;
  const continuation = { responseStyle: 'consult', caseRelation: 'continue', intents: ['assessment'], actions: [], risk: 'none' };
  const pause = { ...continuation, caseRelation: 'interrupt', intents: ['consult.control'], actions: [{ type: 'consult.pause' }] };
  const resume = { ...pause, caseRelation: 'continue', actions: [{ type: 'consult.resume' }] };
  assert.equal((await run(continuation, active)).kind, 'plan');
  assert.equal((await run(continuation, paused)).kind, 'fallback');
  assert.equal((await run(pause, active)).kind, 'plan');
  assert.equal((await run(pause, paused)).kind, 'fallback');
  assert.equal((await run(resume, paused)).kind, 'plan');
  assert.equal((await run(resume, active)).kind, 'fallback');
  assert.equal((await run(pause)).kind, 'fallback');
  assert.equal((await run({ ...pause, actions: [...pause.actions, { type: 'consult.finish' }] }, active)).kind, 'fallback');
  const newCase = { ...continuation, caseRelation: 'new_case' };
  assert.equal((await run(newCase, active)).kind, 'plan');
  assert.equal((await run({ ...newCase, responseStyle: 'explain' })).kind, 'fallback');
  assert.equal((await run({ ...newCase, intents: ['assessment', 'sleep.query'], actions: [summary] })).kind, 'fallback');
});

test('混合行动只接受独立的陪伴或知识问题', async () => {
  const answerOnly = '为什么醒来以后不记得刚做的梦？';
  assert.equal((await run({ ...summaryPlan, answerOnly })).kind, 'fallback');
  const mixed = { ...summaryPlan, intents: ['sleep.query', 'education'], answerOnly };
  assert.equal((await run(mixed)).kind, 'plan');
  assert.equal((await run({ ...mixed, actions: [] })).kind, 'fallback');
  assert.equal((await run({ ...mixed, responseStyle: 'consult' })).kind, 'fallback');
  assert.equal((await run({ ...mixed, answerOnly: '睡'.repeat(601) })).kind, 'fallback');
});

test('真实路由要求登录，只写独立限流计数，并对禁用、访客和超限短路', async (t) => {
  const [{ aiRoutes }, { config }, { closeDb, query }, { signToken }] = await Promise.all([
    import('../src/routes/ai.js'), import('../src/config.js'), import('../src/db/client.js'), import('../src/lib/jwt.js'),
  ]);
  const originalMode = config.companionSemanticPlanMode;
  t.after(async () => {
    config.companionSemanticPlanMode = originalMode;
    await closeDb();
    rmSync(dbDir, { recursive: true, force: true });
  });

  await query('CREATE TABLE users (id UUID PRIMARY KEY, status TEXT NOT NULL, deleted_at TIMESTAMPTZ)');
  await query(`CREATE TABLE rate_limit_buckets (
    key_hash TEXT NOT NULL, action TEXT NOT NULL, window_start TIMESTAMPTZ NOT NULL,
    request_count INT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (key_hash, action, window_start)
  )`);
  const userId = randomUUID();
  await query(`INSERT INTO users (id, status) VALUES ($1, 'active')`, [userId]);
  const user = await signToken({ sub: userId, type: 'user' });
  const guest = await signToken({ sub: randomUUID(), type: 'guest' });
  const request = (token?: string, payload: unknown = input) => aiRoutes.request('/companion-semantic-plan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(payload),
  });

  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: JSON.stringify(summaryPlan) } }],
  }));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.equal((await request()).status, 401);
  assert.equal(config.companionSemanticPlanMode, 'off');
  assert.deepEqual(await (await request(user)).json(), { kind: 'disabled', reason: 'off' });
  config.companionSemanticPlanMode = 'shadow';
  assert.deepEqual(await (await request(guest)).json(), { kind: 'disabled', reason: 'guest' });
  assert.deepEqual(await (await request(user, { ...input, ontologyVersion: '9.0.0' })).json(), { kind: 'disabled', reason: 'incompatible_version' });
  assert.equal((await request(user, { ...input, message: '睡'.repeat(5_001) })).status, 400);
  assert.equal((await request(user, { ...input, message: '睡'.repeat(30_000) })).status, 413);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal((await query('SELECT * FROM rate_limit_buckets')).rows.length, 0);

  const accepted = await request(user);
  assert.equal(accepted.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await accepted.json(), { kind: 'plan', mode: 'shadow', schemaVersion, ontologyVersion, ontologyChecksum: checksum, plan: summaryPlan });
  const bucket = (await query('SELECT key_hash, action, request_count FROM rate_limit_buckets')).rows[0];
  assert.match(bucket.key_hash, /^[0-9a-f]{64}$/);
  assert.equal(bucket.action, 'companion_semantic_plan');
  assert.equal(bucket.request_count, 1);
  await query(`UPDATE rate_limit_buckets SET request_count = 24 WHERE action = 'companion_semantic_plan'`);
  assert.deepEqual(await (await request(user)).json(), { kind: 'fallback', mode: 'shadow', reason: 'quota_exceeded' });
  assert.equal(fetchMock.mock.callCount(), 1);
});
