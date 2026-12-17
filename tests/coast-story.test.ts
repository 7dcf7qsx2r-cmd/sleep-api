import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dbDir = mkdtempSync(join(tmpdir(), 'sleep-coast-'));
process.env.USE_PGLITE = '1';
process.env.PGLITE_DATA_DIR = dbDir;
process.env.JWT_SECRET = 'coast-story-local-test-secret';
process.env.DEEPSEEK_API_KEY = 'coast-story-local-test';
process.env.DEEPSEEK_API_URL = 'https://example.invalid/chat/completions';
process.env.DEEPSEEK_MODEL = 'test-model';
process.env.QUOTA_GUEST_CHAT = '1';
process.env.QUOTA_USER_CHAT = '2';

const { generateCoastStory, checkCoastStory, coastStoryRequest } = await import('../src/services/coastStory.js');
const { callDeepSeek } = await import('../src/lib/deepseek.js');
const { verifyCoastStory } = await import('../src/scripts/verifyCoastStory.js');
const { config } = await import('../src/config.js');
const { query, closeDb } = await import('../src/db/client.js');
const { MIGRATION_STATEMENTS } = await import('../src/db/migrate.js');
test.before(async () => {
  for (const statement of [
    'CREATE TABLE IF NOT EXISTS users (',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS status ',
    'CREATE TABLE IF NOT EXISTS ai_usage_daily (',
  ]) {
    await query(MIGRATION_STATEMENTS.find(sql => sql.startsWith(statement))!);
  }
});
test.after(async () => {
  await closeDb();
  rmSync(dbDir, { recursive: true, force: true });
});

const input = { chapter: 1, place: 'light', visits: 0 } as const;
const signal = new AbortController().signal;
const story = {
  title: '灯塔下的脚印',
  segments: [
    '灯塔下有一小段旧木阶。你在最后一级坐下，听浪花把一小把一小把沙子推上来。潮水退回去的时候，总有那么一两粒留在石缝里，在月光底下闪着细碎的银光。你靠着塔身，背后的白墙还有白天晒过的温度。',
    '有人在石阶上轻轻碰了一下你的鞋尖。你低头一看，原来是只橘猫。两只白爪并排放着，恰好踩在月光里。它的毛色像剥开的橘子，连尾巴尖上都是暖的。你在心里叫了它一声小橘。它眨眨眼睛，慢慢把尾巴收进了怀里。',
    '你把外套的下摆铺在身旁。小橘试探着踩了踩，转了个圈，趴下来的时候，下巴刚好抵在你的膝盖边上。海风绕过灯塔，轻轻吹动它耳朵尖上的细毛，暖暖的，一下一下蹭着你的手。',
    '灯塔的光缓缓地转过来，你看见沙滩上一串小小的脚印，从远处那几块灰石头一直走到这里。浪头慢慢地铺开，又慢慢地退回去。那一串脚印浅了一些，又浅了一些，终于和沙子一样平了。',
    '你和小橘就这样挨着坐了一会儿。远处船上的灯一盏一盏地暗下去。小橘的呼噜声藏在浪声里，要等一阵浪花散了，下一阵还没来，才听得分明。后来连这点细细的声响也安静了。',
  ],
  postcard: '天亮时，灯塔的木阶上又多了两朵小小的梅花。',
};
const model = (draft: unknown) => async () => ({
  text: JSON.stringify(draft), latencyMs: 5, isFallback: false,
});

test('二十一夜使用固定梗概及场景，不把调用方原始内容、计数传给模型', async () => {
  const motifs = ['白爪', '贝壳', '藤椅', '蓝边', '面包', '海图', '额头', '毛衣', '渡船', '照片', '梨', '海玻璃',
    '明信片', '家', '银杏叶', '玻璃罐', '邮戳', '蓝信封', '灯塔', '种子', '白花'];
  for (const [i, motif] of motifs.entries()) {
    assert.ok(coastStoryRequest.safeParse({ ...input, chapter: i + 1 }).success);
    const body = { ...input, chapter: i + 1, visits: 835, lastPlace: 'rain' as const, catName: '私密猫名' };
    const detail = i + 1 === 19 ? '纸上的灯塔' : i + 1 === 21 ? '信旁的白花' : motif;
    const draft = { ...story, segments: story.segments.map((line, j) => j === 1 ? line.replace('白爪', detail) : line) };
    let sent = '';
    const result = await generateCoastStory(body, signal, async options => {
      sent = options.messages[1].content;
      assert.equal(options.signal, signal);
      assert.equal(options.requireComplete, true);
      assert.equal(options.timeoutMs, 22_000);
      return model(draft)();
    });
    assert.deepEqual(result, draft);
    assert.ok(sent.includes('今夜在灯塔听海') && sent.includes('上次在小屋听雨'));
    assert.ok(sent.includes('「' + motif + '」'));
    assert.equal(sent.includes('海边邮局'), i >= 14);
    const anchor = sent.split('\n').at(-1)!.split('：').at(-1)!;
    assert.ok(anchor.includes('小橘') && anchor.includes(motif));
    assert.match(anchor, /^[\u3400-\u9fff，。]+。$/);
    assert.doesNotMatch(sent, /私密猫名|835/);
    assert.equal(sent.includes('前情'), i > 0);
  }
});

