import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket, { type ClientOptions, type RawData } from 'ws';
import { ALIYUN_ASR_MODEL } from '../services/voiceStreamControl.js';

export interface RealtimeResult {
  text: string;
  outcome: 'success' | 'no_speech' | 'cancelled' | 'provider_unavailable' | 'timeout';
  billedSeconds?: number;
  firstMs?: number;
}

export interface RealtimeAsrSession {
  ready: Promise<boolean>;
  send: (audio: Buffer) => boolean;
  finish: () => Promise<RealtimeResult>;
  close: () => void;
}

export type RealtimeAsrFactory = (input: {
  apiKey: string; workspaceId: string; signal: AbortSignal; onPartial?: (text: string) => void;
}) => RealtimeAsrSession;

export function openAliyunAsr(
  { apiKey, workspaceId, signal, onPartial }: Parameters<RealtimeAsrFactory>[0],
  connect = (url: string, options: ClientOptions) => new WebSocket(url, options),
): RealtimeAsrSession {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{1,62}$/.test(workspaceId)) throw new Error('invalid_asr_workspace');
  const socket = connect(
    'wss://' + workspaceId.toLowerCase() + '.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference',
    {
      headers: { Authorization: 'Bearer ' + apiKey, 'X-DashScope-WorkSpace': workspaceId },
      handshakeTimeout: 3_000, maxPayload: 256 * 1024, perMessageDeflate: false,
    },
  );
  const taskId = randomUUID();
  const startedAt = Date.now();
  const sentences = new Map<number, string>();
  const transcript = (parts = sentences) => [...parts.entries()]
    .sort(([left], [right]) => left - right).map(([, text]) => text).join('').slice(0, 5000);
  let firstMs: number | undefined;
  let billedSeconds: number | undefined;
  let active = false;
  let finished = false;
  let finishing = false;
  let finalTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveReady!: (ok: boolean) => void;
  let resolveResult!: (result: RealtimeResult) => void;
  const ready = new Promise<boolean>((resolve) => { resolveReady = resolve; });
  const result = new Promise<RealtimeResult>((resolve) => { resolveResult = resolve; });
  const complete = (outcome: RealtimeResult['outcome'], text = '') => {
    if (finished) return;
    finished = true;
    clearTimeout(startTimer);
    clearTimeout(finalTimer);
    signal.removeEventListener('abort', cancel);
    resolveReady(false);
    resolveResult({ text, outcome, billedSeconds, firstMs });
    if (socket.readyState < WebSocket.CLOSING) socket.close();
  };
  const cancel = () => complete('cancelled');
  const startTimer = setTimeout(() => complete('timeout'), 4_000);
  const command = (action: string, payload: object) => socket.send(JSON.stringify({
    header: { action, task_id: taskId, streaming: 'duplex' }, payload,
  }));
  socket.on('open', () => {
    if (finished || signal.aborted) { cancel(); return; }
    command('run-task', {
      task_group: 'audio', task: 'asr', function: 'recognition', model: ALIYUN_ASR_MODEL,
      parameters: { format: 'pcm', sample_rate: 16_000, disfluency_removal_enabled: false }, input: {},
    });
  });
  socket.on('error', () => complete('provider_unavailable'));
  socket.on('close', () => complete(signal.aborted ? 'cancelled' : 'provider_unavailable'));
  socket.on('message', (data: RawData, binary: boolean) => {
    if (binary || finished) return;
    try {
      const message = JSON.parse(data.toString()) as {
        header?: { event?: string; task_id?: string };
        payload?: { usage?: { duration?: number }; output?: { sentence?: {
          text?: string; heartbeat?: boolean; sentence_end?: boolean; begin_time?: number; end_time?: number;
        } } };
      };
      if (message.header?.task_id !== taskId) return;
      const event = message.header.event;
      if (event === 'task-started') {
        active = true;
        clearTimeout(startTimer);
        resolveReady(true);
      } else if (event === 'task-finished') {
        const text = transcript().trim();
        if (!finishing) complete('provider_unavailable');
        else complete(text ? 'success' : 'no_speech', text);
      } else if (event === 'task-failed') {
        complete('provider_unavailable');
      } else if (event === 'result-generated') {
        const sentence = message.payload?.output?.sentence;
        if (sentence?.heartbeat || typeof sentence?.text !== 'string' || !sentence.text.trim()) return;
        firstMs ??= Date.now() - startedAt;
        const text = sentence.text.trim().slice(0, 5000);
        const index = sentence.begin_time ?? sentence.end_time;
        if (typeof index !== 'number' || !Number.isFinite(index) || index < 0) return;
        if (sentence.sentence_end) {
          // 约束 #5：一个句子的多次回执更新同一位置，最后只采纳定稿。
          if (sentences.size >= 100 && !sentences.has(index)) { complete('provider_unavailable'); return; }
          sentences.set(index, text);
          const duration = message.payload?.usage?.duration;
          if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
            billedSeconds = Math.max(billedSeconds ?? 0, duration);
          }
        }
        const display = sentence.sentence_end || sentences.has(index) ? transcript()
          : transcript(new Map(sentences).set(index, text));
        onPartial?.(display);
      }
    } catch {
      complete('provider_unavailable');
    }
  });
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  return {
    ready,
    send: (audio) => {
      if (!active || finished || finishing || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 96_000) return false;
      socket.send(audio, (error) => { if (error) complete('provider_unavailable'); });
      return true;
    },
    finish: () => {
      if (!finishing && !finished && active && socket.readyState === WebSocket.OPEN) {
        finishing = true;
        finalTimer = setTimeout(() => complete('timeout'), 3_000);
        command('finish-task', { input: {} });
      }
      return result;
    },
    close: cancel,
  };
}

export async function probeAliyunAsr(target: { workspaceId: string; apiKey: string; signal: AbortSignal }, open = openAliyunAsr) {
  const started = Date.now();
  const audio = await readFile(new URL('../../assets/voice/asr-probe.wav', import.meta.url));
  let pcm: Buffer | undefined;
  for (let index = 12; index + 8 <= audio.length;) {
    const size = audio.readUInt32LE(index + 4);
    if (audio.toString('ascii', index, index + 4) === 'data') {
      pcm = audio.subarray(index + 8, index + 8 + size);
      break;
    }
    index += 8 + size + (size % 2);
  }
  if (!pcm?.length) throw new Error('missing_asr_probe_audio');
  const session = open(target);
  try {
    if (!await session.ready) return { ok: false, stage: 'connect' };
    for (let offset = 0; offset < pcm.length; offset += 3200) {
      if (!session.send(pcm.subarray(offset, offset + 3200))) return { ok: false, stage: 'audio' };
      if (offset + 3200 < pcm.length) await wait(100, undefined, { signal: target.signal });
    }
    const result = await session.finish();
    const ok = result.outcome === 'success' && ['实时', '语音', '测试'].every((word) => result.text.includes(word));
    return { ok, stage: ok ? 'final' : result.outcome === 'success' ? 'keywords' : result.outcome,
      firstMs: result.firstMs, totalMs: Date.now() - started };
  } finally {
    session.close();
  }
}
