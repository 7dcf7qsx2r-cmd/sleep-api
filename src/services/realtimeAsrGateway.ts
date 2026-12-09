import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import { z } from 'zod';
import { config } from '../config.js';
import { openAliyunAsr, type RealtimeAsrFactory, type RealtimeAsrSession } from '../lib/aliyunRealtimeAsr.js';
import type { AuthPayload } from '../lib/jwt.js';
import { authenticateBearer } from '../middleware/auth.js';
import { acquireConcurrency } from './concurrency.js';
import { recordVoiceEvent } from './voiceMetrics.js';
import { consumeVoiceAttempt, realtimeAsrDigest, reserveVoiceQuota } from './voiceQuota.js';
import { ALIYUN_ASR_MODEL, ASR_CONSENT_REVISION, realtimeAsrFor, trackVoiceStream } from './voiceStreamControl.js';

const path = '/ai/stt/realtime';
const BYTES_PER_SECOND = 32_000;
const start = z.object({
  type: z.literal('start'),
  captureId: z.string().regex(/^asr_rt_[A-Za-z0-9_-]{12,96}$/),
  consentRevision: z.literal(ASR_CONSENT_REVISION),
});
const finish = z.object({ type: z.enum(['finish', 'cancel']) });

function bufferFrom(data: RawData): Buffer {
  return Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

function attachSession(socket: WebSocket, auth: AuthPayload, open: RealtimeAsrFactory) {
  const controller = new AbortController();
  const untrack = trackVoiceStream('stt', controller);
  const startedAt = Date.now();
  let pipeline = Promise.resolve();
  let pending = 0;
  let terminal = false;
  let captureId: string | undefined;
  let revision: string | undefined;
  let bytes = 0;
  let reservedSeconds = 1;
  let upstream: RealtimeAsrSession | undefined;
  let lease: ReturnType<typeof acquireConcurrency>;
  let quota: Extract<Awaited<ReturnType<typeof reserveVoiceQuota>>, { ok: true }> | undefined;
  let timeout = setTimeout(() => queue(() => close('timeout')), 5_000);

  function send(message: object) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }
  async function close(outcome: string, text?: string, firstMs?: number, billedSeconds?: number) {
    if (terminal) return;
    terminal = true;
    clearTimeout(timeout);
    controller.signal.removeEventListener('abort', onAbort);
    const attempted = Boolean(upstream);
    upstream?.close();
    const success = outcome === 'success' && Boolean(text);
    const settled = await quota?.settle(success).catch(() => false);
    lease?.release();
    untrack();
    if (success && !settled) outcome = 'timeout';
    if (outcome === 'success' || outcome === 'no_speech') {
      send({ type: 'final', captureId, text: outcome === 'success' ? text : '', outcome });
    } else if (outcome !== 'cancelled') {
      send({ type: 'error', captureId, reason: outcome,
        fallback: ['timeout', 'provider_unavailable', 'disabled', 'not_ready'].includes(outcome) });
    }
    if (socket.readyState < WebSocket.CLOSING) socket.close();
    if (!captureId) return;
    const meta = {
      feature: 'stt' as const, outcome, scene: 'chat' as const, engine: 'neural' as const,
      subjectType: auth.type, subjectId: auth.sub, operationId: captureId, providerId: 'aliyun',
      providerModel: ALIYUN_ASR_MODEL, configVersion: revision, latencyMs: Date.now() - startedAt,
      firstAudioMs: firstMs, units: Math.ceil(bytes / BYTES_PER_SECOND), reasonCode: 'aliyun_realtime',
    };
    await Promise.all([
      recordVoiceEvent(meta),
      attempted && recordVoiceEvent({ ...meta, units: billedSeconds ?? meta.units, providerAttempt: true }),
    ]);
  }
  function queue(run: () => Promise<void>) {
    pipeline = pipeline.then(run).catch(() => close('provider_unavailable'));
  }
  const onAbort = () => queue(() => close('cancelled'));
  controller.signal.addEventListener('abort', onAbort, { once: true });
  socket.on('close', () => controller.abort());
  socket.on('error', () => controller.abort());
  socket.on('message', (data, binary) => {
    if (terminal || controller.signal.aborted) return;
    pending += 1;
    if (pending > 45) { controller.abort(); return; }
    queue(async () => {
      try {
        if (terminal || controller.signal.aborted) return;
        const buffer = bufferFrom(data);
        if (binary) {
          if (!upstream || !quota || !buffer.length || buffer.length > 6400 || buffer.length % 2) {
            await close('invalid_audio'); return;
          }
          const nextBytes = bytes + buffer.length;
          if (nextBytes > 60 * BYTES_PER_SECOND || nextBytes > ((Date.now() - startedAt) / 1000 + 2) * BYTES_PER_SECOND) {
            await close('invalid_audio'); return;
          }
          const seconds = Math.ceil(nextBytes / BYTES_PER_SECOND);
          if (seconds > reservedSeconds) {
            if (!await quota.extendStt(seconds)) { await close('quota_exceeded'); return; }
            reservedSeconds = seconds;
          }
          if (controller.signal.aborted || !upstream.send(buffer)) { await close('provider_unavailable'); return; }
          bytes = nextBytes;
          return;
        }
        let message: unknown;
        try { message = JSON.parse(buffer.toString('utf8')); } catch { await close('invalid_control'); return; }
        if (!captureId) {
          const parsed = start.safeParse(message);
          if (!parsed.success) { await close('invalid_control'); return; }
          captureId = parsed.data.captureId;
          clearTimeout(timeout);
          timeout = setTimeout(() => { controller.abort(); }, 66_000);
          const setting = await realtimeAsrFor(auth);
          if (!setting) { await close('disabled'); return; }
          revision = setting.revision;
          lease = acquireConcurrency('stt', auth.type + ':' + auth.sub,
            { global: config.voice.sttConcurrency, perSubject: config.voice.sttConcurrencyPerSubject });
          if (!lease) { await close('busy'); return; }
          const reservation = await reserveVoiceQuota({
            subjectType: auth.type, subjectId: auth.sub, feature: 'stt',
            operationId: captureId, payloadHash: realtimeAsrDigest(captureId), units: 1, requireNewResult: true,
          });
          if (!reservation.ok) { await close(reservation.reason === 'quota' ? 'quota_exceeded' : reservation.reason); return; }
          quota = reservation;
          const budget = await consumeVoiceAttempt({ subjectType: auth.type, subjectId: auth.sub, feature: 'stt' });
          if (!budget.allowed) { await close('attempt_budget'); return; }
          if (controller.signal.aborted) { await close('cancelled'); return; }
          upstream = open({ ...setting, signal: controller.signal,
            onPartial: (text) => { if (!terminal && !controller.signal.aborted) send({ type: 'partial', captureId, text }); },
          });
          if (!await upstream.ready) { await close('not_ready'); return; }
          if (controller.signal.aborted) { await close('cancelled'); return; }
          send({ type: 'ready', captureId, revision });
        } else {
          const parsed = finish.safeParse(message);
          if (!parsed.success || !upstream) { await close('invalid_control'); return; }
          if (parsed.data.type === 'cancel') { await close('cancelled'); return; }
          if (bytes < BYTES_PER_SECOND * 0.24) { await close('no_speech'); return; }
          const result = await upstream.finish();
          await close(result.outcome, result.text, result.firstMs, result.billedSeconds);
        }
      } finally { pending -= 1; }
    });
  });
}

export function installRealtimeAsr(server: {
  on(event: 'upgrade', listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}, open = openAliyunAsr): void {
  const gateway = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 8192 });
  server.on('upgrade', (request, socket, head) => {
    if (request.url?.split('?')[0] !== path) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    socket.on('error', () => socket.destroy());
    const hold = setTimeout(() => socket.destroy(), 4000);
    void authenticateBearer(request.headers.authorization).then((result) => {
      if (socket.destroyed) return;
      if ('error' in result) {
        socket.end('HTTP/1.1 ' + (result.status === 403 ? '403 Forbidden' : '401 Unauthorized') +
          '\r\nConnection: close\r\n\r\n');
        return;
      }
      gateway.handleUpgrade(request, socket, head, (ws) => attachSession(ws, result.auth, open));
    }).catch(() => socket.destroy()).finally(() => clearTimeout(hold));
  });
}