test('海边邮局第十九与二十一夜不接受只出现灯塔或白花的旧故事', async () => {
  assert.equal(await generateCoastStory({ ...input, chapter: 19 }, signal, model(story)), null);
  const flowers = { ...story, segments: story.segments.map(line => line.replace('白爪', '白花')) };
  assert.equal(await generateCoastStory({ ...input, chapter: 21 }, signal, model(flowers)), null);
});

test('七行文本、换行空白和完整旧 JSON 共用整稿验收，禁止补齐、裁剪或拼接片段', async () => {
  const lines = [story.title, story.postcard, ...story.segments];
  const reply = (text: string) => async () => ({ text, latencyMs: 3, isFallback: false });
  for (const text of [lines.join('\n'), lines.join('\r\n\r\n'), '```json\n' + JSON.stringify(story) + '\n```']) {
    assert.deepEqual(await generateCoastStory(input, signal, reply(text)), story);
  }
  for (const text of [
    lines.slice(1).join('\n'), [...lines, '第六段'].join('\n'), '标题：' + lines.join('\n'),
    lines.join('\n').replace('木阶', '“木阶”'), lines.join('\n').replace('脚印', '脚印！'),
    lines.join('\n').replace('潮水', '潮\n水'), lines.join('\n').replace('白爪', '小爪'),
    lines.join('\n').replace(story.segments[4], story.segments[3]),
    lines.join('\n').replace(story.segments[1], '小橘的白爪'), lines.join('\n').replace('海风', '手机号码'),
  ]) {
    assert.equal(await generateCoastStory(input, signal, reply(text)), null);
  }
  for (const length of [399, 400, 600, 601]) {
    const segments = [...'一二三四五'].map((n, index) =>
      (n + '小橘白爪').padEnd(Math.floor(length / 5) + Number(index < length % 5) - 1, '海') + '。');
    const response = await checkCoastStory(input, signal, reply([story.title, story.postcard, ...segments].join('\n')));
    assert.equal(response.chars, length);
    assert.equal(response.status, length >= 400 && length <= 600 ? 'ok' : 'invalid_length');
  }
});

test('短标签可独立确定七项边界，拒收缺失、乱序、重复、额外说明和不完整稿件', async () => {
  const labels = ['题', '卡', '一', '二', '三', '四', '五'];
  const lines = [story.title, story.postcard, ...story.segments].map((text, i) => '【' + labels[i] + '】' + text);
  const reply = (text: string) => async () => ({ text, latencyMs: 4, isFallback: false });
  const compact = lines.join('');
  for (const text of [compact, lines.join('\n'), lines.join('\r\n\r\n'), lines.join('\n').replace('\n【三】', '【三】')]) {
    assert.deepEqual(await generateCoastStory(input, signal, reply(text)), story);
  }
  for (const text of [
    compact.replace('【二】', ''), compact.replace('【五】', '【四】'),
    compact.replace('【一】', '【二】【一】'), compact.replace(story.postcard, ''),
    '开头说明' + compact, compact + '\n附加说明', compact + '【补】更多',
    [lines[1], lines[0], ...lines.slice(2)].join('\n'), lines.slice(0, 6).join('\n'),
    compact.replace('木阶', '木\n阶'), compact.replace('木阶', '木阶？'),
  ]) {
    assert.equal(await generateCoastStory(input, signal, reply(text)), null);
  }
});

