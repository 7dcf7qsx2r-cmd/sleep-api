/** 仅可信服务端适配器写候选；当前事实可修订，结算保存所用版本。 */
export const CBTI_NIGHT_FACT_MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS cbti_summary_adapter_policies (
    adapter_id TEXT NOT NULL,
    algorithm_version TEXT NOT NULL,
    verified BOOLEAN NOT NULL DEFAULT FALSE,
    verification_ref TEXT NOT NULL,
    verified_by TEXT NOT NULL,
    min_coverage DOUBLE PRECISION NOT NULL DEFAULT 0.90 CHECK (min_coverage > 0 AND min_coverage <= 1),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (adapter_id, algorithm_version)
  )`,
  `CREATE TABLE IF NOT EXISTS cbti_device_source_summaries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    binding_id TEXT NOT NULL,
    device_kind TEXT NOT NULL,
    device_id TEXT NOT NULL,
    device_channel TEXT NOT NULL DEFAULT '',
    night_date DATE NOT NULL,
    adapter_id TEXT NOT NULL,
    algorithm_version TEXT NOT NULL,
    session_id TEXT NOT NULL,
    summary_revision INT NOT NULL CHECK (summary_revision > 0),
    candidate_json JSONB NOT NULL,
    input_fingerprint TEXT NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, binding_id, adapter_id, algorithm_version, session_id, summary_revision)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cbti_source_summaries_night
   ON cbti_device_source_summaries (user_id, night_date, device_kind, device_id, device_channel)`,
  `CREATE TABLE IF NOT EXISTS cbti_night_facts (
    plan_id UUID NOT NULL REFERENCES cbti_plans(id) ON DELETE CASCADE,
    cycle_id INT NOT NULL,
    night_date DATE NOT NULL,
    fact_revision INT NOT NULL DEFAULT 1,
    input_fingerprint TEXT NOT NULL,
    fact_json JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (plan_id, cycle_id, night_date)
  )`,
  `CREATE TABLE IF NOT EXISTS cbti_night_fact_revisions (
    plan_id UUID NOT NULL REFERENCES cbti_plans(id) ON DELETE CASCADE,
    cycle_id INT NOT NULL,
    night_date DATE NOT NULL,
    fact_revision INT NOT NULL,
    input_fingerprint TEXT NOT NULL,
    fact_json JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (plan_id, cycle_id, night_date, fact_revision)
  )`,
];
