# Frontend Handover Document — Silver Jewellery API

**Live API Base URL (Staging/Dev):** `https://silver-jewellery-api.silverstore.workers.dev`  
**Contract Source of Truth:** `packages/api-contracts` (`@silver/api-contracts`)  
**Interactive OpenAPI Docs (while `DOCS_ENABLED="true"`):** `/docs` & `/openapi.json`

---

## 1. Authentication Model (3 Isolated Audiences)

Tokens are strictly isolated by JWT `aud` claim (`403 ACTOR_MISMATCH` if used across surfaces):
1. **Customer (`aud: "silver:customer"`):** Send `Authorization: Bearer <accessToken>`. Issued by `/v1/auth/customer/otp/verify` or `/v1/auth/customer/password/login`. Refresh token uses `HttpOnly` cookie `silver_customer_rt` (same-site custom domain required for cookies) OR `refreshToken` in request body of `POST /v1/auth/customer/refresh`.
2. **Staff / Admin (`aud: "silver:staff"`):** Send `Authorization: Bearer <accessToken>` (`X-Staff-Authorization` allowed on CORS preflight). High-risk actions (`POST /v1/admin/terminals/:id/retire`, below-floor IBJA rate locks, refunds `> Rs 10,000`) require `OWNER` or fresh `<5m` `POST /v1/auth/staff/step-up`.
3. **POS Terminal (`aud: "silver:terminal"` + Staff dual auth):** Pair once via `POST /v1/pos/terminals/pair`, then send BOTH `Authorization: Bearer <terminalToken>` (or terminal bearer + `X-Staff-Authorization`) and `X-Terminal-Fingerprint: <hardware-serial>` matching exact pairing rules in `auth-guard.ts`.

---

## 2. Required / Supported Headers, CORS & Rate Limits

- **Allowed Request Headers:** `Content-Type`, `Authorization`, `X-Surface` (`storefront|pos|admin`), `X-Channel` (`online|pos`), `X-Store-Id`, `X-Terminal-Id`, `X-Shift-Id`, `X-Request-Id`, `Idempotency-Key`, `X-Terminal-Fingerprint`, `X-Staff-Authorization`, `X-Guest-Cart-Token`.
- **Exposed Response Headers:** `X-Request-Id`, `X-Cache` (`HIT|MISS|BYPASS`), `Retry-After` (on `429`), `X-Guest-Cart-Token` (issued on first guest cart write).
- **Idempotency (`Idempotency-Key`):** **Mandatory** (8–128 chars, UUID recommended) on `POST /v1/checkout/sessions/{sessionId}/pay`, `POST /v1/pos/bills`, and `POST /v1/admin/refunds`. Replaying the same key + body returns the cached response; changing the body returns `409 CONFLICT`.
- **Rate Limits (`429 TOO_MANY_ATTEMPTS` + `Retry-After`):**
  - Customer OTP send: **30s cooldown** per phone, **5 sends / 15m** per phone, **15 sends / 15m** per IP.
  - Customer/Staff logins & OTP verify: **5 bad attempts / 15m** per identity (15m lockout); **20 failures / 15m** per IP.
  - POS terminal pairing: **3 failures** -> lockout.

---

## 3. Data Conventions (Zero Floats!), Pagination & Error Format

- **Money:** Integer paise (`amountMinor: number`, `currency: "INR"`). Example: `₹1,250.50` = `125050`.
- **Weight:** Integer milligrams (`grossMg`, `lessMg`, `netMg`, where `netMg === grossMg - lessMg`). Example: `12.500 g` = `12500`.
- **Strict JSON Validation:** All endpoints use Zod `strictObject` — never send extra/unknown keys (`400 VALIDATION_ERROR`). Max JSON request body size is **64 KB** (`413 PAYLOAD_TOO_LARGE`).
- **Pagination:** Keyset cursor pagination only (`?cursor=...&limit=24`). Never use `OFFSET`.
- **Unified Error Format (`WireApiError`):**
  ```json
  {
    "error": {
      "code": "VALIDATION_ERROR | UNAUTHORIZED | FORBIDDEN | ACTOR_MISMATCH | SESSION_COMPROMISED | NOT_FOUND | CONFLICT | RATE_SNAPSHOT_EXPIRED | PIECE_UNAVAILABLE | SHIFT_CLOSED | PAYLOAD_TOO_LARGE | CASH_LIMIT_EXCEEDED | KYC_PAN_REQUIRED | DISPATCH_PROOF_REQUIRED | TOO_MANY_ATTEMPTS | SERVICE_UNAVAILABLE | INTERNAL_ERROR",
      "message": "Human-readable explanation",
      "requestId": "uuid",
      "issues": [{ "path": "field", "message": "..." }]
    }
  }
  ```