test('模型截断、过滤、空白和超时诊断不带原文，通用对话请求与返回协议保持不变', async t => {
  const text = [story.title, story.postcard, ...story.segments].join('\n');
  let reason = 'length';
  const request = t.mock.method(globalThis, 'fetch', async (_url: string, _init: RequestInit) => Response.json({
    choices: [{ finish_reason: reason, message: { content: reason === 'stop' ? '  ' : text } }],
    usage: { completion_tokens: 1200, privateData: '敏感原文' },
  }));
  const result = await checkCoastStory(input, signal);
  assert.equal(result.failure, 'incomplete');
  assert.deepEqual(result.completion, { finish: 'length', tokens: 1200 });
  reason = '敏感原文';
  const filtered = await checkCoastStory(input, signal);
  assert.equal(filtered.completion?.finish, 'other');
  assert.doesNotMatch(JSON.stringify(filtered), /敏感原文|木阶/);
  reason = 'stop';
  assert.equal((await checkCoastStory(input, signal)).failure, 'empty');
  assert.equal(request.mock.callCount(), 3);
  reason = 'length';
  const generic = await callDeepSeek({ messages: [], fallback: '' });
  assert.deepEqual(generic, { text, isFallback: false, latencyMs: generic.latencyMs });
  assert.deepEqual(JSON.parse(request.mock.calls.at(-1)!.arguments[1]?.body as string), {
    model: 'test-model', messages: [], temperature: 0.8, max_tokens: 600, stream: false,
  });
});

test('不下发断篇、跨章、无猫名、选择题、额外字段、异常或取消的结果', async () => {
  for (const change of [
    { title: '' }, { title: '小橘的家' }, { postcard: '你必须每天回来。' }, { choice: '走哪边' },
    { title: '月𠀀' }, { postcard: '月光下的小橘走远了。' },
    { postcard: '给我留下你的收件地址。' }, { postcard: '电话号码是一三八一二三四五六七八。' },
    { segments: story.segments.map(x => x + '必 须点击。') },
    { segments: story.segments.slice(1) }, { segments: [...story.segments, '完'] },
    { segments: story.segments.map(x => x.slice(0, 50)) },
    { segments: story.segments.map(x => x + '潮声'.repeat(25)) },
    { segments: story.segments.map(x => x.replaceAll('小橘', '猫')) },
    { segments: story.segments.map(x => x.replace('白爪', '爪子')) },
    { segments: story.segments.map(x => x + '你想去哪边？') },
    { segments: story.segments.map(x => x + 'https://example.invalid') },
  ]) {
    assert.equal(await generateCoastStory(input, signal, model({ ...story, ...change })), null);
  }
  assert.equal(await generateCoastStory(input, signal, async () => { throw Error('timeout'); }), null);
  assert.equal(await generateCoastStory(input, signal, async () => ({ text: '{', isFallback: false, latencyMs: 1 })), null);
  assert.equal(await generateCoastStory(input, signal, async () => ({ ...await model(story)(), isFallback: true })), null);
  const controller = new AbortController();
  assert.equal(await generateCoastStory(input, controller.signal, async () => {
    controller.abort();
    return model(story)();
  }), null);
});

test('实测命令只允许显式指定章号，使用同一校验规则且不输出凭据或故事原文', async t => {
  const logs: string[] = [];
  const log = (line: string) => { logs.push(line); };
  t.mock.method(console, 'log', log);
  t.mock.method(console, 'error', log);
  const complete = t.mock.fn(model(story));
  for (const selection of [undefined, '', '0', '22', '1,1', '1,22', '1.2', '1,', '1,2,all']) {
    assert.equal(await verifyCoastStory(selection, complete), false);
  }
  assert.equal(complete.mock.callCount(), 0);
  assert.equal(await verifyCoastStory('1', complete), true);
  assert.equal(complete.mock.callCount(), 1);
  assert.equal(await verifyCoastStory('all', complete), false);
  assert.equal(complete.mock.callCount(), 22);
  assert.deepEqual(JSON.parse(logs.at(-1)!), { passed: 1, total: 21 });
  assert.match(logs.join(''), /missing_motif/);
  assert.equal(await verifyCoastStory('1', model({
    ...story, segments: story.segments.map((s, i) => i === 3 ? '简短' : s), 私密标记: '私密内容',
  })), false);
  assert.deepEqual(JSON.parse(logs.at(-2)!).fields, [
    { field: 'segments', index: 3, reason: 'too_small' }, { field: 'root', reason: 'unrecognized_keys' },
  ]);
  assert.equal(JSON.parse(logs.at(-2)!).lengths.segments[3], 2);
  assert.doesNotMatch(logs.join(''), /私密|简短/);
  assert.doesNotMatch(logs.join(''), /灯塔下的脚印|月光底下|两朵小小的梅花|coast-story-local-test|example\.invalid/);
});

