import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dbDir = mkdtempSync(join(tmpdir(), 'sleep-night-seed-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dbDir;
process.env.JWT_SECRET = 'night-seed-test-secret-long-enough';
process.env.DEEPSEEK_API_KEY = 'night-seed-test';
process.env.DEEPSEEK_API_URL = 'https://example.invalid/chat/completions';
process.env.QUOTA_GUEST_CHAT = '1';

const { greetNightSeed, suggestNightSeed } = await import('../src/services/nightSeedSuggestion.js');
const morning = { mode: 'morning', first: 3, second: 0, stage: 'stored' } as const;
const input = '明天要讲方案，我还在改第一页。';
const draft = {
  first: 3, second: 0,
  line: '那一页先停在这里。灯，我替你关了。',
  flowerNote: '安静的窗沿，留了一点暖光。',
};
const model = (value: unknown) => async () => ({
  text: JSON.stringify(value), isFallback: false, latencyMs: 11,
});
const allow = async () => true;

test('只让模型编排素材和文案，操作提示始终符合湖面顺序', async () => {
  const reply = await suggestNightSeed(input, allow, async options => {
    assert.equal(options.messages.length, 2);
    assert.deepEqual(JSON.parse(options.messages[1].content), { text: input });
    assert.ok(options.timeoutMs && options.timeoutMs < 1500);
    return model(draft)();
  });
  assert.deepEqual(reply, { ...draft, guide: '先收下小屋的灯火，再添一点月光。', source: 'llm' });
  const reverse = await suggestNightSeed(input, allow, model({ ...draft, first: 0, second: 3 }));
  assert.ok('guide' in reverse);
  assert.match(reverse.guide, /月光.+灯火/);
});

test('无效素材、越权奖励、原文回显和不合规文案不下发', async () => {
  for (const delta of [
    { first: -1 }, { first: 6 }, { second: 3 }, { first: 1.2 }, { first: '2' },
    { seedId: 'other' }, { flowerNote: '陈述'.repeat(20) }, { flowerNote: input },
    { flowerNote: '明天要讲方案我还在改第一页留在这里' }, { line: '吃药以后一定会治好失眠' },
    { line: '联系 13800001111' }, { line: '<script>alert(1)</script>' },
  ]) {
    const reply = await suggestNightSeed(input, allow, model({ ...draft, ...delta }));
    assert.ok('source' in reply && reply.source === 'fallback');
    assert.ok(!JSON.stringify(reply).includes(input));
  }
});

test('敏感内容不调用供应商，风险提示优先于模型提供的种子', async () => {
  let calls = 0;
  const quota = async () => { calls++; return true; };
  for (const [text, riskReason] of [
    ['我现在不想活了', 'self_harm'], ['我刚吞了一瓶安眠药', 'overdose'], ['我突然喘不上气', 'acute_symptom'],
  ]) {
    assert.deepEqual(await suggestNightSeed(text, quota), { error: 'safety', riskReason });
  }
  const privateReply = await suggestNightSeed('明天记得打给 13800001111', quota);
  assert.ok('source' in privateReply && privateReply.source === 'fallback');
  assert.equal(calls, 0);
  assert.deepEqual(await suggestNightSeed(input, allow, model({ ...draft, riskReason: 'acute_symptom' })),
    { error: 'safety', riskReason: 'acute_symptom' });
});

test('配额不可用、超时、响应不可解析时仍给出两种不同素材', async () => {
  for (const reply of [
    await suggestNightSeed('下班路上，风吹得很舒服', async () => false),
    await suggestNightSeed('那句话一直没发出去', async () => { throw Error('quota unavailable'); }),
    await suggestNightSeed(input, allow, async () => { throw Error('timeout'); }),
    await suggestNightSeed(input, allow, async () => ({ text: 'invalid', isFallback: false, latencyMs: 3 })),
  ]) {
    assert.ok('source' in reply && reply.source === 'fallback');
    assert.notEqual(reply.first, reply.second);
  }
});

test('早安只传素材与真实阶段，模型不能虚构开花、睡眠状况或替换素材', async () => {
  let sent: unknown;
  const reply = await greetNightSeed(morning, allow, async options => {
    sent = JSON.parse(options.messages[1].content);
    return model({ scene: '昨夜的灯火落在月光里' })();
  });
  assert.deepEqual(sent, { first: '灯火', second: '月光', stage: 'stored' });
  assert.deepEqual(reply, { line: '昨夜的灯火落在月光里。种子还在种袋里，等你来种。', source: 'llm' });
  for (const scene of ['月光与灯火让你睡得很好', '月光里灯火已经开花', '晚风牵着潮声', '月光灯火星屑']) {
    const result = await greetNightSeed({ ...morning, stage: 'sprout' }, allow, model({ scene }));
    assert.equal(result.source, 'fallback');
    assert.match(result.line, /小苗/);
    assert.doesNotMatch(result.line, /睡|花开|开花/);
  }
});

test('HTTP 身份校验、长度限制、用量及 no-store，不保存和回传用户文本', async t => {
  const { query, closeDb } = await import('../src/db/client.js');
  const { signToken } = await import('../src/lib/jwt.js');
  const { aiRoutes } = await import('../src/routes/ai.js');
  t.after(async () => {
    await closeDb();
    rmSync(dbDir, { recursive: true, force: true });
  });
  await query(`CREATE TABLE ai_usage_daily (
    subject_type TEXT, subject_id UUID, usage_date DATE, chat_count INT, interpret_count INT,
    PRIMARY KEY (subject_type, subject_id, usage_date)
  )`);
  const token = await signToken({ sub: randomUUID(), type: 'guest' });
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: JSON.stringify(draft) } }],
  }));
  const request = (body: unknown, authenticated = true) => aiRoutes.request('/night-seed', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(authenticated ? { Authorization: `Bearer ${token}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  assert.equal((await request({ text: input }, false)).status, 401);
  for (const invalid of [
    '{', { text: ' ' }, { text: '字'.repeat(81) }, { text: input, history: [] },
    { ...morning, text: input }, { ...morning, first: 0 }, { ...morning, stage: 'empty' },
  ]) {
    const response = await request(invalid);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_night_seed_request' });
  }
  assert.equal((await request({ text: '字'.repeat(1000) })).status, 413);
  assert.deepEqual(await (await request({ text: '我想自杀' })).json(), { error: 'safety', riskReason: 'self_harm' });
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal((await query('SELECT * FROM ai_usage_daily')).rows.length, 0);
  const ok = await request({ text: input });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  const received = await ok.json();
  assert.equal(received.source, 'llm');
  assert.equal(JSON.stringify(received).includes(input), false);
  assert.equal((await (await request({ text: '字'.repeat(80) })).json()).source, 'fallback');
  const greeting = await (await request({ ...morning, stage: 'harvested' })).json();
  assert.deepEqual(greeting, { line: '昨夜的灯火和月光还在这里。花上的露水已经收好了。', source: 'fallback' });
  assert.equal(fetchMock.mock.callCount(), 1);
  const rows = (await query('SELECT * FROM ai_usage_daily')).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].chat_count, 1);
  assert.equal(JSON.stringify(rows).includes(input), false);
});
