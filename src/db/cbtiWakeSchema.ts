/** Configuration state is separate from the device's actual wake execution. */
export const CBTI_WAKE_MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS cbti_wake_capabilities (
    product_key TEXT NOT NULL, device_id TEXT NOT NULL, binding_bound_at TIMESTAMPTZ NOT NULL,
    firmware_version TEXT NOT NULL, protocol_version TEXT NOT NULL,
    verification_ref TEXT NOT NULL CHECK (length(verification_ref) > 0),
    verified_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (product_key, device_id, binding_bound_at, firmware_version),
    CHECK (expires_at > verified_at)
  )`,
  `CREATE TABLE IF NOT EXISTS cbti_wake_schedules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan_id UUID REFERENCES cbti_plans(id) ON DELETE SET NULL, cycle_id INT NOT NULL,
    product_key TEXT NOT NULL, device_id TEXT NOT NULL, bed_side INT NOT NULL CHECK (bed_side IN (0,1)),
    binding_bound_at TIMESTAMPTZ NOT NULL, firmware_version TEXT NOT NULL, protocol_version TEXT NOT NULL,
    desired_enabled BOOLEAN NOT NULL DEFAULT TRUE, desired_generation INT NOT NULL DEFAULT 1,
    version INT NOT NULL DEFAULT 1, plan_revision INT NOT NULL,
    desired_config_json JSONB NOT NULL, original_config_json JSONB NOT NULL,
    last_sent_config_json JSONB, confirmed_config_json JSONB,
    last_sent_at TIMESTAMPTZ, confirmed_at TIMESTAMPTZ,
    status TEXT NOT NULL CHECK (status IN ('pending_publish','awaiting_readback','confirmed','failed','unknown','pending_revoke','revoked','manual_change')),
    execution_status TEXT NOT NULL DEFAULT 'not_reported' CHECK (execution_status = 'not_reported'),
    reason TEXT, revoke_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_cbti_wake_physical_target
   ON cbti_wake_schedules (product_key, device_id, bed_side) WHERE status <> 'revoked'`,
  `CREATE INDEX IF NOT EXISTS idx_cbti_wake_user ON cbti_wake_schedules (user_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS cbti_wake_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(), schedule_id UUID NOT NULL REFERENCES cbti_wake_schedules(id) ON DELETE CASCADE,
    generation INT NOT NULL, operation TEXT NOT NULL CHECK (operation IN ('write','revoke')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','dispatching','awaiting_readback','succeeded','canceled','unknown','failed')),
    config_json JSONB NOT NULL, run_after TIMESTAMPTZ NOT NULL, deadline TIMESTAMPTZ NOT NULL,
    lease_until TIMESTAMPTZ, sent_at TIMESTAMPTZ, attempts INT NOT NULL DEFAULT 0,
    reason TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (schedule_id, generation, operation)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cbti_wake_job_claim ON cbti_wake_jobs (status, run_after, deadline)`,
];
