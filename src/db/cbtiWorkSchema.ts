export const CBTI_WORK_MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS cbti_plan_jobs (
    plan_id UUID NOT NULL REFERENCES cbti_plans(id) ON DELETE CASCADE,
    cycle_id INT NOT NULL,
    night_date DATE NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','canceled')),
    attempts INT NOT NULL DEFAULT 0,
    run_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    lease_token UUID,
    lease_until TIMESTAMPTZ,
    outcome TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (plan_id, cycle_id, night_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cbti_jobs_due ON cbti_plan_jobs(status, run_after, lease_until)`,
];
