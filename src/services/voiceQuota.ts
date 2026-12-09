import { randomUUID } from 'node:crypto';
import { withTransaction, type SqlQuery } from '../db/client.js';
import type { SubjectType } from '../lib/jwt.js';
import { consumeQuota, reserveAdditionalSttSeconds } from './quota.js';
import { createHmac } from 'node:crypto';
import { config } from '../config.js';
import { consumeFixedWindow, pruneExpiredRateLimits } from './rateLimit.js';

interface Identity {
  subjectType: SubjectType;
  subjectId: string;
  feature: 'stt' | 'tts';
  operationId: string;
}

interface ReservationRow {
  subject_type: SubjectType;
  subject_id: string;
  feature: Identity['feature'];
  operation_id: string;
  payload_hash: string;
  usage_date: string;
  units: number;
  state: 'reserved' | 'committed' | 'released';
  attempts: number;
  lease_id: string | null;
  expired: boolean;
}

const KEY = 'subject_type = $1 AND subject_id = $2 AND feature = $3 AND operation_id = $4';
const COLUMNS = `subject_type, subject_id, feature, operation_id, payload_hash, usage_date::text, units,
  state, attempts, lease_id, expires_at <= NOW() AS expired`;

function key(input: Identity) {
  return [input.subjectType, input.subjectId, input.feature, input.operationId];
}

function rowKey(row: ReservationRow) {
  return [row.subject_type, row.subject_id, row.feature, row.operation_id];
}

async function endLease(run: SqlQuery, row: ReservationRow, success: boolean) {
  // 约束 #9、#18：与预留使用同一个事务锁。跨日释放按预留的日期回写。
  if (row.state === 'reserved' && !success) {
    const [count, units] = row.feature === 'tts' ? ['tts_count', 'tts_chars'] : ['stt_count', 'stt_seconds'];
    await run(
      `UPDATE ai_usage_daily SET ${count} = GREATEST(${count} - 1, 0), ${units} = GREATEST(${units} - $4, 0)
       WHERE subject_type = $1 AND subject_id = $2 AND usage_date = $3::date`,
      [row.subject_type, row.subject_id, row.usage_date, row.units],
    );
  }
  const state = row.state === 'committed' || success ? 'committed' : 'released';
  await run(
    `UPDATE voice_quota_reservations SET state = $5, lease_id = NULL, expires_at = NULL, updated_at = NOW() WHERE ${KEY}`,
    [...rowKey(row), state],
  );
}

export function realtimeAsrDigest(operationId: string): string {
  return createHmac('sha256', config.jwtSecret).update('realtime-asr:' + operationId).digest('hex');
}

export async function reserveVoiceQuota(input: Identity & {
  payloadHash: string; units: number; predecessorHash?: string; requireNewResult?: boolean;
}): Promise<
  { ok: true; settle: (success: boolean) => Promise<boolean>; extendStt: (units: number) => Promise<boolean> }
  | { ok: false; reason: 'quota' | 'conflict' | 'busy' | 'attempts' | 'completed' }
> {
  const params = key(input);
  const units = Math.max(1, Math.ceil(input.units));
  const leaseId = randomUUID();
  const result = await withTransaction(async (run) => {
    await run(
      `INSERT INTO voice_quota_reservations
       (subject_type, subject_id, feature, operation_id, payload_hash, units, state)
       VALUES ($1, $2, $3, $4, $5, $6, 'released') ON CONFLICT DO NOTHING`,
      [...params, input.payloadHash, units],
    );
    const [row] = (await run<ReservationRow>(`SELECT ${COLUMNS} FROM voice_quota_reservations WHERE ${KEY} FOR UPDATE`, params)).rows;
    if (row.state === 'committed' && input.requireNewResult) return 'completed' as const;
    if (row.payload_hash !== input.payloadHash && (!input.predecessorHash || row.payload_hash !== input.predecessorHash)) {
      return 'conflict' as const;
    }
    if (row.lease_id) {
      if (!row.expired) return 'busy' as const;
      await endLease(run, row, false);
    }
    if (row.attempts >= 3) return 'attempts' as const;
    if (row.state !== 'committed') {
      if (!await consumeQuota(input.subjectType, input.subjectId, input.feature, units, run)) return 'quota' as const;
    }
    await run(
      `UPDATE voice_quota_reservations
       SET state = $5, lease_id = $6, expires_at = NOW() + INTERVAL '3 minutes',
           usage_date = CASE WHEN state = 'committed' THEN usage_date ELSE CURRENT_DATE END,
           units = CASE WHEN state = 'committed' THEN units ELSE $7 END, payload_hash = $8,
           attempts = attempts + 1, updated_at = NOW()
       WHERE ${KEY}`,
      [...params, row.state === 'committed' ? 'committed' : 'reserved', leaseId, units, input.payloadHash],
    );
    return 'ok' as const;
  });

  if (result !== 'ok') return { ok: false, reason: result };
  return {
    ok: true,
    extendStt: (nextUnits) => withTransaction(async (run) => {
      if (input.feature !== 'stt' || !Number.isInteger(nextUnits) || nextUnits > 60) return false;
      const [row] = (await run<ReservationRow>(`SELECT ${COLUMNS} FROM voice_quota_reservations WHERE ${KEY} FOR UPDATE`, params)).rows;
      if (!row || row.lease_id !== leaseId || row.expired || row.state !== 'reserved') return false;
      const increment = nextUnits - row.units;
      if (increment <= 0) return true;
      // 约束 #8：实时采集累加时长，归属建立时的预留日。
      if (!await reserveAdditionalSttSeconds(row.subject_type, row.subject_id, row.usage_date, increment, run)) return false;
      await run(`UPDATE voice_quota_reservations SET units = $5 WHERE ${KEY}`, [...params, nextUnits]);
      return true;
    }),
    settle: (success) => withTransaction(async (run) => {
      const [row] = (await run<ReservationRow>(`SELECT ${COLUMNS} FROM voice_quota_reservations WHERE ${KEY} FOR UPDATE`, params)).rows;
      if (!row || row.lease_id !== leaseId) return false;
      await endLease(run, row, success && !row.expired);
      return !row.expired;
    }),
  };
}

export function consumeVoiceAttempt(input: Pick<Identity, 'subjectType' | 'subjectId' | 'feature'>) {
  // 约束 #7：实际发起的主、备供应商请求共享该主体的尝试预算，失败无需返还。
  const attemptsPerMinute = input.feature === 'tts' ? 24 : 12;
  return consumeFixedWindow({
    action: `voice_${input.feature}_provider_attempt`,
    key: `${input.subjectType}:${input.subjectId}`,
    limit: input.subjectType === 'guest' ? attemptsPerMinute / 2 : attemptsPerMinute,
    windowMs: 60_000,
  });
}

export async function reapVoiceQuota(): Promise<void> {
  await withTransaction(async (run) => {
    const result = await run<ReservationRow>(
      `SELECT ${COLUMNS} FROM voice_quota_reservations WHERE expires_at <= NOW() AND lease_id IS NOT NULL
       ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED`,
    );
    for (const row of result.rows) await endLease(run, row, false);
    await run(`DELETE FROM voice_quota_reservations WHERE lease_id IS NULL AND updated_at < NOW() - INTERVAL '7 days'`);
  });
  await pruneExpiredRateLimits();
}