---

## 4. Silver Pricing, Metal Rate Sync, Checkout & Upload Rules

- **Pricing Breakdown (`POST /v1/pricing/quote`, Cart, Checkout):** Every line item returns `metalBase` (net weight × purity rate), `makingCharge`, `stoneCharge`, `allocatedDiscount`, `taxableAmount`, `cgst` + `sgst` (intra-state) or `igst` (inter-state), `lineTotal`, and `rateSnapshotId`. Quotes freeze `rateSnapshotId` (returns `409 RATE_SNAPSHOT_EXPIRED` if expired — prompt user to refresh cart/checkout).
- **Silver Rate Updates:** Cron syncs rates automatically every 8 hours (circuit breaker rejects bad/divergent ticks cleanly and keeps the last valid snapshot live).
- **Checkout & Payment Flow:**
  1. `POST /v1/checkout/sessions` creates a `DRAFT` session from active cart.
  2. `PUT /v1/checkout/sessions/{sessionId}` updates address, `deliveryOption` (`INSURED_STANDARD|INSURED_EXPRESS|INSURED_COD`), `couponCode`, `giftNote`, `billingGstin`, `kycPan` in any order (`>= ₹2,00,000` requires valid PAN or `422 KYC_PAN_REQUIRED`; COD disabled above `₹2,500` or on high-RTO PINs).
  3. `POST /v1/checkout/sessions/{sessionId}/pay` (with `Idempotency-Key`) locks stock for 20m and returns Cashfree `cfPaymentSessionId` (18m expiry) or confirms COD immediately.
  4. Poll `GET /v1/checkout/sessions/{sessionId}/status` on return from Cashfree (auto-performs S2S fallback verification if webhook hasn't arrived yet).
- **File Uploads (`POST /v1/media/upload-url`):** Staff-only (`OWNER|ADMIN|CATALOGUE_MANAGER|DISPATCH_STAFF`). Allowed MIME types: `image/webp`, `image/avif`, `image/jpeg` (`<= 10 MB`), `video/mp4` (`<= 25 MB`). Upload binary directly to returned R2 `uploadUrl` with `Content-Type`, then submit the returned `r2Key` to attach media / dispatch proof / return quarantine.

---

## 5. Complete API Endpoint Inventory (54 Endpoints)

| Module | Method & Path | Auth & Allowed Roles |
| :--- | :--- | :--- |
| **System** | `GET /health`, `GET /v1/health`, `GET /docs`, `GET /openapi.json` | Public (`/docs` & `/openapi.json` disabled when `DOCS_ENABLED != "true"`) |
| **Pricing** | `GET /v1/pricing/rates/current`, `POST /v1/pricing/quote` | Public |
| **Admin Pricing** | `POST /v1/admin/pricing/rates/ibja-lock`, `POST /v1/admin/pricing/tax-schedules` | Staff (`OWNER`, `ADMIN`; below-floor IBJA requires `OWNER` + `<5m` step-up) |
| **Catalogue** | `GET /v1/catalogue/categories`, `GET /v1/catalogue/collections`, `GET /v1/catalogue/products`, `GET /v1/catalogue/products/{slug}` | Public (Edge SWR cached) |
| **Admin Catalogue & Media** | `POST /v1/media/upload-url`<br>`POST /v1/admin/catalogue/products`, `PATCH /v1/admin/catalogue/products/{productId}`, `POST /v1/admin/catalogue/products/{productId}/media` | Staff (`OWNER`, `ADMIN`, `CATALOGUE_MANAGER`; `DISPATCH_STAFF` allowed on `/v1/media/upload-url`) |
| **Inventory** | `GET /v1/inventory/availability` | Public (privacy-safe stock band / piece availability only) |
| **Admin Inventory** | `POST /v1/admin/inventory/balances`, `POST /v1/admin/inventory/pieces`<br>`POST /v1/admin/inventory/pieces/{pieceId}/hallmark` | Staff (`OWNER`, `ADMIN`, `CATALOGUE_MANAGER`, `STORE_MANAGER`; hallmark: no store manager) |
| **Promotions & Content** | `GET /v1/promotions/active`, `GET /v1/content/blocks`, `GET /v1/content/blocks/{slug}` | Public (Edge SWR cached) |
| **Staff Auth** | `POST /v1/auth/staff/login`, `POST /v1/auth/staff/refresh`, `POST /v1/auth/staff/logout`<br>`GET /v1/auth/staff/me`, `POST /v1/auth/staff/step-up` | Public (`login/refresh/logout`) / Staff (`me`, `step-up`) |
| **Stores & Terminals** | `GET /v1/admin/stores`<br>`POST /v1/admin/stores`<br>`POST /v1/admin/stores/{storeId}/terminals`<br>`POST /v1/admin/terminals/{terminalId}/retire`<br>`POST /v1/pos/terminals/pair`<br>`GET /v1/pos/terminals/me` | Staff (`OWNER`, `ADMIN`, `STORE_MANAGER`, `AUDITOR` read; `OWNER`/`ADMIN` create store; `<5m` step-up on retire) / Public pairing code / Terminal |
| **Audit Ledger** | `GET /v1/admin/audit/logs`, `GET /v1/admin/audit/verify` | Staff (`OWNER`, `ADMIN`, `AUDITOR`) |
| **Customer Auth** | `POST /v1/auth/customer/otp/send`, `POST /v1/auth/customer/otp/verify`, `POST /v1/auth/customer/password/login`, `POST /v1/auth/customer/refresh`, `POST /v1/auth/customer/logout` | Public |
| **Customer Profile / Book / Wishlist** | `GET /v1/customers/me`, `PATCH /v1/customers/me`<br>`GET /v1/customers/me/addresses`, `POST /v1/customers/me/addresses`, `GET\|PATCH\|DELETE /v1/customers/me/addresses/{addressId}`<br>`GET /v1/customers/me/wishlist`, `POST /v1/customers/me/wishlist`, `DELETE /v1/customers/me/wishlist/{productId}` | Customer (`silver:customer`, SQL Anti-IDOR) |
| **Cart** | `GET /v1/cart`, `GET /v1/carts/{cartId}`, `POST /v1/cart/items`, `PATCH\|DELETE /v1/cart/items/{itemId}`, `PATCH /v1/cart` | Customer OR signed `X-Guest-Cart-Token` / cookie (`guest_cart_token`) |
| **Checkout & Payments** | `POST /v1/checkout/sessions`, `GET\|PUT /v1/checkout/sessions/{sessionId}`, `POST /v1/checkout/sessions/{sessionId}/pay`, `GET /v1/checkout/sessions/{sessionId}/status`<br>`POST /v1/payments/webhooks/cashfree` | Customer (`silver:customer`, SQL Anti-IDOR)<br>Cashfree raw-body HMAC webhook |
| **Orders** | `GET /v1/orders`, `GET /v1/orders/{orderId}`, `GET /v1/orders/{orderId}/invoice`, `GET /v1/orders/{orderId}/shipment` | Customer (`silver:customer`, SQL Anti-IDOR) |
| **POS Billing** | `POST /v1/pos/shifts/open`, `GET /v1/pos/shifts/current`, `POST /v1/pos/shifts/{shiftId}/cash-movements`, `POST /v1/pos/shifts/{shiftId}/close`, `GET /v1/pos/scan/{code}`, `POST /v1/pos/bills` | POS Terminal + POS Operator Staff (`OWNER`, `ADMIN`, `STORE_MANAGER`, `CASHIER`) |
| **Shipping** | `GET /v1/shipping/serviceability`<br>`POST /v1/shipping/shipments`, `PATCH /v1/shipping/shipments/{shipmentId}/dispatch-proof`, `POST /v1/shipping/shipments/{shipmentId}/manifest`<br>`POST /v1/shipping/webhooks/tracking` | Public (`serviceability`)<br>Staff (`OWNER`, `ADMIN`, `STORE_MANAGER`, `DISPATCH_STAFF`)<br>Courier HMAC webhook |
| **Returns & Refunds** | `POST /v1/returns`, `GET /v1/returns`<br>`POST /v1/admin/returns`, `POST /v1/admin/returns/{returnId}/receive-quarantine`<br>`POST /v1/admin/returns/{returnId}/qc`<br>`POST /v1/admin/refunds` | Customer (`POST/GET /v1/returns`)<br>Staff intake (`OWNER`, `ADMIN`, `STORE_MANAGER`, `CASHIER`)<br>QC approval (`OWNER`, `ADMIN`, `STORE_MANAGER` — **no CASHIER**)<br>Refund (`OWNER`, `ADMIN`, `STORE_MANAGER` + Maker-Checker `> ₹10k`) |
