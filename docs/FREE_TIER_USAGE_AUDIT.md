# Free-Tier Usage Audit Report

**Audit Date:** 2026-12-10  
**Scope:** Cloudflare Workers, D1, R2, Durable Objects, MetalpriceAPI, Resend, and Pending Vendor Services  
**Accuracy Rule:** Limits are cited from official free-tier plan documentation or observed account behavior; pending vendor accounts are marked `UNVERIFIED`.

---

## 1. External Service Inventory & Official Free-Tier Quotas

| Service | Current Plan | Official Free-Tier Limits | Current App Consumption Pattern | Quota Risk & Controls | Status |
| :--- | :--- | :--- | :--- | :--- | :---: |
| **Cloudflare Workers** | Free | `100,000 req/day`, `10ms CPU/req`, `128 MB` memory | 1 API Worker + 1 `*/5` cron (`288 cron ticks/day` = `0.29%`). Edge-cached catalog reads consume near-zero CPU. | Low CPU risk (`WebCrypto` + integer math `< 1.5ms`); risk under DDoS without custom-domain WAF. | `PASS` |
| **Cloudflare D1** (`DB_CORE` + `DB_OPS_AUDIT`) | Free | `5,000,000 rows read/day`, `100,000 rows written/day`, `500 MB/DB` storage | Keyset pagination (`<= 30 rows_read/page`), Edge SWR (`0 reads` on HIT), `archival-compactor` prunes expired idempotency keys & moves `>18m` logs to R2 (`LIMIT 25`). | **First write bottleneck:** `100,000 rows written/day` (~1k–3k checkouts/day or cart spam). Per-IP rate limits & custom-domain WAF required at launch. | `NEEDS ATTENTION` |
| **Cloudflare R2** (`MEDIA_BUCKET` + `ARCHIVE_VAULT`) | Free (`$0/mo`) | `10 GB/mo` storage, `1M Class A writes/mo`, `10M Class B reads/mo`, `$0` egress | Direct-to-R2 SigV4 presigned PUTs (`0ms` Worker CPU); immutable GST invoice & log archives. | Enable 8–10 yr retention lock on `ARCHIVE_VAULT`. | `NEEDS ATTENTION` |
| **Cloudflare Durable Objects** | Free (SQLite) | `100,000 req/day`, `5M rows read/day`, `100k writes/day`, `5 GB` | Invoked only on stock reservation, GST invoice numbers, and auth/OTP attempts. | Protected by DO rate limits & bounded 20m TTL alarms. | `PASS` |
| **MetalpriceAPI** | Free (`UNVERIFIED` live dashboard usage) | `100 req/month` | `RATE_SYNC_MIN_INTERVAL_MS` = `8h` (`~90 req/mo`). **Remediated H-01:** throttles against both `metal_rate_snapshots` AND `rate_feed_anomalies`. | Previously could burn 100/mo in 8.3h on repeated rejected ticks; now capped strictly at `<= 3 req/day` (`~90/mo`). | `PASS` |
| **Resend** | Free (`UNVERIFIED` live dashboard usage) | `3,000 emails/mo`, `100 emails/day` | Only sent via `notification_outbox` with `dedupe_key`, `MAX_ATTEMPTS=5`, exponential backoff, and **atomic 60s lease claim (M-01)**. | Daily cap (`100/day`) saturates cleanly at ~100 confirmed orders/day; upgrade to paid tier if daily orders > 80/day. | `NEEDS ATTENTION` |
| **Cashfree PG / India DLT / BVC eSHIP** | Not configured | Account usage **UNVERIFIED** | Merchant onboarding pending. Outbox & webhook handlers already deduplicate retries cleanly. | Test quotas & billing in merchant sandbox before launch. | `UNVERIFIED` |

---

## 2. Traffic & Quota Estimation Scenarios (Calculated Estimates — Not Production Load Measurements)

Assumptions: Average session = 5 catalog reads (`90%` Edge cache hit ratio), 1 quote, 1% guest cart add (`6` writes), `0.5%` checkout (`~25` D1 writes across `DB_CORE` + `DB_OPS_AUDIT`).

| Scenario | Daily Requests | Est. D1 Rows Read/Day | Est. D1 Rows Written/Day | MetalpriceAPI Calls/Mo | Est. Resend Emails/Day | Bottleneck Hit First |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **Normal Early Launch** (`~500` visitors/day, `20` orders) | `~3,500` (`3.5%`) | `~15,000` (`0.3%`) | `~1,200` (`1.2%`) | `~90` (`90%`) | `~20` (`20%`) | None (comfortably inside Free Tier) |
| **Festival Spike** (`~5,000` visitors/day, `120` orders) | `~35,000` (`35%`) | `~150,000` (`3%`) | `~7,500` (`7.5%`) | `~90` (`90%`) | `~120` (**> 100/day Resend Free cap**) | **Resend 100/day free cap** |
| **Abuse / Bot Scraping** (`150k` uncached requests or `20k` fake cart creates) | `> 100,000` (**Workers Free cap**) | `~4.5M` | `> 100,000` (**D1 Write cap**) | `~90` *(protected by H-01)* | `0` *(protected by H-02 OTP IP cap + M-01)* | **Workers 100k req/day & D1 100k writes/day** (requires custom-domain Cloudflare WAF) |

> **Important Note:** Free-tier survival is **not guaranteed under sustained DDoS/bot attacks without Cloudflare WAF on a custom domain (`api.yourstore.in`)**, nor beyond `100` transactional emails/day on Resend Free.
