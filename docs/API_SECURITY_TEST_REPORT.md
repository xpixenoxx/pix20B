# API Security Test Report

**Audit Date:** 2026-12-10  
**Targets Verified:**
1. **Live Deployed Worker (non-destructive probes only):** `https://silver-jewellery-api.silverstore.workers.dev`
2. **Real Cloudflare `workerd` Test Harness (`pnpm --filter api test:verify`):** 13 test suites (`63` tests), unmocked D1/R2/Durable Objects/WebCrypto
3. **Wire Contract Suite (`pnpm test:contract`):** 10 suites (`17` tests)

---

## 1. Security Attack Simulation & Verification Matrix

| # | Category | Target Endpoint / Component | Safe Test & Evidence | Post-Remediation Status | Risk & Remediation Notes |
| :---: | :--- | :--- | :--- | :---: | :--- |
| **1** | **SQL Injection** | `GET /v1/catalogue/products/test' OR '1'='1`, `drizzle-orm` queries | Live probe returned `404`; ESLint `no-restricted-syntax` blocks raw SQL template strings in `.prepare()`; `drizzle-orm` upgraded to `>= 0.45.2` (`GHSA-gpj5-g38j-94v9`). | `PASS` | Low risk on parameterized queries; remain on patched `drizzle-orm`. |
| **2** | **Authentication Bypass / OTP Takeover** | `POST /v1/auth/customer/otp/send`, `/v1/admin/stores`, `/v1/customers/me`, `/v1/pos/bills` | Unauth live probes all returned `401`. Before remediation, `ENVIRONMENT="development"` exposed `devOtpCode` (**C-01**). Remediated so `devOtpCode` & dummy R2 fallback run only when `ENVIRONMENT="test"` (verified in `security-remediation.test.ts`). | `PASS` *(re-deploy Worker & set `ENVIRONMENT="production"` before launch)* | Live Worker still serves prior build until next `wrangler deploy`. |
| **3** | **Authorization / BFLA / PrivEsc** | `POST /v1/admin/returns/{id}/qc`, `/v1/admin/*`, `/v1/pos/*` | Before remediation, `CASHIER` could hit `qc` (`APPROVE_RESTOCK`). Remediated in `returns/routes.ts` & verified (`403 FORBIDDEN`) in `security-remediation.test.ts`; 3-audience JWT isolation (`403 ACTOR_MISMATCH`) verified in `gate-05`/`08`/`10`. | `PASS` | Strict role allowlists enforced at middleware & live DB role check. |
| **4** | **IDOR / BOLA** | `/v1/cart`, `/v1/customers/me/addresses/*`, `/v1/orders/*`, `/v1/orders/*/shipment`, `/v1/returns` | Verified across `gate-08`, `gate-09`, `gate-11`, `gate-12`: foreign resource IDs return `404 NOT_FOUND` via SQL `AND customer_id = ?` scoping. | `PASS` | Never leaks existence of other customers' IDs. |
| **5** | **Brute Force & Credential Stuffing** | `/v1/auth/staff/login`, `/v1/auth/customer/password/login`, `/v1/pos/terminals/pair` | Identity lockouts verified in `gate-05`/`08`; per-IP credential stuffing lockout (20 failures / 15m → `429`) added in **M-02** and verified in `security-remediation.test.ts`. | `PASS` | Requires custom domain Cloudflare WAF for edge-level IP throttling. |
| **6** | **Rate Limiting & OTP Abuse** | `/v1/auth/customer/otp/send` | Added 30s per-phone cooldown + per-IP OTP cap (15 / 15m → `429`) in **H-02** (`security-remediation.test.ts`). Unauthenticated public cart/quote endpoints rely on edge WAF once custom domain is attached. | `NEEDS ATTENTION` | Attach custom domain & enable Cloudflare Free WAF rate limit rules for `/v1/cart/*` & `/v1/pricing/quote`. |
| **7** | **XSS & Email HTML Injection** | API responses + `ResendEmailAdapter` | API returns JSON with `CSP: default-src 'none'`; **H-03** fixed unescaped HTML interpolation in `ResendEmailAdapter` (`escapeHtml()`, verified `<script>` escaped in `security-remediation.test.ts`). | `PASS` | Safe for email clients. |
| **8** | **CSRF** | Customer & Staff refresh cookies, mutating endpoints | Refresh cookies set `HttpOnly; Secure; SameSite=Lax`; CORS strictly rejects unlisted `Origin` (`403 ORIGIN_NOT_ALLOWED` live). | `PASS` | Use same-site custom domain (`api.yourstore.in`) so `SameSite=Lax` cookies work in browsers. |
| **9** | **SSRF** | Outbound `STOREFRONT_REVALIDATE_URL` webhook | No user-controlled fetch targets; added `https:` + private/link-local IP block in `edge-cache.ts` (**M-04**, verified `http://169.254.169.254/...` blocked in `security-remediation.test.ts`). | `PASS` | Defense-in-depth verified. |
| **10** | **File Uploads & Path Traversal** | `POST /v1/media/upload-url`, `/v1/catalogue/products/*` | Live `..%2F..%2Fetc%2Fpasswd` returned `404`; R2 presigner forces server UUID keys + strict MIME (`webp|avif|jpeg|mp4`) + 10MB/25MB caps (`gate-06`). | `PASS` | Zero client-supplied file paths accepted. |
| **11** | **HTTP Headers & CORS** | Global middleware `security-headers.ts` | Verified live: `HSTS`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, strict `CSP`, evil `Origin` → `403`. **H-05** added POS & Guest-Cart headers (`OPTIONS` 204 verified in `security-remediation.test.ts`). | `PASS` | Update `CORS_ALLOWED_ORIGINS` before frontend integration. |
| **12** | **Sensitive Info Disclosure** | `/health`, `/docs`, `/openapi.json`, HTTP `500` handler | `500` masks SQL/stack traces & redacts PAN/Bearer tokens (`gate-01`). **H-05** changed missing Cashfree webhook secret from `500` to `503`. Set `DOCS_ENABLED="false"` before launch (**C-01**). | `PASS` *(toggle `DOCS_ENABLED="false"` pre-launch)* | Keep `/docs` off in production. |
| **13** | **Session / Replay Attacks** | Refresh tokens, Cashfree & Courier webhooks | Refresh reuse revokes token family (`401 SESSION_COMPROMISED`); webhooks enforce raw-body HMAC + 5m timestamp replay guard (`gate-05`/`08`/`09`/`11`). | `PASS` | Verified unmocked with WebCrypto. |
| **14** | **DDoS / Concurrency Load** | Global Worker + D1 | Not load-tested against production per safe-testing rules. Estimated first bottleneck: D1 `100k rows written/day` & Workers `100k req/day` Free cap under heavy write bots. | `NOT TESTED` | Attach custom domain + Cloudflare WAF before marketing launch. |
| **15** | **Database Access Controls** | `DB_CORE`, `DB_OPS_AUDIT` | SQLite `STRICT`, `CHECK` constraints, `RAISE(ABORT)` triggers (`gate-02`); D1 accessible only via Worker bindings (no public endpoint). | `PASS` | Verified in real `workerd`. |
| **16** | **Third-Party Integrations** | Cashfree PG, India DLT, BVC eSHIP | Simulators used in automated tests; merchant KYC pending. | `UNVERIFIED` | Run end-to-end sandbox check once merchant keys arrive. |

---

## 2. Final Verification Suite Summary (Post-Remediation)

- `pnpm typecheck`: **PASS** (4/4 workspace projects)
- `pnpm lint`: **PASS** (0 errors, 0 warnings)
- `pnpm test:contract`: **PASS** (`10 / 10` files, `17 / 17` tests)
- `pnpm --filter api test:verify`: **PASS** (`13 / 13` files, `63 / 63` tests inside real Cloudflare `workerd`)
- `pnpm --filter api build:size-check`: **PASS** (`Raw = 570.48 KB | Gzipped = 149.76 KB`, strictly `< 150.00 KB` Free Tier budget)
