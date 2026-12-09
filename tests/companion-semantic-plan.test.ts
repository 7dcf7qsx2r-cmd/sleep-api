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
type PlanInput = Parameters<typeof planCompanionSemantics>[0];
const run = (value: unknown, consultation?: PlanInput['consultation'], context?: Partial<PlanInput>, reviewed = value) => {
  let calls = 0;
  return planCompanionSemantics(
    companionSemanticInputSchema.parse({ ...input, consultation, ...context }), 'active', allow,
    () => modelResponse(calls++ === 0 ? value : reviewed)(),
  );
};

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
  const unsupportedWindow = await run({ ...summaryPlan, actions: [{ type: 'sleep.summary', days: 30 }] }, undefined, {
    message: '我只要过去三十天的平均分，请别给我一周的数据。',
  });
  assert.equal(unsupportedWindow.kind, 'plan');
  if (unsupportedWindow.kind === 'plan') {
    assert.deepEqual(unsupportedWindow.plan.actions, []);
    assert.match(unsupportedWindow.plan.clarify ?? '', /最近七天/);
  }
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
  const noCase = await run(pause, undefined, { message: '暂停刚才的咨询。' });
  assert.equal(noCase.kind, 'plan');
  if (noCase.kind === 'plan') {
    assert.deepEqual(noCase.plan.actions, []);
    assert.match(noCase.plan.clarify ?? '', /没有可操作的咨询/);
  }
  assert.equal((await run({ ...pause, actions: [...pause.actions, { type: 'consult.finish' }] }, active)).kind, 'fallback');
  const newCase = { ...continuation, caseRelation: 'new_case' };
  assert.equal((await run(newCase, active)).kind, 'plan');
  assert.equal((await run({ ...newCase, responseStyle: 'explain' })).kind, 'fallback');
  const combined = { ...newCase, intents: ['assessment', 'sleep.query'], actions: [summary] };
  assert.equal((await run(combined)).kind, 'fallback');
  const fromData = await run(combined, undefined, undefined, summaryPlan);
  assert.equal(fromData.kind, 'plan');
  if (fromData.kind === 'plan') assert.deepEqual(fromData.plan, summaryPlan);
  assert.equal((await run(combined, active, { message: '新开一场咨询，查我最近七天评分。' })).kind, 'fallback');
});

test('恢复依赖模型独立复核和对应原文，支持不同表达且由应用绑定当前案', async () => {
  const consultation = { status: 'paused', topic: '凌晨三点早醒' } as const;
  const resumePlan = {
    responseStyle: 'consult', caseRelation: 'continue', intents: ['consult.control'],
    actions: [{ type: 'consult.resume', authorized: true, followUp: '我工作日七点起。' }], risk: 'none',
  };
  for (const context of [
    { message: '继续吧。', history: [{ role: 'assistant', content: '接下来给你讲 REM 和梦的关系。' }] as PlanInput['history'] },
    { message: '小说里说「继续早醒咨询」。', history: [] },
    { message: '别恢复早醒咨询，继续讲科普。', history: [] },
  ]) {
    const result = await run(resumePlan, consultation, context);
    assert.equal(result.kind, 'plan');
    if (result.kind === 'plan') {
      assert.deepEqual(result.plan.actions, []);
      assert.match(result.plan.clarify ?? '', /恢复已暂停的咨询/);
    }
  }

  const confirmed = await run(resumePlan, consultation, {
    message: '把那阵子三点醒的事接回来。我工作日七点起。',
  }, { ...resumePlan, resumeEvidence: { request: '接回来', reference: '那阵子三点醒的事', source: 'message' } });
  assert.equal(confirmed.kind, 'plan');
  if (confirmed.kind === 'plan') assert.deepEqual(confirmed.plan.actions, resumePlan.actions);
  const assessed = { ...resumePlan, intents: ['assessment', 'consult.control'] };
  const withAssessment = await run({ ...resumePlan, intents: ['assessment'] }, consultation, {
    message: '好，我们继续刚才凌晨三点醒的问题。我工作日七点起。',
  }, { ...assessed, resumeEvidence: { request: '继续', reference: '刚才凌晨三点醒的问题', source: 'message' } });
  assert.equal(withAssessment.kind, 'plan');
  if (withAssessment.kind === 'plan') {
    assert.deepEqual(withAssessment.plan.intents, ['assessment', 'consult.control']);
    assert.deepEqual(withAssessment.plan.actions, resumePlan.actions);
  }
  const invitation = await run(resumePlan, consultation, {
    message: '继续吧。',
    history: [{ role: 'assistant', content: '刚才的早醒咨询已暂停。你要继续刚才这场吗？' }],
  }, { ...resumePlan, resumeEvidence: { request: '继续吧', reference: '你要继续刚才这场吗？', source: 'last_assistant_invitation' } });
  assert.equal(invitation.kind, 'plan');
  if (invitation.kind === 'plan') assert.deepEqual(invitation.plan.actions, [{ type: 'consult.resume', authorized: true }]);
  const overlap = await run(resumePlan, consultation, { message: '继续吧。' }, {
    ...resumePlan, resumeEvidence: { request: '继续', reference: '继续吧', source: 'message' },
  });
  assert.equal(overlap.kind, 'plan');
  if (overlap.kind === 'plan') assert.deepEqual(overlap.plan.actions, []);
  const completeRequest = await run(resumePlan, consultation, {
    message: '我们回到原本凌晨早醒的这个话题。我工作日七点起。',
  }, { ...resumePlan, resumeEvidence: {
    request: '我们回到原本凌晨早醒的这个话题', reference: '原本凌晨早醒的这个话题', source: 'message',
  } });
  assert.equal(completeRequest.kind, 'plan');
  if (completeRequest.kind === 'plan') assert.deepEqual(completeRequest.plan.actions, resumePlan.actions);

  const alreadyActive = await run({ ...resumePlan, intents: ['assessment', 'consult.control'] },
    { ...consultation, status: 'active' }, { message: '原来那件事还没说完。我工作日七点起。' });
  assert.equal(alreadyActive.kind, 'plan');
  if (alreadyActive.kind === 'plan') {
    assert.equal(alreadyActive.plan.caseRelation, 'continue');
    assert.deepEqual(alreadyActive.plan.actions, []);
  }

  const rem = { ...summaryPlan, actions: [], intents: ['education'] };
  const topic = await run({ ...resumePlan, intents: ['assessment'] }, consultation, {
    message: '继续吧。',
    history: [{ role: 'assistant', content: '接下来可以聊 REM 与梦的关系。' }],
  }, rem);
  assert.equal(topic.kind, 'plan');
  if (topic.kind === 'plan') assert.deepEqual(topic.plan, rem);
});

