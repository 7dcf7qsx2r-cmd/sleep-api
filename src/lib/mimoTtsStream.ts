import { buildMimoTtsRequest } from './mimoTts.js';
import { readSseData } from './sseData.js';
import { MAX_TTS_PROVIDER_CHARS, sanitizeVendorSpeechText } from './ttsVoiceProfiles.js';

export const MIMO_PCM_RATE = 24_000;
export class MimoStreamError extends Error {
  constructor(readonly code: 'provider_auth' | 'provider_quota' | 'provider_unavailable' | 'timeout' | 'cancelled') {
    super(code);
  }
}

export async function* streamMimoSpeech(input: {
  apiKey: string;
  text: string;
  voice: string;
  style: string;
  signal: AbortSignal;
}): AsyncGenerator<Buffer> {
  if (input.signal.aborted) throw new MimoStreamError('cancelled');
  const spokenText = sanitizeVendorSpeechText(input.text);
  if (!input.apiKey || !spokenText || spokenText.length > MAX_TTS_PROVIDER_CHARS) {
    throw new MimoStreamError('provider_unavailable');
  }
  const request = buildMimoTtsRequest({ spokenText, styleInstruction: input.style, voice: input.voice });
  const timeout = AbortSignal.timeout(90_000);
  const signal = AbortSignal.any([timeout, input.signal]);
  let bytes = 0;
  let odd: Buffer | undefined;
  let ended = false;
  try {
    const response = await fetch('https://api.xiaomimimo.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + input.apiKey, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ ...request, stream: true, audio: { voice: input.voice, format: 'pcm16' } }),
      signal,
    });
    if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
      await response.body?.cancel().catch(() => undefined);
      throw new MimoStreamError([401, 403].includes(response.status) ? 'provider_auth'
        : [402, 429].includes(response.status) ? 'provider_quota' : 'provider_unavailable');
    }
    for await (const event of readSseData(response.body)) {
      signal.throwIfAborted();
      if (event === '[DONE]') { ended = true; break; }
      const item = JSON.parse(event) as {
        error?: unknown; choices?: Array<{ finish_reason?: string | null; delta?: { audio?: { data?: string } } }>;
      };
      const choice = item.choices?.[0];
      if (item.error || (choice?.finish_reason && choice.finish_reason !== 'stop')) {
        throw new MimoStreamError('provider_unavailable');
      }
      const base64 = choice?.delta?.audio?.data;
      if (base64) {
        if (typeof base64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
          throw new MimoStreamError('provider_unavailable');
        }
        const decoded = Buffer.from(base64, 'base64');
        bytes += decoded.length;
        if (bytes > 8 * 1024 * 1024) throw new MimoStreamError('provider_unavailable');
        // 约束 #6：对齐 PCM16 采样，传输切块不能截断一个采样点。
        const audio = odd ? Buffer.concat([odd, decoded]) : decoded;
        const length = audio.length & ~1;
        odd = audio.length === length ? undefined : audio.subarray(length);
        for (let offset = 0; offset < length; offset += 9600) {
          yield audio.subarray(offset, Math.min(offset + 9600, length));
        }
      }
      if (choice?.finish_reason === 'stop') { ended = true; break; }
    }
    if (!ended || !bytes || odd) throw new MimoStreamError('provider_unavailable');
  } catch (err) {
    if (input.signal.aborted) throw new MimoStreamError('cancelled');
    if (timeout.aborted) throw new MimoStreamError('timeout');
    if (err instanceof MimoStreamError) throw err;
    throw new MimoStreamError('provider_unavailable');
  }
}
