/**
 * 生物雷达 / BR 系列床垫（OmeSoft 云端推送）表结构。
 * 双雷达设备（radarNumber 1/2 = 床的两侧）共用一个 MAC，实时与报告都按 (mac, radar_number) 区分。
 */
export const RADAR_MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS radar_realtime_latest (
    mac TEXT NOT NULL,
    radar_number INT NOT NULL DEFAULT 1,
    heart_rate INT,
    respiratory_rate INT,
    isbed INT,
    signal INT,
    alarm_type INT,
    online INT,
    time_stamp TIMESTAMPTZ,
    raw_json JSONB NOT NULL DEFAULT '{}',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (mac, radar_number)
  )`,
  `UPDATE radar_realtime_latest SET radar_number = 1 WHERE radar_number IS NULL`,
  `ALTER TABLE radar_realtime_latest ALTER COLUMN radar_number SET DEFAULT 1`,
  `ALTER TABLE radar_realtime_latest ALTER COLUMN radar_number SET NOT NULL`,
  // 旧库主键只有 mac：双雷达两侧会互相覆盖，升级为 (mac, radar_number)
  `DO $$
  DECLARE pk_name TEXT;
  BEGIN
    SELECT c.conname INTO pk_name
    FROM pg_constraint c
    WHERE c.conrelid = 'radar_realtime_latest'::regclass
      AND c.contype = 'p'
      AND array_length(c.conkey, 1) = 1;
    IF pk_name IS NOT NULL THEN
      EXECUTE format('ALTER TABLE radar_realtime_latest DROP CONSTRAINT %I', pk_name);
      ALTER TABLE radar_realtime_latest ADD PRIMARY KEY (mac, radar_number);
    END IF;
  END $$`,
  `CREATE INDEX IF NOT EXISTS idx_radar_realtime_updated ON radar_realtime_latest (updated_at DESC)`,

  `CREATE TABLE IF NOT EXISTS radar_sleep_reports (
    sleep_id TEXT NOT NULL,
    mac TEXT NOT NULL,
    radar_number INT NOT NULL DEFAULT 1,
    inbed_time INT,
    outbed_time INT,
    deep_sleeptime INT,
    light_sleeptime INT,
    rem_time INT,
    wake_time INT,
    sleep_score INT,
    sdate TIMESTAMPTZ,
    edate TIMESTAMPTZ,
    assess_json JSONB,
    heartlist_json JSONB,
    resplist_json JSONB,
    datelist_json JSONB,
    raw_json JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (mac, radar_number, sleep_id)
  )`,
  `ALTER TABLE radar_sleep_reports ADD COLUMN IF NOT EXISTS radar_number INT NOT NULL DEFAULT 1`,
  `DO $$
  DECLARE pk_name TEXT;
  BEGIN
    SELECT c.conname INTO pk_name FROM pg_constraint c
    WHERE c.conrelid = 'radar_sleep_reports'::regclass
      AND c.contype = 'p' AND array_length(c.conkey, 1) = 1;
    IF pk_name IS NOT NULL THEN
      EXECUTE format('ALTER TABLE radar_sleep_reports DROP CONSTRAINT %I', pk_name);
      ALTER TABLE radar_sleep_reports ADD PRIMARY KEY (mac, radar_number, sleep_id);
    END IF;
  END $$`,
  `CREATE INDEX IF NOT EXISTS idx_radar_reports_mac ON radar_sleep_reports (mac, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_radar_reports_mac_radar ON radar_sleep_reports (mac, radar_number, created_at DESC)`,

  // Only trusted provisioning may create a grant after verifying device possession.
  `CREATE TABLE IF NOT EXISTS radar_device_bindings (
    mac TEXT NOT NULL CHECK (mac ~ '^[0-9A-F]{12}$'),
    radar_number INT NOT NULL CHECK (radar_number IN (1, 2)),
    user_id UUID NOT NULL,
    bound_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (mac, radar_number)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_radar_device_bindings_user ON radar_device_bindings (user_id)`,
  `CREATE TABLE IF NOT EXISTS radar_vendor_identity (
    mac TEXT PRIMARY KEY CHECK (mac ~ '^[0-9A-F]{12}$'),
    iot_sn TEXT NOT NULL UNIQUE,
    device_type TEXT NOT NULL DEFAULT 'unknown' CHECK (device_type IN ('unknown', 'radar', 'thin_mattress')),
    classified_at TIMESTAMPTZ
  )`,
  // BR #4/#5: keep existing trusted radar grants unchanged. A later authenticated
  // classification as radar must disallow a BR grant made before the first packet.
  `ALTER TABLE radar_device_bindings ADD COLUMN IF NOT EXISTS br_grant_id UUID`,
  `CREATE OR REPLACE VIEW radar_authorized_bindings AS
     SELECT b.mac,b.radar_number,b.user_id,b.bound_at,
            (b.br_grant_id IS NOT NULL OR COALESCE(v.device_type = 'thin_mattress',false)) AS is_br,
            b.br_grant_id
     FROM radar_device_bindings b LEFT JOIN radar_vendor_identity v ON v.mac=b.mac
     WHERE b.br_grant_id IS NULL OR v.device_type IS DISTINCT FROM 'radar'`,
  `CREATE TABLE IF NOT EXISTS radar_br_activations (
    mac TEXT NOT NULL CHECK (mac ~ '^[0-9A-F]{12}$'),
    radar_number INT NOT NULL CHECK (radar_number IN (1, 2)),
    revision UUID NOT NULL DEFAULT gen_random_uuid(),
    code_digest TEXT,
    expires_at TIMESTAMPTZ,
    CHECK ((code_digest IS NULL) = (expires_at IS NULL)),
    PRIMARY KEY (mac, radar_number)
  )`,
  `CREATE TABLE IF NOT EXISTS radar_realtime_dedupe (
    mac TEXT NOT NULL,
    radar_number INT NOT NULL CHECK (radar_number IN (1, 2)),
    source_at TIMESTAMPTZ NOT NULL,
    fingerprint TEXT NOT NULL,
    seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (mac, radar_number, source_at, fingerprint)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_radar_realtime_dedupe_seen ON radar_realtime_dedupe (seen_at)`,
  `CREATE TABLE IF NOT EXISTS radar_report_dedupe (
    mac TEXT NOT NULL,
    radar_number INT NOT NULL CHECK (radar_number IN (1, 2)),
    sleep_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (mac, radar_number, sleep_id, fingerprint)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_radar_report_dedupe_seen ON radar_report_dedupe (seen_at)`,
];
