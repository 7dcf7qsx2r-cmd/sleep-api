/** Keep in sync with sleep-mqtt/auth/src/monitorSchema.ts. */
export const IOT_MONITOR_MIGRATION_STATEMENTS = [
  `ALTER TABLE iot_devices ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE`,
  `UPDATE iot_devices SET is_test = TRUE WHERE sn = 'SIM-CISIP-0001' AND NOT is_test`,
  `CREATE TABLE IF NOT EXISTS iot_monitor_state (
    sn TEXT PRIMARY KEY REFERENCES iot_devices(sn) ON DELETE CASCADE,
    first_connected_at TIMESTAMPTZ,
    connection_at TIMESTAMPTZ,
    connected BOOLEAN,
    last_upstream_at TIMESTAMPTZ,
    occupancy TEXT,
    occupancy_at TIMESTAMPTZ,
    occupancy_since TIMESTAMPTZ,
    occupancy_observed_at TIMESTAMPTZ
  )`,
  `CREATE TABLE IF NOT EXISTS iot_monitor_usage_days (
    sn TEXT NOT NULL REFERENCES iot_devices(sn) ON DELETE CASCADE,
    day DATE NOT NULL,
    last_used_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (sn, day)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_iot_monitor_usage_day ON iot_monitor_usage_days(day, sn)`,
  `CREATE TABLE IF NOT EXISTS iot_monitor_ingest (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    heartbeat_at TIMESTAMPTZ NOT NULL,
    continuous_since TIMESTAMPTZ NOT NULL,
    broker_started_at TIMESTAMPTZ
  )`,
  `CREATE OR REPLACE FUNCTION iot_monitor_direction(topic TEXT) RETURNS TEXT
   LANGUAGE SQL IMMUTABLE STRICT AS $$
     SELECT CASE
       WHEN suffix ~ '^(up/|thing/property/post$|thing/event/.+/post$|thing/ota/(progress|version)$|thing/service/(.+_reply|.+/reply)$|ota/(progress|version)$)' THEN 'up'
       WHEN suffix ~ '^(down/|thing/service/|thing/property/(set|get|post_reply)$|thing/event/.+/post_reply$|thing/ota/upgrade$|ota/upgrade$)' THEN 'down'
       ELSE 'unknown'
     END
     FROM (SELECT regexp_replace(lower(topic), '^/*(sys/)?[^/]+/[^/]+/', '') AS suffix) t
   $$`,
  `CREATE OR REPLACE FUNCTION iot_monitor_occupancy(product TEXT, body JSONB) RETURNS TEXT
   LANGUAGE SQL IMMUTABLE STRICT AS $$
     WITH inputs AS (
       SELECT CASE WHEN jsonb_typeof(body->'params') = 'object' THEN body->'params'
                   WHEN jsonb_typeof(body->'payload') = 'object' THEN body->'payload' ELSE body END AS props
     ), reports AS (
       SELECT props, COALESCE(props->'SleepReportNew', props->'sleepReportNew', props) AS sleep FROM inputs
     ), fields AS (
       SELECT props->'deviceStatus'->>'person' AS pillow,
              CASE WHEN props ? 'SleepReportNew' OR props ? 'sleepReportNew' THEN sleep->>'person' END AS pillow_report,
              props->'airbagsPerson'->>0 AS mattress_left,
              props->'airbagsPerson'->>1 AS mattress_right,
              sleep->'ibNew' AS mattress_report,
              COALESCE(sleep->'ISWBSleepReport', sleep->'iswbSleepReport') AS lumbar_report,
              props->>'isbed' AS thin, props FROM reports
     )
     SELECT CASE product
       WHEN 'cis_ip' THEN CASE
         WHEN pillow IS NULL AND pillow_report IS NULL THEN NULL
         WHEN pillow IS NOT NULL AND pillow_report IS NOT NULL AND pillow <> pillow_report THEN 'unknown'
         WHEN COALESCE(pillow, pillow_report) = '1' THEN 'occupied'
         WHEN COALESCE(pillow, pillow_report) = '0' THEN 'idle'
         ELSE 'unknown' END
       WHEN 'cis_ib' THEN CASE
         WHEN mattress_left = '1' OR mattress_right = '1' THEN 'occupied'
         WHEN mattress_left = '2' AND mattress_right = '2' THEN 'idle'
         WHEN props ? 'airbagsPerson' THEN 'unknown'
         WHEN mattress_report->>0 = '1' OR mattress_report->>6 = '1' THEN 'occupied'
         WHEN mattress_report->>0 = '0' AND mattress_report->>6 = '0' THEN 'idle'
         WHEN mattress_report IS NOT NULL THEN 'unknown' ELSE NULL END
       WHEN 'cis_iswb' THEN CASE
         WHEN lumbar_report->>0 = '1' OR lumbar_report->>5 = '1' THEN 'occupied'
         WHEN lumbar_report->>0 = '0' AND lumbar_report->>5 = '0' THEN 'idle'
         WHEN lumbar_report IS NOT NULL THEN 'unknown' ELSE NULL END
       WHEN 'br_mattress' THEN CASE thin
         WHEN '1' THEN 'occupied' WHEN '0' THEN 'idle'
         ELSE CASE WHEN thin IS NOT NULL THEN 'unknown' END END
       ELSE NULL
     END FROM fields
   $$`,
  `CREATE OR REPLACE FUNCTION iot_monitor_track_message() RETURNS trigger LANGUAGE plpgsql AS $$
   DECLARE
     evidence TEXT;
     evidence_since TIMESTAMPTZ;
   BEGIN
     IF iot_monitor_direction(NEW.topic) <> 'up' OR jsonb_typeof(NEW.raw_json) <> 'object'
       OR NOT EXISTS (SELECT 1 FROM iot_devices d WHERE d.sn = NEW.sn AND d.product_key = NEW.product_key) THEN
       RETURN NEW;
     END IF;
     IF NEW.topic ~* '/(thing/property/post|up/(property|telemetry|status)(/.*)?)$' THEN
       evidence := iot_monitor_occupancy(NEW.product_key, NEW.raw_json);
     END IF;
     INSERT INTO iot_monitor_state AS s
       (sn, last_upstream_at, occupancy, occupancy_at, occupancy_since, occupancy_observed_at)
     VALUES (NEW.sn, NEW.received_at, evidence,
       CASE WHEN evidence IS NOT NULL THEN NEW.received_at END,
       CASE WHEN evidence = 'occupied' THEN NEW.received_at END,
       CASE WHEN evidence IN ('occupied', 'idle') THEN NEW.received_at END)
     ON CONFLICT (sn) DO UPDATE SET
       last_upstream_at = GREATEST(s.last_upstream_at, EXCLUDED.last_upstream_at),
       occupancy = CASE WHEN EXCLUDED.occupancy_at >= COALESCE(s.occupancy_at, '-infinity') THEN EXCLUDED.occupancy ELSE s.occupancy END,
       occupancy_at = GREATEST(s.occupancy_at, EXCLUDED.occupancy_at),
       occupancy_observed_at = LEAST(s.occupancy_observed_at, EXCLUDED.occupancy_observed_at),
       occupancy_since = CASE
         WHEN EXCLUDED.occupancy_at IS NULL OR EXCLUDED.occupancy_at <= s.occupancy_at THEN s.occupancy_since
         WHEN EXCLUDED.occupancy <> 'occupied' THEN NULL
         WHEN s.occupancy = 'occupied' AND s.occupancy_since IS NOT NULL
           AND EXCLUDED.occupancy_at - s.occupancy_at <= INTERVAL '90 seconds'
           AND NOT COALESCE(s.connected = FALSE AND s.connection_at >= s.occupancy_at, FALSE)
           THEN s.occupancy_since
         ELSE EXCLUDED.occupancy_since END
     RETURNING occupancy_since INTO evidence_since;

     IF evidence = 'occupied' AND NEW.received_at >= evidence_since + INTERVAL '5 minutes' THEN
       INSERT INTO iot_monitor_usage_days (sn, day, last_used_at)
       VALUES (NEW.sn, (NEW.received_at AT TIME ZONE 'Asia/Shanghai')::date, NEW.received_at)
       ON CONFLICT (sn, day) DO UPDATE SET last_used_at = GREATEST(iot_monitor_usage_days.last_used_at, EXCLUDED.last_used_at);
     END IF;
     RETURN NEW;
   END $$`,
  `CREATE OR REPLACE TRIGGER iot_monitor_message AFTER INSERT ON iot_messages
   FOR EACH ROW EXECUTE FUNCTION iot_monitor_track_message()`,
];
