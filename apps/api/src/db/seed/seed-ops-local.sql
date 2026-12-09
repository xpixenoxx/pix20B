-- ============================================================================
-- Deterministic Seed Dataset for DB_OPS_AUDIT (Local & Vitest)
-- ============================================================================

INSERT INTO system_flags (flag_key, flag_value_json, updated_by_staff_id, updated_at_ms) VALUES
  ('CHECKOUT_ENABLED', 'true', 'system_seed', 1767225600000),
  ('COD_GLOBAL_ENABLED', 'true', 'system_seed', 1767225600000),
  ('MAINTENANCE_MODE', 'false', 'system_seed', 1767225600000),
  ('MAINTENANCE_BANNER', 'null', 'system_seed', 1767225600000);

INSERT INTO audit_logs (
  id, fiscal_year, actor_type, actor_id, action, entity_type, entity_id,
  before_json, after_json, request_id, prev_hash, entry_hash, created_at_ms
) VALUES (
  'aud_genesis_0001',
  '2026-27',
  'SYSTEM',
  'system_bootstrap',
  'AUDIT_LEDGER_INITIALIZED',
  'audit_logs',
  'fy-2026-27',
  NULL,
  '{"status":"initialized"}',
  'req_seed_genesis',
  'GENESIS',
  '2bc972ef5934e66f1ddeaf721010c2825ac39bf911ec95a28ae47250c629808a',
  1767225600000
);
