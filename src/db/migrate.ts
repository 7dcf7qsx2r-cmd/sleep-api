import { pathToFileURL } from 'node:url';
import { closeDb, query } from './client.js';
import { IOT_MIGRATION_STATEMENTS } from './iotSchema.js';
import { CBTI_MIGRATION_STATEMENTS } from './cbtiSchema.js';
import { CBTI_NIGHT_FACT_MIGRATION_STATEMENTS } from './cbtiNightFactSchema.js';
import { CBTI_WORK_MIGRATION_STATEMENTS } from './cbtiWorkSchema.js';
import { CBTI_WAKE_MIGRATION_STATEMENTS } from './cbtiWakeSchema.js';
import { RADAR_MIGRATION_STATEMENTS } from './radarSchema.js';

export const MIGRATION_STATEMENTS = [
  `CREATE EXTENSION IF NOT EXISTS "pgcrypto"`,
  `CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
)`,
  `CREATE TABLE IF NOT EXISTS guest_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  merged_to_user_id UUID REFERENCES users(id)
)`,
  `CREATE TABLE IF NOT EXISTS user_profiles (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  nickname TEXT,
  version INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
  `CREATE TABLE IF NOT EXISTS ai_usage_daily (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('guest', 'user')),
  subject_id UUID NOT NULL,
  usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
  chat_count INT NOT NULL DEFAULT 0,
  interpret_count INT NOT NULL DEFAULT 0,
  stt_count INT NOT NULL DEFAULT 0,
  stt_seconds INT NOT NULL DEFAULT 0,
  tts_count INT NOT NULL DEFAULT 0,
  tts_chars INT NOT NULL DEFAULT 0,
  UNIQUE (subject_type, subject_id, usage_date)
)`,
  `ALTER TABLE ai_usage_daily ADD COLUMN IF NOT EXISTS stt_count INT NOT NULL DEFAULT 0`,
  `ALTER TABLE ai_usage_daily ADD COLUMN IF NOT EXISTS stt_seconds INT NOT NULL DEFAULT 0`,
  `ALTER TABLE ai_usage_daily ADD COLUMN IF NOT EXISTS tts_count INT NOT NULL DEFAULT 0`,
  `ALTER TABLE ai_usage_daily ADD COLUMN IF NOT EXISTS tts_chars INT NOT NULL DEFAULT 0`,
  `CREATE INDEX IF NOT EXISTS idx_ai_usage_subject
  ON ai_usage_daily (subject_type, subject_id, usage_date)`,
  `CREATE TABLE IF NOT EXISTS voice_quota_reservations (
    subject_type TEXT NOT NULL,
    subject_id UUID NOT NULL,
    feature TEXT NOT NULL CHECK (feature IN ('stt', 'tts')),
    operation_id TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
    units INT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('reserved', 'committed', 'released')),
    lease_id UUID,
    expires_at TIMESTAMPTZ,
    attempts INT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (subject_type, subject_id, feature, operation_id)
  )`,
  `CREATE INDEX IF NOT EXISTS voice_reservations_expiry_idx
   ON voice_quota_reservations (expires_at) WHERE lease_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  key_hash TEXT NOT NULL,
  action TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  request_count INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (key_hash, action, window_start)
)`,
  `CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_expiry
  ON rate_limit_buckets (expires_at)`,
  `CREATE TABLE IF NOT EXISTS voice_usage_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  feature TEXT NOT NULL CHECK (feature IN ('stt', 'tts', 'guest_mint', 'client_playback')),
  outcome TEXT NOT NULL,
  subject_type TEXT,
  subject_hash TEXT,
  units INT NOT NULL DEFAULT 0,
  latency_ms INT NOT NULL DEFAULT 0,
  scene TEXT,
  engine TEXT,
  reason_code TEXT,
  request_id TEXT,
  provider_status INT,
  provider_trace_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS scene TEXT`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS engine TEXT`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS reason_code TEXT`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS request_id TEXT`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS provider_id TEXT`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS provider_model TEXT`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS config_version TEXT`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS playback_id TEXT`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS operation_id TEXT`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS first_audio_ms INT`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS first_transcript_ms INT`,
  `ALTER TABLE voice_usage_events ADD COLUMN IF NOT EXISTS provider_attempt BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE voice_usage_events DROP CONSTRAINT IF EXISTS voice_usage_events_feature_check,
    ADD CONSTRAINT voice_usage_events_feature_check CHECK (feature IN ('stt', 'tts', 'guest_mint', 'client_playback', 'client_asr'))`,
  `CREATE INDEX IF NOT EXISTS idx_voice_usage_events_feature_time
  ON voice_usage_events (feature, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_guest_device
  ON guest_sessions (device_id)`,
  `CREATE TABLE IF NOT EXISTS data_blobs (
  owner_type TEXT NOT NULL CHECK (owner_type IN ('guest', 'user')),
  owner_id UUID NOT NULL,
  domain TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}',
  version INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_type, owner_id, domain)
)`,
  `CREATE INDEX IF NOT EXISTS idx_data_blobs_updated
  ON data_blobs (owner_type, owner_id, updated_at)`,
  `CREATE TABLE IF NOT EXISTS sync_changelog (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_type TEXT NOT NULL,
  owner_id UUID NOT NULL,
  domain TEXT NOT NULL,
  version INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
  `CREATE INDEX IF NOT EXISTS idx_sync_changelog_owner_time
  ON sync_changelog (owner_type, owner_id, created_at)`,
  `DELETE FROM data_blobs AS b USING guest_sessions AS g
   WHERE b.owner_type = 'guest' AND b.owner_id = g.id
     AND g.merged_to_user_id IS NOT NULL
     AND b.domain IN ('user_memory', 'user_facts', 'chat_messages', 'consult_summaries', 'privacy_consent')`,
  `UPDATE data_blobs
   SET data = (data - 'voice' - 'chatSpeed' - 'bedtimeSpeed' - 'nativeRate' - 'nativePitch')
     || jsonb_build_object(
       'schemaVersion', 3,
       'voiceStyleId', CASE
         WHEN data->>'voiceStyleId' IN ('gentle_companion', 'moon_rational', 'morning_light', 'playful_cute')
           THEN data->>'voiceStyleId'
         ELSE 'gentle_companion'
       END
     ),
     version = version + 1,
     updated_at = NOW()
   WHERE domain = 'voice_prefs'
     AND (
       data->>'schemaVersion' IS DISTINCT FROM '3'
       OR data ? 'voice'
       OR data ? 'chatSpeed'
       OR data ? 'bedtimeSpeed'
     )`,
  `CREATE TABLE IF NOT EXISTS energy_accounts (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance INT NOT NULL DEFAULT 0,
  total_earned INT NOT NULL DEFAULT 0,
  total_spent INT NOT NULL DEFAULT 0,
  streak_days INT NOT NULL DEFAULT 0,
  max_streak_days INT NOT NULL DEFAULT 0,
  daily_earned INT NOT NULL DEFAULT 0,
  daily_cap INT NOT NULL DEFAULT 200,
  daily_earned_date DATE NOT NULL DEFAULT CURRENT_DATE,
  last_check_in DATE,
  version INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
  `ALTER TABLE energy_accounts
   ADD COLUMN IF NOT EXISTS daily_earned_date DATE NOT NULL DEFAULT CURRENT_DATE`,
  `ALTER TABLE energy_accounts ALTER COLUMN balance SET DEFAULT 0`,
  `ALTER TABLE energy_accounts ALTER COLUMN total_earned SET DEFAULT 0`,
  `CREATE TABLE IF NOT EXISTS energy_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  amount INT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_id TEXT,
  related_user_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
  `ALTER TABLE energy_transactions
   DROP CONSTRAINT IF EXISTS energy_transactions_source_id_key`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_energy_transactions_user_source
   ON energy_transactions (user_id, source_id)
   WHERE source_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS energy_task_daily (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
  completed_count INT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, task_id, usage_date)
)`,
  `CREATE TABLE IF NOT EXISTS shop_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL,
  payment_method TEXT NOT NULL,
  energy_spent INT,
  rmb_amount NUMERIC(10,2),
  status TEXT NOT NULL DEFAULT 'completed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
  `CREATE INDEX IF NOT EXISTS idx_shop_orders_user
  ON shop_orders (user_id, created_at DESC)`,
  `ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS quantity INT NOT NULL DEFAULT 1`,
  `ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS product_snapshot_json JSONB NOT NULL DEFAULT '{}'`,
  `ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS address_snapshot_json JSONB`,
  `ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
  `ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS out_trade_no TEXT`,
  `ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS alipay_trade_no TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_shop_orders_out_trade_no ON shop_orders (out_trade_no)`,
  `CREATE TABLE IF NOT EXISTS shop_order_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES shop_orders(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    before_status TEXT,
    after_status TEXT,
    note TEXT,
    actor_type TEXT NOT NULL DEFAULT 'system' CHECK (actor_type IN ('system', 'admin', 'user')),
    actor_id TEXT,
    metadata_json JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_shop_order_events_order_created
   ON shop_order_events (order_id, created_at ASC)`,

  `CREATE TABLE IF NOT EXISTS shop_products (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL DEFAULT 'recommend' CHECK (category IN ('recommend', 'sleep', 'wellness', 'beauty', 'energy')),
    icon TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    ai_reason TEXT NOT NULL DEFAULT '',
    shop_name TEXT NOT NULL DEFAULT '小眠官方',
    image_slides JSONB NOT NULL DEFAULT '[]',
    details JSONB NOT NULL DEFAULT '[]',
    energy_price INT NOT NULL DEFAULT 0,
    original_energy_price INT NOT NULL DEFAULT 0,
    rmb_price NUMERIC(10,2) NOT NULL DEFAULT 0,
    original_rmb_price NUMERIC(10,2) NOT NULL DEFAULT 0,
    stock INT,
    status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft', 'published', 'archived')),
    sort_order INT NOT NULL DEFAULT 0,
    published_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE shop_products
   ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'recommend'`,
  `ALTER TABLE shop_products
   DROP CONSTRAINT IF EXISTS shop_products_category_check`,
  `ALTER TABLE shop_products
   ADD CONSTRAINT shop_products_category_check
   CHECK (category IN ('recommend', 'sleep', 'wellness', 'beauty', 'energy'))`,
  `CREATE INDEX IF NOT EXISTS idx_shop_products_status_sort
   ON shop_products (status, sort_order ASC, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_shop_products_category_status_sort
   ON shop_products (category, status, sort_order ASC, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS experts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    avatar_url TEXT,
    bio TEXT NOT NULL DEFAULT '',
    tags JSONB NOT NULL DEFAULT '[]',
    service_methods JSONB NOT NULL DEFAULT '[]',
    price_rmb NUMERIC(10,2) NOT NULL DEFAULT 0,
    sort_order INT NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'published', 'archived')),
    review_note TEXT,
    published_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_experts_status_sort
   ON experts (status, sort_order ASC, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS expert_credentials (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    expert_id UUID NOT NULL REFERENCES experts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    image_url TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    review_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_expert_credentials_expert
   ON expert_credentials (expert_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS expert_schedules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    expert_id UUID NOT NULL REFERENCES experts(id) ON DELETE CASCADE,
    weekday INT NOT NULL CHECK (weekday BETWEEN 0 AND 6),
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    is_available BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_expert_schedules_expert
   ON expert_schedules (expert_id, weekday, start_time)`,
  `CREATE TABLE IF NOT EXISTS expert_consultations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    expert_id UUID NOT NULL REFERENCES experts(id) ON DELETE RESTRICT,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    preferred_time TEXT NOT NULL,
    privacy_consent BOOLEAN NOT NULL DEFAULT TRUE,
    status TEXT NOT NULL DEFAULT 'submitted'
      CHECK (status IN ('submitted', 'accepted', 'replied', 'completed', 'cancelled')),
    expert_reply TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_expert_consultations_user
   ON expert_consultations (user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_expert_consultations_expert
   ON expert_consultations (expert_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS content_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    content_key TEXT NOT NULL UNIQUE,
    placement TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    image_url TEXT,
    action_url TEXT,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
    sort_order INT NOT NULL DEFAULT 0,
    metadata_json JSONB NOT NULL DEFAULT '{}',
    published_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_content_items_placement_status_sort
   ON content_items (placement, status, sort_order ASC, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS growth_campaigns (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'in_app',
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'ended')),
    goal TEXT NOT NULL DEFAULT '',
    budget_rmb NUMERIC(10,2) NOT NULL DEFAULT 0,
    starts_at TIMESTAMPTZ,
    ends_at TIMESTAMPTZ,
    config_json JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_growth_campaigns_status_created
   ON growth_campaigns (status, created_at DESC)`,

  // === P3: Social + Push ===
  `CREATE TABLE IF NOT EXISTS friendships (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    friend_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'blocked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, friend_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_friendships_user ON friendships (user_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_friendships_friend ON friendships (friend_id, status)`,

  `CREATE TABLE IF NOT EXISTS dream_bottles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    mood_tags TEXT[] DEFAULT '{}',
    bottle_type TEXT NOT NULL DEFAULT 'random' CHECK (bottle_type IN ('random', 'directed')),
    recipient_id UUID REFERENCES users(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'floating' CHECK (status IN ('floating', 'picked', 'replied', 'archived')),
    picked_by UUID REFERENCES users(id) ON DELETE SET NULL,
    picked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bottles_sender ON dream_bottles (sender_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_bottles_status ON dream_bottles (status, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_bottles_picked ON dream_bottles (picked_by, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS bottle_replies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    bottle_id UUID NOT NULL REFERENCES dream_bottles(id) ON DELETE CASCADE,
    sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_replies_bottle ON bottle_replies (bottle_id, created_at)`,

  `CREATE TABLE IF NOT EXISTS bottle_reads (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bottle_id UUID NOT NULL REFERENCES dream_bottles(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, bottle_id)
  )`,

  `CREATE TABLE IF NOT EXISTS feed_posts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL DEFAULT 'milestone' CHECK (type IN ('milestone', 'dream_share', 'check_in', 'achievement')),
    content_json JSONB NOT NULL DEFAULT '{}',
    like_count INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feed_created ON feed_posts (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_feed_user ON feed_posts (user_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS feed_likes (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    post_id UUID NOT NULL REFERENCES feed_posts(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, post_id)
  )`,
  `CREATE TABLE IF NOT EXISTS feed_comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    post_id UUID NOT NULL REFERENCES feed_posts(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 500),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feed_comments_post_created
   ON feed_comments (post_id, created_at ASC, id ASC)`,

  `CREATE TABLE IF NOT EXISTS user_follows (
    follower_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    followed_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (follower_id, followed_id),
    CHECK (follower_id <> followed_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_follows_followed
   ON user_follows (followed_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS feed_tips (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    post_id UUID NOT NULL REFERENCES feed_posts(id) ON DELETE CASCADE,
    sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount INT NOT NULL CHECK (amount > 0),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (sender_id, idempotency_key),
    CHECK (sender_id <> recipient_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feed_tips_post_created
   ON feed_tips (post_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS feed_reports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    post_id UUID NOT NULL REFERENCES feed_posts(id) ON DELETE CASCADE,
    reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 64),
    details TEXT CHECK (details IS NULL OR char_length(details) <= 1000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (post_id, reporter_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feed_reports_created
   ON feed_reports (created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS night_school_checkins (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    main_concern TEXT NOT NULL,
    episode_index INT NOT NULL,
    night_date DATE NOT NULL,
    online_until TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, main_concern, night_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_night_school_checkins_cohort
   ON night_school_checkins (main_concern, night_date, online_until DESC)`,

  `CREATE TABLE IF NOT EXISTS night_school_wall_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    main_concern TEXT NOT NULL,
    episode_index INT NOT NULL,
    night_date DATE NOT NULL,
    text TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, main_concern, night_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_night_school_wall_notes_cohort
   ON night_school_wall_notes (main_concern, night_date, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS night_lab_experiments (
    id TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    night_date DATE NOT NULL,
    main_concern TEXT NOT NULL,
    experiment_kind TEXT NOT NULL,
    hypothesis_id TEXT NOT NULL,
    data_source TEXT NOT NULL,
    confidence TEXT NOT NULL,
    verification_metric TEXT,
    result_bucket TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    committed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revealed_at TIMESTAMPTZ,
    UNIQUE (user_id, night_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_night_lab_experiments_group
   ON night_lab_experiments (night_date, main_concern, experiment_kind, hypothesis_id, committed_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_night_lab_experiments_result
   ON night_lab_experiments (night_date, experiment_kind, hypothesis_id, result_bucket)`,

  `CREATE TABLE IF NOT EXISTS night_lab_group_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    experiment_id TEXT NOT NULL REFERENCES night_lab_experiments(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    night_date DATE NOT NULL,
    main_concern TEXT NOT NULL,
    experiment_kind TEXT NOT NULL,
    hypothesis_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, night_date, experiment_kind, hypothesis_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_night_lab_group_notes_group
   ON night_lab_group_notes (night_date, main_concern, experiment_kind, hypothesis_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS sleep_squads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sleep_type TEXT NOT NULL,
    main_concern TEXT,
    week_key DATE NOT NULL,
    target_nights INT NOT NULL DEFAULT 10,
    pool_reward_se INT NOT NULL DEFAULT 80,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (sleep_type, main_concern, week_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sleep_squads_lookup
   ON sleep_squads (sleep_type, main_concern, week_key)`,

  `CREATE TABLE IF NOT EXISTS sleep_squad_members (
    squad_id UUID NOT NULL REFERENCES sleep_squads(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    left_at TIMESTAMPTZ,
    PRIMARY KEY (squad_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sleep_squad_members_user
   ON sleep_squad_members (user_id, left_at, joined_at DESC)`,

  `CREATE TABLE IF NOT EXISTS sleep_squad_checkins (
    squad_id UUID NOT NULL REFERENCES sleep_squads(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    night_date DATE NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (squad_id, user_id, night_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sleep_squad_checkins_squad
   ON sleep_squad_checkins (squad_id, night_date)`,

  `CREATE TABLE IF NOT EXISTS sleep_squad_rewards (
    squad_id UUID NOT NULL REFERENCES sleep_squads(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    week_key DATE NOT NULL,
    claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (squad_id, user_id, week_key)
  )`,
  `ALTER TABLE sleep_squads ADD COLUMN IF NOT EXISTS squad_no INT NOT NULL DEFAULT 1`,
  `ALTER TABLE sleep_squads ADD COLUMN IF NOT EXISTS max_members INT NOT NULL DEFAULT 50`,
  `ALTER TABLE sleep_squads ADD COLUMN IF NOT EXISTS target_count INT NOT NULL DEFAULT 120`,
  `ALTER TABLE sleep_squads ALTER COLUMN pool_reward_se SET DEFAULT 500`,
  `UPDATE sleep_squads SET pool_reward_se = 500 WHERE pool_reward_se = 80`,
  `UPDATE sleep_squads SET target_count = 120 WHERE target_count = 10 OR target_nights = 10`,
  `WITH numbered AS (
     SELECT id, ROW_NUMBER() OVER (PARTITION BY sleep_type, week_key ORDER BY created_at, id) AS rn
     FROM sleep_squads
   )
   UPDATE sleep_squads s SET squad_no = numbered.rn FROM numbered WHERE s.id = numbered.id`,
  `ALTER TABLE sleep_squads DROP CONSTRAINT IF EXISTS sleep_squads_sleep_type_main_concern_week_key_key`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sleep_squads_type_week_no
   ON sleep_squads (sleep_type, week_key, squad_no)`,
  `CREATE INDEX IF NOT EXISTS idx_sleep_squads_type_week
   ON sleep_squads (sleep_type, week_key)`,
  `CREATE TABLE IF NOT EXISTS sleep_squad_contributions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    squad_id UUID NOT NULL REFERENCES sleep_squads(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('last_night', 'feed')),
    occurred_on DATE NOT NULL,
    source_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (squad_id, user_id, kind, occurred_on)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sleep_squad_contributions_squad
   ON sleep_squad_contributions (squad_id, user_id)`,
  `ALTER TABLE sleep_squad_rewards ADD COLUMN IF NOT EXISTS claimed_se INT NOT NULL DEFAULT 0`,

  `CREATE TABLE IF NOT EXISTS push_devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
    token TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, platform, token)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_push_user ON push_devices (user_id, platform)`,

  `CREATE TABLE IF NOT EXISTS push_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    data_json JSONB DEFAULT '{}',
    sent_at TIMESTAMPTZ,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_push_queue_sent ON push_queue (sent_at, created_at)`,

  `CREATE TABLE IF NOT EXISTS job_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    type TEXT NOT NULL CHECK (type IN ('bottle_deliver', 'push_notify', 'feed_notify')),
    payload_json JSONB NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
    attempts INT NOT NULL DEFAULT 0,
    scheduled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMPTZ,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_job_queue_pending ON job_queue (status, scheduled_at)`,

  // === 生物雷达 / BR 系列床垫（OmeSoft 云端推送）===
  ...RADAR_MIGRATION_STATEMENTS,

  // === MQTT 床旁设备（与 sleep-mqtt 共库，原文 JSONB）===
  ...IOT_MIGRATION_STATEMENTS,

  // === 手机号短信登录 ===
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users (phone) WHERE phone IS NOT NULL AND deleted_at IS NULL`,

  `CREATE TABLE IF NOT EXISTS sms_verification_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    phone TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT 'login',
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    attempt_count INT NOT NULL DEFAULT 0,
    request_ip TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sms_codes_phone_created ON sms_verification_codes (phone, created_at DESC)`,

  // === 微信登录 ===
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS wechat_unionid TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS wechat_openid TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wechat_unionid ON users (wechat_unionid) WHERE wechat_unionid IS NOT NULL AND deleted_at IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wechat_openid ON users (wechat_openid) WHERE wechat_openid IS NOT NULL AND deleted_at IS NULL`,

  // === 用户状态（管理端）===
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS merged_into_user_id UUID REFERENCES users(id)`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_at TIMESTAMPTZ`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_reason TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_users_status_created ON users (status, created_at DESC)`,

  // === 用户头像（微信等）===
  `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS avatar_url TEXT`,

  // === 管理端：角色 / 管理员 / 审计 ===
  `CREATE TABLE IF NOT EXISTS admin_roles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT UNIQUE NOT NULL,
    permissions_json JSONB NOT NULL DEFAULT '[]',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS admin_users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    role_id UUID NOT NULL REFERENCES admin_roles(id),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_admin_users_role ON admin_users (role_id)`,
  `CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_user_id UUID REFERENCES admin_users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT,
    before_json JSONB,
    after_json JSONB,
    ip TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_logs (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_admin_audit_resource ON admin_audit_logs (resource_type, resource_id)`,

  // === Dream Garden (multiplayer visit / overflow dew) ===
  `CREATE TABLE IF NOT EXISTS user_gardens (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    plants_json JSONB NOT NULL DEFAULT '[]',
    overflow_dew INT NOT NULL DEFAULT 0 CHECK (overflow_dew >= 0),
    overflow_dew_day DATE,
    plot_count INT NOT NULL DEFAULT 0 CHECK (plot_count >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_gardens_overflow
   ON user_gardens (overflow_dew_day, overflow_dew)
   WHERE overflow_dew > 0`,

  `CREATE TABLE IF NOT EXISTS garden_visit_daily (
    visitor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day DATE NOT NULL,
    visit_count INT NOT NULL DEFAULT 0 CHECK (visit_count >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (visitor_id, day)
  )`,

  `CREATE TABLE IF NOT EXISTS garden_dew_claims (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    visitor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day DATE NOT NULL,
    claim_seq INT NOT NULL,
    earned_se INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (visitor_id, owner_id, day, claim_seq)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_garden_dew_claims_visitor_day
   ON garden_dew_claims (visitor_id, day)`,

  `ALTER TABLE user_gardens ADD COLUMN IF NOT EXISTS pests_json JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE user_gardens ADD COLUMN IF NOT EXISTS pest_spawn_day DATE`,
  `ALTER TABLE user_gardens ADD COLUMN IF NOT EXISTS nourish_kind TEXT`,
  `CREATE TABLE IF NOT EXISTS garden_help_daily (
    owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    visitor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day DATE NOT NULL,
    smash_count INT NOT NULL DEFAULT 0 CHECK (smash_count >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_id, visitor_id, day)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_garden_help_daily_owner_day
   ON garden_help_daily (owner_id, day)`,

  `CREATE TABLE IF NOT EXISTS tts_provider_settings (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'siliconflow',
    xiaomi_api_key TEXT,
    voice_map_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT tts_provider_settings_provider_check CHECK (provider IN ('siliconflow', 'xiaomi'))
  )`,
  `INSERT INTO tts_provider_settings (id, provider)
   VALUES ('default', 'siliconflow')
   ON CONFLICT (id) DO NOTHING`,
  `ALTER TABLE tts_provider_settings ADD COLUMN IF NOT EXISTS previous_config_version TEXT`,
  `CREATE TABLE IF NOT EXISTS tts_render_revisions (
    version TEXT PRIMARY KEY,
    provider TEXT NOT NULL CHECK (provider IN ('siliconflow', 'xiaomi')),
    voice_map_json JSONB NOT NULL,
    last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS tts_provider_drafts (
    id TEXT PRIMARY KEY,
    revision UUID NOT NULL,
    input_json JSONB NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS voice_stream_settings (
    feature TEXT PRIMARY KEY CHECK (feature IN ('tts', 'stt')),
    revision UUID NOT NULL DEFAULT gen_random_uuid(),
    active JSONB NOT NULL,
    draft JSONB,
    draft_revision UUID,
    verified JSONB,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `INSERT INTO voice_stream_settings (feature, active) VALUES
    ('tts', '{"rollout":{"mode":"off","userIds":[]}}'),
    ('stt', '{"provider":"siliconflow","region":"cn-beijing","rollout":{"mode":"off","userIds":[]}}')
    ON CONFLICT (feature) DO NOTHING`,

  // === 6 周睡眠节律计划 ===
  ...CBTI_MIGRATION_STATEMENTS,
  ...CBTI_NIGHT_FACT_MIGRATION_STATEMENTS,
  ...CBTI_WORK_MIGRATION_STATEMENTS,
  ...CBTI_WAKE_MIGRATION_STATEMENTS,
];

export async function runMigrations(): Promise<void> {
  for (const sql of MIGRATION_STATEMENTS) {
    try {
      await query(sql);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (sql.includes('pgcrypto') && message.includes('extension')) {
        console.warn('Skip pgcrypto extension (not required if gen_random_uuid works)');
        continue;
      }
      throw err;
    }
  }
}

async function main() {
  await runMigrations();
  console.log('Migration complete.');
  await closeDb();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
