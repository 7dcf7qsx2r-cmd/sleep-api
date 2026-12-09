import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { TTS_PROMPT_VERSION } from '../src/lib/ttsVoiceProfiles.js';

const workDir = mkdtempSync(join(tmpdir(), 'tts-provider-test-'));
let db: typeof import('../src/db/client.js');
let settings: typeof import('../src/services/ttsProviderSettings.js');

before(async () => {
  process.env.USE_PGLITE = '1';
  process.env.PGLITE_DATA_DIR = join(workDir, 'db');
  process.env.JWT_SECRET = 'local-tts-provider-test-secret-32';
  process.env.MIMO_API_KEY = '';
  process.env.SILICONFLOW_API_KEY = '';
  db = await import('../src/db/client.js');
  settings = await import('../src/services/ttsProviderSettings.js');
  await (await import('../src/db/migrate.js')).runMigrations();
});

after(async () => {
  await db?.closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

test('provider settings default to siliconflow and hide the Xiaomi key', async () => {
  const initial = await settings.getTtsProviderPublic();
  assert.equal(initial.provider, 'siliconflow');
  assert.equal(initial.promptVersion, TTS_PROMPT_VERSION);
  assert.equal(initial.xiaomiConfigured, false);
  assert.equal(initial.voiceMap.gentle_companion.voice, '茉莉');
  assert.equal(initial.voiceMap.moon_rational.voice, '冰糖');

  const saved = await settings.updateTtsProviderSettings({
    provider: 'xiaomi',
    voiceMap: initial.voiceMap,
    xiaomiApiKey: 'sk-test-xiaomi-key-1234',
  });
  assert.equal(saved.provider, 'xiaomi');
  assert.equal(saved.xiaomiConfigured, true);
  assert.equal(saved.xiaomiKeySource, 'database');
  assert.equal(saved.xiaomiKeyLast4, '1234');
  assert.equal(JSON.stringify(saved).includes('sk-test-xiaomi-key-1234'), false);
  assert.notEqual(saved.promptVersion, TTS_PROMPT_VERSION);

  const changed = await settings.updateTtsProviderSettings({
    provider: 'xiaomi',
    voiceMap: {
      ...saved.voiceMap,
      gentle_companion: {
        ...saved.voiceMap.gentle_companion,
        chat: '语气更轻，句子短。',
      },
    },
  });
  assert.notEqual(changed.promptVersion, saved.promptVersion);
  assert.equal(changed.xiaomiKeyLast4, '1234');

  const cleared = await settings.updateTtsProviderSettings({
    provider: 'siliconflow',
    voiceMap: changed.voiceMap,
    clearXiaomiApiKey: true,
  });
  assert.equal(cleared.provider, 'siliconflow');
  assert.equal(cleared.promptVersion, TTS_PROMPT_VERSION);
  assert.equal(cleared.xiaomiKeySource, 'none');
  assert.equal(cleared.xiaomiConfigured, false);

  await db.query(
    `UPDATE tts_provider_settings
     SET voice_map_json = '{"gentle_companion":{"voice":"Chloe","chat":"","bedtime":"睡前语气放轻。"}}'::jsonb
     WHERE id = 'default'`,
  );
  settings.clearTtsProviderCache();
  const merged = await settings.getTtsProviderPublic();
  assert.equal(merged.voiceMap.gentle_companion.voice, '茉莉');
  assert.equal(merged.voiceMap.gentle_companion.chat, settings.DEFAULT_XIAOMI_VOICE_MAP.gentle_companion.chat);
  assert.equal(merged.voiceMap.gentle_companion.bedtime, '睡前语气放轻。');

  await assert.rejects(
    () => settings.updateTtsProviderSettings({
      provider: 'xiaomi',
      voiceMap: merged.voiceMap,
      xiaomiApiKey: 'short',
    }),
    settings.TtsProviderInputError,
  );
});
