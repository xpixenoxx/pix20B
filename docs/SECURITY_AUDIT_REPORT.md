# Security Audit Report — Silver Jewellery E-Commerce Backend

**Audit Date:** 2026-12-10  
**Scope:** Full backend codebase (`apps/api`, `packages/api-contracts`, `packages/domain`, `tests/contract`) & live Cloudflare Workers deployment (`https://silver-jewellery-api.silverstore.workers.dev`)  
**Methodology:** Phases 1–9 of `BTests.txt` (Read-only discovery, static code inspection, dependency scan, free-tier analysis, non-destructive live HTTP probes, and safe remediation)

---

## 1. Architecture & Infrastructure Inventory

| Layer | Technology / Resource | Status |
| :--- | :--- | :--- |
| **Compute** | Cloudflare Workers (`silver-jewellery-api`), Hono `^4.7.8` + `@hono/zod-openapi` + Zod `^3.24.2` | `PASS` |
| **Core Database** | Cloudflare D1 (`DB_CORE`, ID: `ae879074-3edf-44ba-a9a1-8293dc0f775d`) — 100% SQLite `STRICT` | `PASS` |
| **Ops / Audit DB** | Cloudflare D1 (`DB_OPS_AUDIT`, ID: `ea7d9374-c7f0-4b65-a880-41880787af39`) — hash-chained `audit_logs` | `PASS` |
| **Media & Archive** | Cloudflare R2 (`MEDIA_BUCKET`: `silver-jewellery-media`, `ARCHIVE_VAULT`: `silver-jewellery-archive-vault`) | `NEEDS ATTENTION` (enable WORM retention lock in Dashboard) |
| **Stateful Locks** | 3 SQLite Durable Objects (`InventoryGateDO`, `InvoiceSequenceDO`, `AuthRateLimiterDO`) | `PASS` |
| **Scheduled Jobs** | Single `*/5 * * * *` cron dispatcher (`rate-sync`, `outbox`, `checkout-reconcile`, `archival-compactor`, nightly `integrity-auditor`) | `PASS` |
| **Third-Party Active** | MetalpriceAPI, Resend Email, R2 SigV4 Presign (`aws4fetch`) | `PASS` |
| **Third-Party Pending** | Cashfree PG, India DLT SMS/WhatsApp, BVC eSHIP / Sequel247 / Blue Dart | `UNVERIFIED` (pending merchant KYC) |

---

## 2. Domain Security Assessment Matrix

| Domain | Controls Verified | Status | Notes |
| :--- | :--- | :---: | :--- |
| **A. Authentication & Authorization** | 3-audience JWT (`silver:customer`, `silver:staff`, `silver:terminal`), refresh-token family reuse detection (`401 SESSION_COMPROMISED`), Maker-Checker `<5m` step-up, per-identity + per-IP lockouts, 30s OTP cooldown, RBAC separation on QC restock | `PASS` *(live production toggle pending)* | Toggle `ENVIRONMENT="production"` & `DOCS_ENABLED="false"` in `wrangler.jsonc` before go-live |
| **B. API Security** | Zod `strictObject` validation, 64 KB chunk-aware body limit (`413`), CSP/HSTS/XFO/nosniff/Referrer-Policy headers, CORS allowlist + POS/Guest headers, escaped HTML emails, parameterized queries, SSRF URL guard on `STOREFRONT_REVALIDATE_URL` | `PASS` | `OPTIONS`, oversized body, SQLi slug, path traversal, mass assignment verified live |
| **C. Database Security** | Dual-D1 isolation, SQLite `STRICT` + `CHECK` + `RAISE(ABORT)` triggers (`trg_piece_state_guard`, `trg_inventory_balance_guard`, `trg_orders_immutable_financials`, `trg_audit_append_only`), `kid`-tagged AES-256-GCM PII encryption & HMAC blind indexes | `PASS` | D1 has no public network exposure (Worker binding only); `drizzle-orm` upgraded to `>= 0.45.2` |
| **D. Secrets & Environment** | Zero hardcoded credentials in source or Git history (`git log` inspected); secrets stored in gitignored `.dev.vars` locally & Cloudflare encrypted secrets remotely | `PASS` *(3 vendor groups pending)* | Rotate keys annually using `KEYRING_JSON` `activeKid` |
| **E. Rate Limiting & Abuse** | `AuthRateLimiterDO` sliding-window lockouts for staff login, customer login, terminal pairing, 30s OTP cooldown, per-IP OTP flood cap (`15/15m`), per-IP credential-stuffing lockout (`20/15m`) | `NEEDS ATTENTION` | Custom-domain Cloudflare WAF / Edge Rate Limiting cannot be enabled on `*.workers.dev`; attach a Cloudflare Zone (domain) before launch |
| **F. Dependencies** | `pnpm audit --audit-level=low` | `NEEDS ATTENTION` | `drizzle-orm` patched; `zod < 4.6.6` awaiting upstream `@hono/zod-openapi` Zod v4 support (mitigated by 64 KB payload cap); `esbuild` dev-only |

---

## 3. Residual Limitations & Security Principles

- **No absolute security claim:** Security depends on proper secret management, Cloudflare custom-domain WAF activation, and post-KYC webhook testing in Cashfree/BVC sandboxes.
- **Public browsing edge scaling vs write caps:** Public catalog reads are cached on Cloudflare Edge; unauthenticated cart/quote spam must be protected by Cloudflare Edge WAF rules once a custom domain is attached.
