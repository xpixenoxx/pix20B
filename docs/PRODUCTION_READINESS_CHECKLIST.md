# Production Readiness Checklist

**Target Service:** `silver-jewellery-api` (`https://silver-jewellery-api.silverstore.workers.dev`)  
**Audit Date:** 2026-12-10  
**Status Legend:** `PASS` | `FAIL` | `NEEDS ATTENTION` | `UNVERIFIED`

---

## 1. Automated Engineering & Security Gates

| Check | Status | Notes |
| :--- | :---: | :--- |
| TypeScript strict checks (`pnpm typecheck`) | `PASS` | Zero `any`, zero `@ts-ignore`, integer money/weights |
| ESLint & parameterized SQL guard (`pnpm lint`) | `PASS` | Zero errors or warnings |
| Contract schema tests (`pnpm test:contract`) | `PASS` | 10 contract suites (`17` tests) |
| Real-`workerd` integration & security tests (`test:verify`) | `PASS` | **13 / 13** test files (**63 / 63** tests) in real `workerd` |
| Cloudflare Worker bundle size (`< 150.00 KB` gzipped) | `PASS` | `Raw = 570.48 KB \| Gzipped = 149.76 KB` (strictly `< 150.00 KB`) |
| `drizzle-orm` SQL identifier patch (`>= 0.45.2`) | `PASS` | Upgraded & verified via `pnpm audit` |
| `zod < 4.6.6` advisory | `NEEDS ATTENTION` | Track upstream `@hono/zod-openapi` Zod v4 support; mitigated by 64 KB body cap + array limits |

---

## 2. Live Infrastructure & Security Configuration

| Item | Owner | Status | Required Action Before Go-Live |
| :--- | :--- | :---: | :--- |
| Dual D1 databases (`DB_CORE`, `DB_OPS_AUDIT`) created & migrated | Done | `PASS` | Migrations `0001` applied remotely |
| Dual R2 buckets (`MEDIA_BUCKET`, `ARCHIVE_VAULT`) & R2 API token | Done | `PASS` | Secrets uploaded to Cloudflare |
| `ARCHIVE_VAULT` 8–10 yr WORM retention lock | Human / Manager | `NEEDS ATTENTION` | Enable Object Lock / retention rule in Cloudflare Dashboard → R2 → `silver-jewellery-archive-vault` → Settings |
| Production `ENVIRONMENT="production"` & `DOCS_ENABLED="false"` | Human / Deploy | `FAIL` (currently `"development"` in `wrangler.jsonc`) | Flip both vars in `apps/api/wrangler.jsonc` & re-deploy before public launch |
| Custom domain (`api.yourstore.in`) + Cloudflare WAF / Rate Limiting | Human / Ops | `NEEDS ATTENTION` | Attach custom domain on same registrable domain as Storefront so `SameSite=Lax` cookies & Cloudflare Free WAF rules work |
| Update `CORS_ALLOWED_ORIGINS` & `STOREFRONT_REVALIDATE_URL` | Human + Frontend | `NEEDS ATTENTION` | Replace `http://localhost:3000,...` with real `https://` Storefront/Admin/POS domains |
| Seed real remote `DB_CORE` compliance, stores, GST schedule & Owner user | Human / Ops | `NEEDS ATTENTION` | Insert real GSTIN, `tax_rate_schedules`, `serviceable_pincodes` (`bvc_supported=1`), and initial `ADMIN_IBJA_LOCK` silver rate (never run `seed-local.sql` in prod) |
| Cashfree PG KYC & Sandbox End-to-End Test | Manager / Merchant | `UNVERIFIED` | Add `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`, `CASHFREE_WEBHOOK_SECRET`, `CASHFREE_ENV=sandbox`; test payment + refund webhook before switching to `production` |
| India DLT SMS/WhatsApp Registration | Manager / Merchant | `UNVERIFIED` | Add `INDIA_NOTIFY_API_URL`, `INDIA_NOTIFY_API_KEY`, `INDIA_DLT_ENTITY_ID` |
| BVC eSHIP Merchant Credentials | Manager / Merchant | `UNVERIFIED` | Add `BVC_API_URL`, `BVC_API_KEY` + configure courier webhook |
| Alerting for `security_events` / dead-letter outbox | Engineering / Ops | `NEEDS ATTENTION` | Watch structured JSON logs / `security_events` table (`INTEGRITY_AUDIT_ALERT`, `BRUTE_FORCE_LOCKOUT`) |

---

## 3. Handover Decision

- **Safe for Frontend Staging / Integration Now?** **YES** — **after** switching `devOtpCode` off outside `ENVIRONMENT=test` (done in C-01 fix) and adding your Frontend staging URL to `CORS_ALLOWED_ORIGINS`.
- **Safe for Public Real-Money Launch?** **NO** until `ENVIRONMENT="production"`, `DOCS_ENABLED="false"`, `ARCHIVE_VAULT` retention lock, real remote DB seed, Cashfree sandbox/prod keys, India DLT OTP SMS, and BVC eSHIP credentials are configured and verified.
