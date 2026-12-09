-- ============================================================================
-- DB_OPS_AUDIT: 0001_ops_audit_strict_schema.sql
-- High-Volume Append-Only Operational & Tamper-Evident Audit Database (STRICT)
-- Rotated to R2 ARCHIVE_VAULT after fiscal-year close to keep D1 < 25% of 500 MB
-- ============================================================================

PRAGMA foreign_keys = ON;

-- 1. Tamper-Evident SHA-256 Hash-Chained Audit Ledger (prev_hash -> entry_hash)
CREATE TABLE audit_logs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  fiscal_year TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('STAFF', 'SYSTEM', 'TERMINAL')),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  request_id TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL UNIQUE,
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_audit_logs_entity
  ON audit_logs (entity_type, entity_id, seq DESC);

CREATE INDEX idx_audit_logs_fy_seq
  ON audit_logs (fiscal_year, seq ASC);

-- Append-only & cryptographic chain link enforcement at the SQLite engine level
CREATE TRIGGER trg_audit_append_only_update
BEFORE UPDATE ON audit_logs
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'AUDIT_LOG_IMMUTABLE');
END;

CREATE TRIGGER trg_audit_append_only_delete
BEFORE DELETE ON audit_logs
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'AUDIT_LOG_IMMUTABLE');
END;

CREATE TRIGGER trg_audit_chain_link_insert
BEFORE INSERT ON audit_logs
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN (SELECT COUNT(*) FROM audit_logs) = 0 AND NEW.prev_hash != 'GENESIS'
      THEN RAISE(ABORT, 'AUDIT_CHAIN_GENESIS_REQUIRED')
    WHEN (SELECT COUNT(*) FROM audit_logs) > 0
      AND NEW.prev_hash != (SELECT entry_hash FROM audit_logs ORDER BY seq DESC LIMIT 1)
      THEN RAISE(ABORT, 'AUDIT_CHAIN_LINK_MISMATCH')
  END;
END;

-- 2. Idempotency-Key Guard (7-day TTL compacted in LIMIT 25 cron ticks)
CREATE TABLE idempotency_keys (
  actor_scope TEXT NOT NULL,
  key TEXT NOT NULL,
  route TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER,
  response_body_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED')),
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (actor_scope, key)
) STRICT;

CREATE INDEX idx_idempotency_expires
  ON idempotency_keys (expires_at_ms ASC);

-- 3. Cashfree & Carrier Webhook Deduplication Ledger
CREATE TABLE payment_webhook_events (
  cf_event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  cf_order_id TEXT NOT NULL,
  signature_verified INTEGER NOT NULL CHECK (signature_verified IN (0, 1)),
  payload_sha256 TEXT NOT NULL,
  processed_status TEXT NOT NULL CHECK (
    processed_status IN ('PROCESSED', 'DUPLICATE_IGNORED', 'FAILED')
  ),
  received_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_webhook_events_order
  ON payment_webhook_events (cf_order_id, received_at_ms DESC);

-- 4. Transactional Notification Outbox (Email + India DLT SMS + WhatsApp)
CREATE TABLE notification_outbox (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('EMAIL', 'SMS_DLT', 'WHATSAPP')),
  template_code TEXT NOT NULL,
  recipient_enc TEXT NOT NULL,
  payload_json_enc TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (
    status IN ('PENDING', 'SENT', 'RETRY_SCHEDULED', 'DEAD_LETTER')
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at_ms INTEGER NOT NULL,
  last_error TEXT,
  sent_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_outbox_dispatch
  ON notification_outbox (status, next_attempt_at_ms ASC);

-- 5. Bullion Rate Feed 3-Switch Circuit-Breaker Anomaly Log
CREATE TABLE rate_feed_anomalies (
  id TEXT PRIMARY KEY,
  feed_source TEXT NOT NULL,
  anomaly_kind TEXT NOT NULL CHECK (
    anomaly_kind IN (
      'BELOW_COST_FLOOR',
      'MAX_STEP_EXCEEDED',
      'FEED_DIVERGENCE',
      'UPSTREAM_TIMEOUT',
      'SCHEMA_INVALID'
    )
  ),
  observed_999_paise_per_gram INTEGER,
  reference_999_paise_per_gram INTEGER,
  deviation_bps INTEGER,
  details_json TEXT NOT NULL,
  quarantined_for_admin INTEGER NOT NULL DEFAULT 1 CHECK (quarantined_for_admin IN (0, 1)),
  resolved_by_staff_id TEXT,
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_rate_anomalies_created
  ON rate_feed_anomalies (quarantined_for_admin, created_at_ms DESC);

-- 6. Security & Intrusion Events
CREATE TABLE security_events (
  id TEXT PRIMARY KEY,
  event_kind TEXT NOT NULL CHECK (
    event_kind IN (
      'ACTOR_MISMATCH',
      'REFRESH_TOKEN_REUSE',
      'BRUTE_FORCE_LOCKOUT',
      'WEBHOOK_HMAC_INVALID',
      'WEBHOOK_REPLAY_REJECTED',
      'STEP_UP_REQUIRED',
      'INTEGRITY_AUDIT_ALERT'
    )
  ),
  severity TEXT NOT NULL CHECK (severity IN ('WARN', 'HIGH', 'CRITICAL')),
  actor_id TEXT,
  ip_hash TEXT,
  route TEXT,
  request_id TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_security_events_created
  ON security_events (severity, created_at_ms DESC);

-- 7. Emergency 1-Second Kill-Switch Flags
CREATE TABLE system_flags (
  flag_key TEXT PRIMARY KEY CHECK (
    flag_key IN ('CHECKOUT_ENABLED', 'COD_GLOBAL_ENABLED', 'MAINTENANCE_MODE', 'MAINTENANCE_BANNER')
  ),
  flag_value_json TEXT NOT NULL,
  updated_by_staff_id TEXT,
  updated_at_ms INTEGER NOT NULL
) STRICT;
