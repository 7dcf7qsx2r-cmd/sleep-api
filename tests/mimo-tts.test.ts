import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMimoTtsRequest, prepareMimoSpeechText, synthesizeMimoSpeech } from '../src/lib/mimoTts.js';

test('Xiaomi request keeps spoken text in the assistant message', () => {
  const spoken = prepareMimoSpeechText('（不要自行停药）请与医生讨论。今天（记录）就好。');
  assert.equal(spoken, '（不要自行停药）请与医生讨论。今天（记录）就好。');
  assert.equal(
    prepareMimoSpeechText('（这是一段明显超过十六字的括号说明啊）正文'),
    '（这是一段明显超过十六字的括号说明啊）正文',
  );

  const body = buildMimoTtsRequest({
    spokenText: spoken,
    styleInstruction: '语速稍慢，语气轻、平稳，适合睡前。',
    voice: '茉莉',
  });
  assert.equal(body.model, 'mimo-v2.5-tts');
  assert.equal(body.stream, false);
  assert.deepEqual(body.audio, { format: 'mp3', voice: '茉莉' });
  assert.equal(body.messages[0]?.role, 'user');
  assert.equal(body.messages[0]?.content, '语速稍慢，语气轻、平稳，适合睡前。');
  assert.equal(body.messages[1]?.role, 'assistant');
  assert.equal(body.messages[1]?.content, spoken);
  assert.equal(Object.hasOwn(body, 'optimize_text_preview'), false);
});

test('进入 MiMo 适配器前取消，不调用上游', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected fetch'); });
  const controller = new AbortController();
  controller.abort();
  const result = await synthesizeMimoSpeech({
    apiKey: 'fixture-key', signal: controller.signal,
    request: buildMimoTtsRequest({ spokenText: '测试', styleInstruction: '平稳', voice: '茉莉' }),
  });
  assert.equal(result.code, 'cancelled');
  assert.equal(fetch.mock.callCount(), 0);
});
