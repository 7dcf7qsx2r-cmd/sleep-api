import { randomUUID } from 'node:crypto';
import { query, withTransaction } from '../../db/client.js';
import { addCivilDays, shanghaiHour, shanghaiToday, toDateOnly } from '../../utils/civilDate.js';
import { CbtiError, runDueSettlement } from './plans.js';
import { runWakeScheduleTick } from './wakeSchedules.js';

export interface CbtiPlanJob {
  planId: string;
  userId: string;
  cycleId: number;
  nightDate: string;
  leaseToken: string;
}

/** 按上海正午扫描闭合夜；同一日任务可跨进程恢复，业务结算另有周期唯一约束。 */
export async function claimCbtiPlanJobs(now = new Date(), limit = 20): Promise<CbtiPlanJob[]> {
  const date = shanghaiHour(now) >= 12 ? shanghaiToday(now) : addCivilDays(shanghaiToday(now), -1);
  return withTransaction(async (q) => {
    await q(`UPDATE cbti_plan_jobs j SET status = 'canceled', lease_token = NULL, lease_until = NULL, updated_at = $1
      FROM cbti_plans p WHERE p.id = j.plan_id AND j.status IN ('pending','running')
      AND (p.cycle_id <> j.cycle_id OR p.status NOT IN ('baseline','active') OR p.mode_disabled)`, [now]);
    await q(`INSERT INTO cbti_plan_jobs (plan_id, cycle_id, night_date, run_after)
      SELECT p.id, p.cycle_id, $1::date, $2 FROM cbti_plans p
      WHERE p.status IN ('baseline','active') AND p.start_date <= $1::date AND NOT p.mode_disabled
      AND EXISTS (SELECT 1 FROM cbti_consents c WHERE c.plan_id = p.id AND c.withdrawn_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM cbti_flags WHERE key = 'mode_kill_switch' AND enabled)
      ON CONFLICT DO NOTHING`, [date, now]);
    const { rows } = await q<{ plan_id: string; user_id: string; cycle_id: number; night_date: string | Date }>(
      `SELECT j.plan_id, p.user_id, j.cycle_id, j.night_date FROM cbti_plan_jobs j
       JOIN cbti_plans p ON p.id = j.plan_id AND p.cycle_id = j.cycle_id
       WHERE p.status IN ('baseline','active') AND NOT p.mode_disabled
       AND EXISTS (SELECT 1 FROM cbti_consents c WHERE c.plan_id = p.id AND c.withdrawn_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM cbti_flags WHERE key = 'mode_kill_switch' AND enabled)
       AND j.night_date <= $1 AND j.run_after <= $2
       AND (j.status = 'pending' OR (j.status = 'running' AND j.lease_until < $2))
       ORDER BY j.night_date DESC, j.plan_id LIMIT $3 FOR UPDATE OF j SKIP LOCKED`,
      [date, now, Math.min(100, Math.max(1, limit))],
    );
    const jobs: CbtiPlanJob[] = [];
    for (const row of rows) {
      const leaseToken = randomUUID();
      await q(`UPDATE cbti_plan_jobs SET status = 'running', lease_token = $4, lease_until = $5,
        attempts = attempts + 1, updated_at = $6 WHERE plan_id = $1 AND cycle_id = $2 AND night_date = $3`,
      [row.plan_id, row.cycle_id, row.night_date, leaseToken, new Date(now.getTime() + 120_000), now]);
      jobs.push({ planId: row.plan_id, userId: row.user_id, cycleId: row.cycle_id, nightDate: toDateOnly(row.night_date)!, leaseToken });
    }
    return jobs;
  });
}

export async function finishCbtiPlanJob(job: CbtiPlanJob, outcome: string, retry: boolean, now = new Date()): Promise<boolean> {
  const result = await query(`UPDATE cbti_plan_jobs SET status = $5, outcome = $6,
    run_after = $7, lease_token = NULL, lease_until = NULL, updated_at = $8
    WHERE plan_id = $1 AND cycle_id = $2 AND night_date = $3 AND lease_token = $4 AND status = 'running'`,
  [job.planId, job.cycleId, job.nightDate, job.leaseToken, retry ? 'pending' : 'done', outcome,
    new Date(now.getTime() + 30 * 60_000), now]);
  return result.rowCount === 1;
}

export async function runCbtiPlanWorkerTick(now = new Date(), limit = 20) {
  const jobs = await claimCbtiPlanJobs(now, limit);
  const results: Array<{ planId: string; outcome: string }> = [];
  for (const job of jobs) {
    try {
      const result = await runDueSettlement(job.userId, null, job.nightDate, { planId: job.planId, cycleId: job.cycleId, asOfDate: shanghaiToday(now) });
      const retry = ['extend', 'awaiting_questionnaire', 'awaiting_device_sync'].includes(result.outcome);
      await finishCbtiPlanJob(job, result.outcome, retry, now);
      results.push({ planId: job.planId, outcome: result.outcome });
    } catch (error) {
      const stale = error instanceof CbtiError && ['plan_scope_changed','no_active_plan'].includes(error.code);
      await finishCbtiPlanJob(job, stale ? 'scope_changed' : 'retry_error', !stale, now);
      results.push({ planId: job.planId, outcome: stale ? 'scope_changed' : 'retry_error' });
    }
  }
  return results;
}

export function startCbtiPlanWorker(): () => void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void runCbtiPlanWorkerTick().catch(() => console.error('[cbti-worker] tick failed')).finally(() => { running = false; });
    void runWakeScheduleTick().catch(() => console.error('[cbti-wake] tick failed'));
  };
  tick();
  const timer = setInterval(tick, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