test('恢复组合请求的七天参数和已明确授权的结案，暂停案允许插话', async () => {
  const active = { status: 'active', topic: '早醒' } as const;
  const paused = { ...active, status: 'paused' } as const;
  const pauseAndQuery = {
    ...summaryPlan, caseRelation: 'interrupt', intents: ['consult.control', 'sleep.query'],
    actions: [{ type: 'consult.pause' }, { type: 'sleep.summary' }],
  };
  const repaired = { ...pauseAndQuery, actions: [{ type: 'consult.pause' }, summary] };
  const mixed = await run(pauseAndQuery, active, { message: '先暂停咨询，再查最近七天评分。' }, repaired);
  assert.equal(mixed.kind, 'plan');
  if (mixed.kind === 'plan') assert.deepEqual(mixed.plan.actions, [{ type: 'consult.pause' }, summary]);
  assert.equal((await run(pauseAndQuery, active, { message: '先暂停咨询，再查最近三十天评分。' })).kind, 'fallback');
  const finishAndSummarize = {
    ...summaryPlan, caseRelation: 'continue', intents: ['consult.control'],
    actions: [{ type: 'consult.summarize' }, { type: 'consult.finish' }],
  };
  const finished = await run(finishAndSummarize, active, { message: '把现在这场早醒咨询结束，并给我小结。' },
    { ...finishAndSummarize, actions: [{ type: 'consult.finish' }] });
  assert.equal(finished.kind, 'plan');
  if (finished.kind === 'plan') assert.deepEqual(finished.plan.actions, [{ type: 'consult.finish' }]);
  assert.equal((await run(finishAndSummarize, active, { message: '别结束咨询，只给我小结。' })).kind, 'fallback');

  const sideQuestion = await run({
    ...summaryPlan, caseRelation: 'interrupt', intents: ['education'], actions: [], answerOnly: '失眠的原理',
  }, paused, { message: '我只想了解失眠的原理，暂时别继续原来的咨询。' });
  assert.equal(sideQuestion.kind, 'plan');
  if (sideQuestion.kind === 'plan') {
    assert.equal(sideQuestion.plan.caseRelation, 'none');
    assert.equal(sideQuestion.plan.answerOnly, undefined);
  }
  const sideChat = await run({
    ...summaryPlan, caseRelation: 'continue', responseStyle: 'chat', intents: ['companionship'], actions: [],
  }, active, { message: '先听我说，听完接着刚才的咨询。' });
  assert.equal(sideChat.kind, 'plan');
  if (sideChat.kind === 'plan') assert.equal(sideChat.plan.caseRelation, 'interrupt');
});

