import { parseBuffer } from 'music-metadata';
import { buildMimoTtsRequest, prepareMimoSpeechText, synthesizeMimoSpeech } from '../lib/mimoTts.js';
import { synthesizeSiliconFlowSpeech, type SiliconFlowTtsResult } from '../lib/siliconflowTts.js';
import {
  buildProfiledTtsRequest,
  type TtsScene,
  type TtsVoiceStyleId,
} from '../lib/ttsVoiceProfiles.js';
import type { ResolvedTtsProvider } from './ttsProviderSettings.js';

export async function synthesizeTts(settings: ResolvedTtsProvider, input: {
  text: string;
  voiceStyleId: TtsVoiceStyleId;
  scene: TtsScene;
  signal?: AbortSignal;
}): Promise<SiliconFlowTtsResult> {
  if (input.signal?.aborted) return { bytes: null, code: 'cancelled' };
  if (!settings.configured) return { bytes: null, code: 'not_configured' };
  let result: SiliconFlowTtsResult;
  if (settings.provider === 'xiaomi') {
    const spoken = prepareMimoSpeechText(input.text);
    if (!spoken) return { bytes: null, code: 'provider_unavailable' };
    const binding = settings.voiceMap[input.voiceStyleId];
    result = await synthesizeMimoSpeech({
      apiKey: settings.xiaomiApiKey,
      request: buildMimoTtsRequest({
        spokenText: spoken,
        styleInstruction: input.scene === 'bedtime' ? binding.bedtime : binding.chat,
        voice: binding.voice,
      }),
      signal: input.signal,
    });
  } else {
    const profiled = buildProfiledTtsRequest(input);
    result = await synthesizeSiliconFlowSpeech(profiled.input, {
      speed: profiled.speed,
      voice: profiled.voice,
      signal: input.signal,
    });
  }
  if (input.signal?.aborted) return { bytes: null, code: 'cancelled' };
  if (!result.bytes) return result;
  try {
    // 约束 #3、#16：可读取的 MP3 帧才算合成成功，错误 JSON 不能进入缓存或结算。
    if (result.bytes.byteLength <= 16 * 1024 * 1024) {
      const { format } = await parseBuffer(new Uint8Array(result.bytes), { mimeType: 'audio/mpeg' }, { duration: true, skipCovers: true });
      if (input.signal?.aborted) return { bytes: null, code: 'cancelled' };
      if (format.codec?.includes('Layer 3') && Number.isFinite(format.duration) && format.duration! > 0) return result;
    }
  } catch {
    // 外部响应可能空白、截断或是供应商错误正文。
  }
  return { ...result, bytes: null, code: 'provider_unavailable' };
}