test('路由校验身份、体积和字段，再扣一次现有对话额度，禁止缓存', async t => {
  const { signToken } = await import('../src/lib/jwt.js');
  const { aiRoutes } = await import('../src/routes/ai.js');
  const token = await signToken({ sub: randomUUID(), type: 'guest' });
  const mock = t.mock.method(globalThis, 'fetch', async (_url: string, _options: RequestInit) => Response.json({
    choices: [{ message: { content: JSON.stringify(story) } }],
  }));
  const post = (body: unknown, authenticated = true) => aiRoutes.request('/bedtime-story/coast', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(authenticated ? { Authorization: 'Bearer ' + token } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  assert.equal((await post(input, false)).status, 401);
  for (const body of [
    '{', {}, { ...input, chapter: 0 }, { ...input, chapter: 22 }, { ...input, chapter: 1.5 },
    { ...input, place: 'private' }, { ...input, visits: -1 }, { ...input, visits: '1' },
    { ...input, visits: 10000 }, { ...input, lastPlace: {} }, { ...input, note: '私密' },
    { ...input, catName: '私密' }, { ...input, health: { hours: 7 } },
  ]) {
    const response = await post(body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_coast_request' });
  }
  assert.equal((await post('字'.repeat(180))).status, 413);
  const key = config.deepseekApiKey;
  try {
    config.deepseekApiKey = '  ';
    assert.deepEqual(await (await post(input)).json(), { content: null, isFallback: true });
  } finally {
    config.deepseekApiKey = key;
  }
  assert.equal(mock.mock.callCount(), 0);
  assert.equal((await query('SELECT * FROM ai_usage_daily')).rows.length, 0);
  const success = await post(input);
  assert.equal(success.status, 200);
  assert.equal(success.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await success.json(), { content: story, isFallback: false });
  const limited = await post(input);
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).content, null);
  assert.equal(mock.mock.callCount(), 1);
  const body = JSON.parse(mock.mock.calls[0].arguments[1]?.body as string);
  assert.equal(body.model, 'test-model');
  assert.equal(body.response_format, undefined);
  assert.equal(body.stream, false);
  assert.doesNotMatch(JSON.stringify(body), /coast-story-local-test|Bearer/);
  assert.equal((await query('SELECT * FROM ai_usage_daily')).rows[0].chat_count, 1);
});

test('模型响应被截断或服务不可用时只返回原版信号，且不额外请求模型', async t => {
  const { signToken } = await import('../src/lib/jwt.js');
  const { aiRoutes } = await import('../src/routes/ai.js');
  const sub = randomUUID();
  await query("INSERT INTO users (id, username, password_hash) VALUES ($1, 'reader', 'local')", [sub]);
  const token = await signToken({ sub, type: 'user' });
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  mock.mock.mockImplementationOnce(async () => Response.json({
    choices: [{ message: { content: JSON.stringify(story).slice(0, -1) } }],
  }));
  for (let i = 1; i <= 2; i++) {
    const response = await aiRoutes.request('/bedtime-story/coast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(input),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { content: null, isFallback: true });
    assert.equal(mock.mock.callCount(), i);
  }
  assert.equal((await query('SELECT chat_count FROM ai_usage_daily WHERE subject_id = $1', [sub])).rows[0].chat_count, 2);
});

test('切回原版的取消信号透传到模型请求', async t => {
  const controller = new AbortController();
  let providerSignal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    providerSignal = init.signal ?? undefined;
    controller.abort();
    return Response.json({ choices: [{ message: { content: JSON.stringify(story) } }] });
  });
  assert.equal(await generateCoastStory(input, controller.signal), null);
  assert.equal(providerSignal?.aborted, true);
});

test('响应体超过二十二秒才读完时取消请求并丢弃迟到的完整故事', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let providerSignal: AbortSignal | undefined;
  let finish!: () => void;
  const reading = new Promise<void>(resolve => { finish = resolve; });
  const fetchMock = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    providerSignal = init.signal ?? undefined;
    return {
      ok: true,
      json: async () => {
        await reading;
        return { choices: [{ message: { content: JSON.stringify(story) } }] };
      },
    };
  });
  const result = generateCoastStory(input, signal);
  await Promise.resolve();
  t.mock.timers.tick(21_999);
  assert.equal(providerSignal?.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(providerSignal?.aborted, true);
  finish();
  assert.equal(await result, null);
  assert.equal(fetchMock.mock.callCount(), 1);
});
