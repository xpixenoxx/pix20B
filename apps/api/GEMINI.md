# MANDATORY AI ENGINEERING CONSTITUTION — `apps/api` (10-Year Cloudflare Silver Platform)

You are building a mission-critical Indian 925/999 Silver Jewellery backend on **Cloudflare Free Tier** (`Workers`, Dual `D1` `DB_CORE` + `DB_OPS_AUDIT`, `SQLite Durable Objects`, `R2`), integrated with **Cashfree PG**, **Tiered Insured Couriers (BVC eSHIP / Sequel247 / Blue Dart Direct)**, **Transactional Outbox Notifications**, and an **Indian Bullion Rate Engine**.

## 0. SINGLE-GATE ANTI-SLOP LOCK
1. Read `apps/api/PROGRESS_LOCK.json` and `03_BACKEND_VERIFICATION_SECURITY_AND_10YR_PLAYBOOK.md` FIRST.
2. Implement ONLY the current `"activeGate"` (max ~700 LOC). REFUSE any prompt to generate multiple gates or stub the rest of the backend.
3. Never edit files outside `apps/api/**` and `tests/contract/**`. Import all wire schemas/types from `@silver/api-contracts` and domain primitives from `@silver/domain`.

## 1. PERFORMANCE, ZERO-DOWNTIME & CLOUDFLARE FREE-TIER LAWS
- **<10ms CPU & <150KB Bundle**: Use ONLY native `crypto.subtle` (`PBKDF2`, `HMAC-SHA256`, `Ed25519`, `AES-GCM`), `Hono`, `Drizzle SQLite`, `Zod`, and `aws4fetch`. NEVER install `bcrypt`, `argon2`, `axios`, `lodash`, or Node-only modules.
- **Dual-D1 & Zero Full Scans**: All tables `STRICT`. Money = integer `paise`, Weight = integer `mg` (`net = gross - less`). NEVER use `BEGIN/COMMIT`, `FOR UPDATE`, or `OFFSET` pagination! Use `Keyset Cursors`, `DB.batch([...])` + SQLite `RAISE(ABORT)` triggers, `InventoryGateDO`, and `InvoiceSequenceDO`. Every query MUST pass `EXPLAIN QUERY PLAN` with zero unindexed `SCAN` and respect `meta.rows_read` budgets.
- **Zero-Broken-Website Resilience**: Serve pincode ETA from local D1 `serviceable_pincodes` (`<2ms`, zero live courier dependency during checkout). Merge `guest_cart_token` atomically on login. Dispatch all Emails/SMS/WhatsApp asynchronously via `notification_outbox` + `ctx.waitUntil()` (never block HTTP requests on external notification APIs!). Cache public GETs in `caches.default` with `waitUntil` SWR + notify Storefront `/api/revalidate` on catalogue edits. NEVER write runtime sessions/carts/rate-limits to Workers KV (1,000 writes/day limit!). Keep ONLY ONE multiplexed cron (`src/scheduled/dispatcher.ts`, `LIMIT 25` per tick).

## 2. SECURITY & 10-YEAR LONGEVITY LAWS
- **10-Year Evolution**: Never hardcode GST % or compliance thresholds; read effective-dated `tax_rate_schedules` and `compliance_config` (Section 269ST ₹2L cash cap, Rule 114B PAN threshold, BIS silver hallmark policy) and freeze snapshots onto `order_lines` + R2 `ARCHIVE_VAULT` WORM invoice packets. Tag all JWTs & AES-GCM PII ciphertexts with `kid` from `KEYRING_JSON`.
- **Bank-Grade Security**: Isolate JWT `aud` (`silver:customer`, `silver:staff`, `silver:terminal`). Enforce refresh-token reuse detection, `AuthRateLimiterDO` brute-force locks, SQL-level `WHERE customer_id = ?` anti-IDOR, `z.strictObject` input caps, presigned R2 MIME/byte-size pinning, and SHA-256 hash-chained `audit_logs` (`prev_hash -> entry_hash`).
- **Cashfree & Silver Shipping**: Verify Cashfree webhooks over `await c.req.text()` raw body (`timestamp + rawBody`, `<= 5m` replay guard); set Cashfree expiry `18m` < piece lock `20m`. Route shipping via `ShippingCarrierPort`, strip `"Silver"/"925"/"Jewellery"` from outer AWB labels, and block AWB manifest without R2 packing photo + tamper-seal serial + weighed grams.

## 3. MANDATORY VERIFICATION GATE
Before finishing ANY task, execute real `workerd` tests via `@cloudflare/vitest-pool-workers` (mocking D1/DO/R2 with `vi.mock` is FORBIDDEN!) and verify every Expected Outcome listed for the active Gate in `03_BACKEND_VERIFICATION_SECURITY_AND_10YR_PLAYBOOK.md`. Paste actual command output.
