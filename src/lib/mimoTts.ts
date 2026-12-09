import type { SiliconFlowTtsResult } from './siliconflowTts.js';
import { MAX_TTS_PROVIDER_CHARS } from './ttsVoiceProfiles.js';
export { sanitizeVendorSpeechText as prepareMimoSpeechText } from './ttsVoiceProfiles.js';

const MIMO_SPEECH_URL = 'https://api.xiaomimimo.com/v1/chat/completions';
export const MIMO_TTS_MODEL = 'mimo-v2.5-tts';

export interface MimoTtsRequest {
  model: typeof MIMO_TTS_MODEL;
  messages: [
    { role: 'user'; content: string },
    { role: 'assistant'; content: string },
  ];
  audio: { format: 'mp3'; voice: string };
  stream: false;
}

export function buildMimoTtsRequest(params: {
  spokenText: string;
  styleInstruction: string;
  voice: string;
}): MimoTtsRequest {
  return {
    model: MIMO_TTS_MODEL,
    messages: [
      { role: 'user', content: params.styleInstruction },
      { role: 'assistant', content: params.spokenText },
    ],
    audio: { format: 'mp3', voice: params.voice },
    stream: false,
  };
}

function base64ToArrayBuffer(payload: string): ArrayBuffer {
  const cleaned = payload.replace(/^data:audio\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
  return Uint8Array.from(Buffer.from(cleaned, 'base64')).buffer;
}

export async function synthesizeMimoSpeech(params: {
  apiKey: string;
  request: MimoTtsRequest;
  signal?: AbortSignal;
}): Promise<SiliconFlowTtsResult> {
  if (params.signal?.aborted) return { bytes: null, code: 'cancelled' };
  if (!params.apiKey) return { bytes: null, code: 'not_configured' };
  const text = params.request.messages[1].content;
  if (!text || text.length > MAX_TTS_PROVIDER_CHARS) return { bytes: null, code: 'provider_unavailable' };

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort(params.signal?.reason);
  params.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('tts_timeout'));
  }, 90_000);

  try {
    const res = await fetch(MIMO_SPEECH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(params.request),
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      const providerTraceId = res.headers.get('x-request-id') ?? undefined;
      const code = res.status === 401 || res.status === 403
        ? 'provider_auth'
        : res.status === 402 || res.status === 429
          ? 'provider_quota'
          : 'provider_unavailable';
      console.warn('[sleep-api] Xiaomi TTS rejected request', {
        status: res.status,
        traceId: providerTraceId,
      });
      return { bytes: null, code, providerStatus: res.status, providerTraceId };
    }

    const json = await res.json() as {
      choices?: Array<{ message?: { audio?: { data?: string } } }>;
    };
    if (params.signal?.aborted) return { bytes: null, code: 'cancelled' };
    const payload = json.choices?.[0]?.message?.audio?.data;
    if (!payload) {
      return {
        bytes: null,
        code: 'provider_unavailable',
        providerStatus: res.status,
        providerTraceId: res.headers.get('x-request-id') ?? undefined,
      };
    }
    const bytes = base64ToArrayBuffer(payload);
    if (bytes.byteLength === 0) {
      return {
        bytes: null,
        code: 'provider_unavailable',
        providerStatus: res.status,
        providerTraceId: res.headers.get('x-request-id') ?? undefined,
      };
    }
    return {
      bytes,
      providerStatus: res.status,
      providerTraceId: res.headers.get('x-request-id') ?? undefined,
    };
  } catch {
    if (params.signal?.aborted) return { bytes: null, code: 'cancelled' };
    if (timedOut) return { bytes: null, code: 'timeout' };
    return { bytes: null, code: 'provider_unavailable' };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener('abort', onExternalAbort);
  }
}
