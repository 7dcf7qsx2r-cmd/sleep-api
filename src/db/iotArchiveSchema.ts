export const IOT_ARCHIVE_MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS iot_telemetry_hour_archive (
    sn TEXT NOT NULL,
    product_key TEXT NOT NULL,
    hour_at TIMESTAMPTZ NOT NULL,
    through_id BIGINT NOT NULL,
    first_up_at TIMESTAMPTZ,
    last_up_at TIMESTAMPTZ,
    packet_count INTEGER NOT NULL,
    upstream_count INTEGER NOT NULL,
    dense_minutes INTEGER NOT NULL,
    sparse_minutes INTEGER NOT NULL,
    max_inner_gap_ms BIGINT,
    PRIMARY KEY (sn, product_key, hour_at)
  )`,
  `CREATE TABLE IF NOT EXISTS iot_telemetry_events (
    sn TEXT NOT NULL,
    product_key TEXT NOT NULL,
    hour_at TIMESTAMPTZ NOT NULL,
    event_at TIMESTAMPTZ NOT NULL,
    packet_id BIGINT NOT NULL,
    kind TEXT NOT NULL,
    side SMALLINT NOT NULL DEFAULT 0,
    details JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (sn, product_key, hour_at, event_at, packet_id, kind, side)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_iot_hour_archive_ttl ON iot_telemetry_hour_archive (hour_at)`,
  `CREATE INDEX IF NOT EXISTS idx_iot_events_ttl ON iot_telemetry_events (hour_at)`,
  `CREATE TABLE IF NOT EXISTS iot_telemetry_archive_cursor (
    sn TEXT NOT NULL,
    product_key TEXT NOT NULL,
    next_hour_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (sn, product_key)
  )`,
  `CREATE OR REPLACE FUNCTION iot_archive_connection_event() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     IF NEW.connection_at IS NULL OR NEW.connected IS NULL THEN RETURN NEW; END IF;
     IF TG_OP = 'UPDATE' AND NEW.connection_at IS NOT DISTINCT FROM OLD.connection_at
        AND NEW.connected IS NOT DISTINCT FROM OLD.connected THEN RETURN NEW; END IF;
     INSERT INTO iot_telemetry_events (sn, product_key, hour_at, event_at, packet_id, kind)
       SELECT sn, product_key, date_trunc('hour', NEW.connection_at, 'UTC'), NEW.connection_at, 0,
         CASE WHEN NEW.connected THEN 'connected' ELSE 'disconnected' END
       FROM iot_devices WHERE sn = NEW.sn ON CONFLICT DO NOTHING;
     RETURN NEW;
   END $$`,
  `CREATE OR REPLACE TRIGGER iot_archive_connection AFTER INSERT OR UPDATE OF connection_at, connected
    ON iot_monitor_state FOR EACH ROW EXECUTE FUNCTION iot_archive_connection_event()`,
  `CREATE OR REPLACE FUNCTION iot_archive_policy_event() RETURNS trigger LANGUAGE plpgsql AS $$
   DECLARE fired_at TIMESTAMPTZ := clock_timestamp();
   BEGIN
     IF TG_OP = 'UPDATE' AND (NEW.mode, NEW.target, NEW.state)
         IS NOT DISTINCT FROM (OLD.mode, OLD.target, OLD.state) THEN RETURN NEW; END IF;
     INSERT INTO iot_telemetry_events (sn, product_key, hour_at, event_at, packet_id, kind, details)
     VALUES (NEW.sn, NEW.product_key, date_trunc('hour', fired_at, 'UTC'), fired_at, 0,
       'reporting_policy', jsonb_build_object('mode', NEW.mode, 'target', NEW.target,
                                             'observed', NEW.observed, 'state', NEW.state))
     ON CONFLICT DO NOTHING;
     RETURN NEW;
   END $$`,
  `CREATE OR REPLACE TRIGGER iot_archive_policy AFTER INSERT OR UPDATE OF mode, target, state
    ON iot_reporting_policies FOR EACH ROW EXECUTE FUNCTION iot_archive_policy_event()`,
];