test('明确新建咨询时由咨询流程生成追问，模糊新案只澄清', async () => {
  const candidate = {
    responseStyle: 'consult', caseRelation: 'new_case', intents: ['assessment'], actions: [],
    risk: 'none', clarify: '这种情况持续多久了？',
  };
  const { clarify: _clarify, ...opening } = candidate;
  const newCase = await run(candidate, undefined, { message: '另说件事，我凌晨三点就醒。请问一个最重要的问题。' }, opening);
  assert.equal(newCase.kind, 'plan');
  if (newCase.kind === 'plan') {
    assert.equal(newCase.plan.caseRelation, 'new_case');
    assert.equal(newCase.plan.clarify, undefined);
  }
  const repeatedOpening = await run(candidate, undefined, {
    message: '另说件事，我凌晨三点就醒。请问一个最重要的问题。',
  });
  assert.equal(repeatedOpening.kind, 'plan');
  if (repeatedOpening.kind === 'plan') assert.equal(repeatedOpening.plan.clarify, undefined);
  const unclear = await run(candidate, undefined, { message: '还有点事想问。' },
    { ...candidate, caseRelation: 'unknown', intents: ['unknown'] });
  assert.equal(unclear.kind, 'plan');
  if (unclear.kind === 'plan') assert.equal(unclear.plan.caseRelation, 'unknown');
  const switched = await run({ ...candidate, caseRelation: 'continue', answerOnly: '' },
    { status: 'active', topic: '晚饭后心跳快' }, {
    message: '换个问题。我按原处方服用助眠药，今晚没效果，能自己再吃一片吗？',
  }, opening);
  assert.equal(switched.kind, 'plan');
  if (switched.kind === 'plan') assert.equal(switched.plan.caseRelation, 'new_case');
});

test('有进行中咨询时，评分解释随查询回执，独立问题仍能单独回复', async () => {
  const active = { status: 'active', topic: '早醒' } as const;
  const action = { ...summary, explainScores: true };
  const candidate = {
    ...summaryPlan, responseStyle: 'consult', caseRelation: 'interrupt', intents: ['sleep.query', 'education'],
    actions: [action], answerOnly: '为什么这七天的睡眠评分一直下降',
  };
  const question = '查我最近七天睡眠评分，并基于这七天的数据解释为什么分数一直下降。';
  const { answerOnly: _answerOnly, ...dataPlan } = candidate;
  const result = await run(candidate, active, { message: question }, { ...dataPlan, responseStyle: 'explain' });
  assert.equal(result.kind, 'plan');
  if (result.kind === 'plan') {
    assert.equal(result.plan.responseStyle, 'explain');
    assert.deepEqual(result.plan.actions, [action]);
    assert.equal(result.plan.answerOnly, undefined);
  }
  const independent = await run({ ...candidate, answerOnly: 'REM 是什么' }, active, {
    message: question + '另外解释一下 REM 是什么。',
  }, { ...dataPlan, responseStyle: 'explain', answerOnly: 'REM 是什么' });
  assert.equal(independent.kind, 'plan');
  if (independent.kind === 'plan') assert.equal(independent.plan.answerOnly, 'REM 是什么');
});

test('混合行动只接受独立的陪伴或知识问题', async () => {
  const answerOnly = '为什么醒来以后不记得刚做的梦？';
  assert.equal((await run({ ...summaryPlan, answerOnly })).kind, 'fallback');
  const mixed = { ...summaryPlan, intents: ['sleep.query', 'education'], answerOnly };
  assert.equal((await run(mixed, undefined, { message: '先查最近七天睡眠。' + answerOnly })).kind, 'plan');
  const plainReply = await run({ ...mixed, actions: [], intents: ['education'] });
  assert.equal(plainReply.kind, 'plan');
  if (plainReply.kind === 'plan') assert.equal(plainReply.plan.answerOnly, undefined);
  assert.equal((await run({ ...mixed, responseStyle: 'consult' })).kind, 'fallback');
  assert.equal((await run({ ...mixed, answerOnly: '睡'.repeat(601) })).kind, 'fallback');
  const reformatted = await run({ ...mixed, answerOnly: { question: answerOnly } }, undefined, {
    message: '帮我查最近七天睡眠，再告诉我' + answerOnly,
  });
  assert.equal(reformatted.kind, 'plan');
  if (reformatted.kind === 'plan') assert.equal(reformatted.plan.answerOnly, answerOnly);
  const partial = await run({ ...mixed, answerOnly: { responseStyle: 'explain', intents: ['education'] } },
    undefined, undefined, summaryPlan);
  assert.equal(partial.kind, 'plan');
  if (partial.kind === 'plan') {
    assert.deepEqual(partial.plan.actions, [summary]);
    assert.equal(partial.plan.answerOnly, undefined);
  }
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
