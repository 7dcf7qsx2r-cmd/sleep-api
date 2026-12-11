export const IOT_REPORTING_MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS iot_reporting_policies (
    product_key TEXT NOT NULL,
    sn TEXT NOT NULL,
    user_id UUID NOT NULL,
    bound_at TIMESTAMPTZ NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('adaptive', 'high_frequency')),
    target TEXT CHECK (target IN ('high', 'low')),
    observed TEXT NOT NULL DEFAULT 'unknown' CHECK (observed IN ('high', 'low', 'unknown')),
    observed_at TIMESTAMPTZ,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('observing', 'pending', 'verified', 'failed')),
    occupancy TEXT NOT NULL DEFAULT 'unknown' CHECK (occupancy IN ('occupied', 'empty', 'unknown')),
    pressure_baseline_left DOUBLE PRECISION,
    pressure_baseline_right DOUBLE PRECISION,
    last_connection_at TIMESTAMPTZ,
    last_attempt_at TIMESTAMPTZ,
    attempt_count INT NOT NULL DEFAULT 0,
    next_check_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (product_key, sn),
    FOREIGN KEY (product_key, sn) REFERENCES iot_device_bindings(product_key, sn) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_iot_reporting_due ON iot_reporting_policies (next_check_at, sn)`,
];
