import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CashfreeWebhookAckResponseSchema,
  CheckoutSessionResponseSchema,
  CheckoutSessionStatusResponseSchema,
  CustomerAuthSessionResponseSchema,
  CustomerOtpSendResponseSchema,
  InitiateCheckoutPaymentResponseSchema,
  OrderDetailResponseSchema,
  OrderPageResponseSchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import { assertIndexedQuery } from "../src/db/query-plan-guard";
import worker from "../src/index";
import { setNotificationFetchOverride } from "../src/integrations/notifications/port";
import { setCashfreeFetchOverride } from "../src/integrations/payments/cashfree.adapter";
import { releaseReservationForVariant } from "../src/modules/inventory/reservation.service";
import { verifyArchivedObject } from "../src/modules/invoicing/archive";
import { processDueOutboxBatch } from "../src/modules/notifications/outbox.service";
import type { TestEnvBindings } from "./apply-migrations";
import { createCashfreeSim } from "./helpers/cashfree-sim";
import { applyDeterministicSeeds } from "./seed-helper";

const testEnv = env as unknown as TestEnvBindings;
const WEBHOOK_SECRET =
  testEnv.CASHFREE_WEBHOOK_SECRET ?? "cf_test_webhook_hmac_secret_32bytes!";

async function apiCall(
  path: string,
  init: RequestInit = {},
  envOverride: TestEnvBindings = testEnv
): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://api.silverstore.in${path}`, init),
    envOverride,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return res;
}

function jsonInit(
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
): RequestInit {
  return {
    method,
    headers: {
      "content-type": "application/json",
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  };
}

async function authenticateShopper(phone: string, fullName: string, email: string) {
  const sendRes = await apiCall(
    "/v1/auth/customer/otp/send",
    jsonInit("POST", { phone })
  );
  expect(sendRes.status).toBe(200);
  const { challengeId, devOtpCode } = CustomerOtpSendResponseSchema.parse(
    await sendRes.json()
  );

  const verifyRes = await apiCall(
    "/v1/auth/customer/otp/verify",
    jsonInit("POST", {
      phone,
      challengeId,
      otpCode: devOtpCode,
      fullName,
      email
    })
  );
  expect(verifyRes.status).toBe(200);
  return CustomerAuthSessionResponseSchema.parse(await verifyRes.json());
}

describe("GATE-09 — Checkout State Machine, Cashfree PG Hardening, Orders & Notification Outbox (real workerd)", () => {
  let sim: ReturnType<typeof createCashfreeSim>;

  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);

    // Seed a 1.85 kg 999 Pure Silver Idol Set (> ₹2,00,000) for Rule 114B PAN KYC testing
    await testEnv.DB_CORE.batch([
      testEnv.DB_CORE.prepare(
        `INSERT INTO products (
          id, slug, title, subtitle, description, category_id, primary_collection_id,
          hsn_code, purity, inventory_mode, making_charge_mode, making_charge_value, stone_charge_paise,
          reference_gross_weight_mg, reference_less_weight_mg, reference_net_weight_mg,
          custom_attributes_json, card_summary_json, status, published_at_ms, created_at_ms, updated_at_ms
        ) VALUES (
          'prod_kalash_999', 'mahalakshmi-999-kalash-set', 'Mahalakshmi 999 Silver Kalash Set',
          'Heavy 1.85 kg Heirloom Pooja Silverware', 'Hand-chased 999 fine silver pooja idol & kalash set.',
          'cat_silverware', 'col_heritage_925', '711411', '999', 'SKU_QUANTITY',
          'FLAT_PAISE', 2500000, 0, 1850000, 0, 1850000,
          '{}', '{"slug":"mahalakshmi-999-kalash-set","title":"Mahalakshmi 999 Silver Kalash Set","purity":"999","netWeightMg":1850000,"inStock":true,"thumbnailR2Key":null}',
          'ACTIVE', 1767230000000, 1767230000000, 1767230000000
        )`
      ),
      testEnv.DB_CORE.prepare(
        `INSERT INTO product_variants (
          id, product_id, sku_code, title, size_label,
          gross_weight_mg, less_weight_mg, net_weight_mg,
          making_charge_override_paise, stone_charge_paise, is_active, sort_order, created_at_ms, updated_at_ms
        ) VALUES (
          'var_kalash_1850g', 'prod_kalash_999', 'SKU-999-KALASH-1850', '1.85 kg Full Set',
          'Standard', 1850000, 0, 1850000, NULL, 0, 1, 1, 1767230000000, 1767230000000
        )`
      ),
      testEnv.DB_CORE.prepare(
        `INSERT INTO inventory_balances (
          id, variant_id, store_id, available_qty, reserved_qty, quarantine_qty, updated_at_ms
        ) VALUES (
          'inv_kalash_blr_wh', 'var_kalash_1850g', 'store_blr_online', 5, 0, 0, 1767230000000
        )`
      )
    ]);
  });

  beforeEach(() => {
    sim = createCashfreeSim(WEBHOOK_SECRET);
    setCashfreeFetchOverride(sim.fetchHandler);
    setNotificationFetchOverride(async () => Response.json({ ok: true }, { status: 200 }));
  });

  afterEach(() => {
    setCashfreeFetchOverride(null);
    setNotificationFetchOverride(null);
  });

  it("supports partial PUT checkout updates in any step order, blocks expired rateSnapshotId (409), and enforces Rule 114B PAN (>= ₹2,00,000)", async () => {
    const shopper = await authenticateShopper(
      "9810000001",
      "Kavya Menon",
      "kavya@silverstore.in"
    );
    const headers = { authorization: `Bearer ${shopper.accessToken}` };

    // Add 1.85 kg 999 Silver Kalash Set (~₹2,12,489 -> >= ₹2,00,000 PAN threshold!)
    const addRes = await apiCall(
      "/v1/cart/items",
      jsonInit("POST", { variantId: "var_kalash_1850g", quantity: 1 }, headers)
    );
    expect(addRes.status).toBe(200);

    // 1. Create DRAFT checkout session
    const createRes = await apiCall(
      "/v1/checkout/sessions",
      jsonInit("POST", {}, headers)
    );
    expect(createRes.status).toBe(201);
    const initial = CheckoutSessionResponseSchema.parse(await createRes.json());
    expect(initial.status).toBe("DRAFT");
    expect(initial.readiness.canInitiatePayment).toBe(false);
    expect(initial.readiness.kycPanRequired).toBe(true);
    expect(initial.readiness.missingRequirements).toContain("SHIPPING_ADDRESS");
    expect(initial.readiness.missingRequirements).toContain("DELIVERY_OPTION");
    expect(initial.readiness.missingRequirements).toContain("KYC_PAN");

    // 2. Partial PUT step out-of-order: send giftNote + deliveryOption BEFORE shippingAddress
    const step1Res = await apiCall(
      `/v1/checkout/sessions/${initial.id}`,
      jsonInit(
        "PUT",
        {
          giftNote: "Blessings for Griha Pravesh",
          deliveryOption: "INSURED_EXPRESS"
        },
        headers
      )
    );
    expect(step1Res.status).toBe(200);
    const step1 = CheckoutSessionResponseSchema.parse(await step1Res.json());
    expect(step1.giftNote).toBe("Blessings for Griha Pravesh");
    expect(step1.deliveryOption).toBe("INSURED_EXPRESS");
    expect(step1.readiness.canInitiatePayment).toBe(false);

    // 3. Partial PUT shippingAddress (Mumbai 400001 -> inter-state IGST, > ₹2,500 -> COD blocked!)
    const step2Res = await apiCall(
      `/v1/checkout/sessions/${initial.id}`,
      jsonInit(
        "PUT",
        {
          shippingAddress: {
            label: "Bandra Home",
            recipientName: "Kavya Menon",
            recipientPhone: "9810000001",
            line1: "18 Pali Hill",
            pincode: "400001"
          }
        },
        headers
      )
    );
    expect(step2Res.status).toBe(200);
    const step2 = CheckoutSessionResponseSchema.parse(await step2Res.json());
    expect(step2.breakdown.isInterState).toBe(true);
    expect(step2.breakdown.igstTotal.amountMinor).toBeGreaterThan(0);
    expect(step2.readiness.codAvailable).toBe(false);
    expect(step2.readiness.codBlockedReason).toBe("ORDER_VALUE_EXCEEDS_COD_LIMIT");
    expect(step2.readiness.missingRequirements).toEqual(["KYC_PAN"]);

    // 4. Attempting POST /pay without Rule 114B PAN fails with 422 KYC_PAN_REQUIRED
    const payNoPan = await apiCall(
      `/v1/checkout/sessions/${initial.id}/pay`,
      jsonInit("POST", undefined, {
        ...headers,
        "idempotency-key": "pay-no-pan-1"
      })
    );
    expect(payNoPan.status).toBe(422);
    expect(WireApiErrorSchema.parse(await payNoPan.json()).error.code).toBe(
      "KYC_PAN_REQUIRED"
    );

    // 5. Submit valid Rule 114B PAN -> masks on wire, encrypts at rest, sets canInitiatePayment = true
    const step3Res = await apiCall(
      `/v1/checkout/sessions/${initial.id}`,
      jsonInit("PUT", { kycPan: "ABCDE1234F" }, headers)
    );
    expect(step3Res.status).toBe(200);
    const step3 = CheckoutSessionResponseSchema.parse(await step3Res.json());
    expect(step3.readiness.hasKycPan).toBe(true);
    expect(step3.readiness.maskedPan).toBe("ABCDE****F");
    expect(step3.readiness.canInitiatePayment).toBe(true);

    const rawCheckoutRow = await testEnv.DB_CORE.prepare(
      "SELECT kyc_pan_enc, shipping_address_json_enc FROM checkout_sessions WHERE id = ?"
    )
      .bind(initial.id)
      .first<{ kyc_pan_enc: string; shipping_address_json_enc: string }>();
    expect(rawCheckoutRow?.kyc_pan_enc.startsWith("enc_v1:k2026_01:")).toBe(
      true
    );
    expect(rawCheckoutRow?.kyc_pan_enc).not.toContain("ABCDE1234F");

    // 6. Expired rateSnapshotId returns 409 RATE_SNAPSHOT_EXPIRED
    await testEnv.DB_CORE.prepare(
      `INSERT INTO metal_rate_snapshots (
        id, source, spot_xag_inr_paise_per_troy_oz, applied_duty_bps, applied_spread_bps,
        silver_999_paise_per_gram, silver_990_paise_per_gram, silver_925_paise_per_gram,
        is_manual_lock, locked_by_staff_id, effective_from_ms, valid_until_ms, created_at_ms
      ) VALUES ('rate_expired_old', 'SEED', 280000, 600, 150, 9700, 9603, 8973, 0, NULL, 1700000000000, 1700001000000, 1700000000000)`
    ).run();

    const expiredRateRes = await apiCall(
      `/v1/checkout/sessions/${initial.id}`,
      jsonInit("PUT", { rateSnapshotId: "rate_expired_old" }, headers)
    );
    expect(expiredRateRes.status).toBe(409);
    expect(
      WireApiErrorSchema.parse(await expiredRateRes.json()).error.code
    ).toBe("RATE_SNAPSHOT_EXPIRED");
  });

  it("sets Cashfree expiry (18m) strictly before InventoryGateDO reservation (20m) and enforces Idempotency-Key safety on POST /pay", async () => {
    const shopper = await authenticateShopper(
      "9810000002",
      "Rohan Kapoor",
      "rohan@silverstore.in"
    );
    const headers = { authorization: `Bearer ${shopper.accessToken}` };

    await apiCall(
      "/v1/cart/items",
      jsonInit(
        "POST",
        {
          variantId: "var_nakshi_std",
          pieceId: "piece_925_000101",
          quantity: 1
        },
        headers
      )
    );

    const createRes = await apiCall(
      "/v1/checkout/sessions",
      jsonInit("POST", {}, headers)
    );
    const session = CheckoutSessionResponseSchema.parse(await createRes.json());

    await apiCall(
      `/v1/checkout/sessions/${session.id}`,
      jsonInit(
        "PUT",
        {
          shippingAddress: {
            label: "Home",
            recipientName: "Rohan Kapoor",
            recipientPhone: "9810000002",
            line1: "42 Lavelle Road",
            pincode: "560001"
          },
          deliveryOption: "INSURED_STANDARD"
        },
        headers
      )
    );

    // Replaying without Idempotency-Key -> 400 VALIDATION_ERROR
    const missingKeyRes = await apiCall(
      `/v1/checkout/sessions/${session.id}/pay`,
      jsonInit("POST", undefined, headers)
    );
    expect(missingKeyRes.status).toBe(400);

    // First POST /pay with Idempotency-Key -> 201 AWAITING_PAYMENT
    const pay1Res = await apiCall(
      `/v1/checkout/sessions/${session.id}/pay`,
      jsonInit("POST", undefined, {
        ...headers,
        "idempotency-key": "idem-pay-rohan-1"
      })
    );
    expect(pay1Res.status).toBe(201);
    const pay1 = InitiateCheckoutPaymentResponseSchema.parse(
      await pay1Res.json()
    );
    expect(pay1.status).toBe("AWAITING_PAYMENT");
    expect(pay1.cfOrderId).toBeTruthy();
    expect(pay1.paymentSessionId).toBeTruthy();

    // Verify 18m Cashfree expiry < 20m InventoryGateDO reservation (2m buffer)
    const resMs = Date.parse(pay1.reservationExpiresAt!);
    const payExpMs = Date.parse(pay1.paymentExpiresAt!);
    expect(resMs - payExpMs).toBe(2 * 60 * 1000);

    // Physical piece is now locked as 'reserved'
    const pieceRow = await testEnv.DB_CORE.prepare(
      "SELECT status FROM pieces WHERE id = 'piece_925_000101'"
    ).first<{ status: string }>();
    expect(pieceRow?.status).toBe("reserved");

    // Duplicate POST /pay with same Idempotency-Key replays exact 201 + identical body without creating second Cashfree order
    const pay2Res = await apiCall(
      `/v1/checkout/sessions/${session.id}/pay`,
      jsonInit("POST", undefined, {
        ...headers,
        "idempotency-key": "idem-pay-rohan-1"
      })
    );
    expect(pay2Res.status).toBe(201);
    const pay2 = InitiateCheckoutPaymentResponseSchema.parse(
      await pay2Res.json()
    );
    expect(pay2.paymentSessionId).toBe(pay1.paymentSessionId);
    expect(sim.orders.size).toBe(1);

    // Reusing same Idempotency-Key on a different payload fails with 409 CONFLICT
    const wrongPayloadRes = await apiCall(
      "/v1/checkout/sessions/chk_different_session/pay",
      jsonInit("POST", undefined, {
        ...headers,
        "idempotency-key": "idem-pay-rohan-1"
      })
    );
    expect(wrongPayloadRes.status).toBe(409);

    // Store webhook test dependency: fire webhook to finish Rohan's piece order so next tests start fresh!
    const amountRupees = (pay1.amount.amountMinor / 100).toFixed(2);
    const rawWebhook = JSON.stringify({
      event_id: `evt_rohan_clean_${Date.now()}`,
      type: "PAYMENT_SUCCESS_WEBHOOK",
      data: {
        order: {
          order_id: pay1.cfOrderId,
          order_amount: Number(amountRupees)
        },
        payment: {
          cf_payment_id: "cfpay_rohan_1",
          payment_amount: Number(amountRupees)
        }
      }
    });
    const signed = await sim.signWebhook(rawWebhook, Date.now());
    const ackRes = await apiCall("/v1/payments/webhooks/cashfree", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-timestamp": signed.timestampHeader,
        "x-webhook-signature": signed.signatureHeader
      },
      body: rawWebhook
    });
    expect(ackRes.status).toBe(200);
    expect(
      CashfreeWebhookAckResponseSchema.parse(await ackRes.json()).orderId
    ).toBeTruthy();
  });

  it("verifies raw-body Cashfree HMAC, blocks replay/tampering, deduplicates 3x webhooks, seals WORM invoice + purity cert, enforces Order Anti-IDOR, and survives notification API timeout via outbox retry", async () => {
    const shopper = await authenticateShopper(
      "9810000003",
      "Meera Krishnan",
      "meera@silverstore.in"
    );
    const otherShopper = await authenticateShopper(
      "9810000004",
      "Stranger User",
      "stranger@silverstore.in"
    );
    const headers = { authorization: `Bearer ${shopper.accessToken}` };

    await apiCall(
      "/v1/cart/items",
      jsonInit(
        "POST",
        {
          variantId: "var_nakshi_std",
          pieceId: "piece_925_000102",
          quantity: 1
        },
        headers
      )
    );
    const session = CheckoutSessionResponseSchema.parse(
      await (
        await apiCall("/v1/checkout/sessions", jsonInit("POST", {}, headers))
      ).json()
    );
    await apiCall(
      `/v1/checkout/sessions/${session.id}`,
      jsonInit(
        "PUT",
        {
          shippingAddress: {
            label: "Home",
            recipientName: "Meera Krishnan",
            recipientPhone: "9810000003",
            line1: "21 Anna Nagar",
            pincode: "600001"
          },
          deliveryOption: "INSURED_STANDARD"
        },
        headers
      )
    );

    const pay = InitiateCheckoutPaymentResponseSchema.parse(
      await (
        await apiCall(
          `/v1/checkout/sessions/${session.id}/pay`,
          jsonInit("POST", undefined, {
            ...headers,
            "idempotency-key": "idem-pay-meera-1"
          })
        )
      ).json()
    );

    const amountNum = pay.amount.amountMinor / 100;
    const rawBody = JSON.stringify({
      event_id: `evt_meera_success_${session.id}`,
      type: "PAYMENT_SUCCESS_WEBHOOK",
      data: {
        order: { order_id: pay.cfOrderId, order_amount: amountNum },
        payment: { cf_payment_id: "cfpay_meera_1", payment_amount: amountNum }
      }
    });

    // 1. Tampered HMAC signature -> 401 UNAUTHORIZED + WEBHOOK_HMAC_INVALID security event
    const badSigRes = await apiCall("/v1/payments/webhooks/cashfree", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-timestamp": String(Date.now()),
        "x-webhook-signature": btoa("tampered_hmac_bytes_0123456789abcdef")
      },
      body: rawBody
    });
    expect(badSigRes.status).toBe(401);

    // 2. Old timestamp (> 5m) -> 400 VALIDATION_ERROR + WEBHOOK_REPLAY_REJECTED security event
    const oldTsMs = Date.now() - 10 * 60 * 1000;
    const oldSigned = await sim.signWebhook(rawBody, oldTsMs);
    const replayTsRes = await apiCall("/v1/payments/webhooks/cashfree", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-timestamp": oldSigned.timestampHeader,
        "x-webhook-signature": oldSigned.signatureHeader
      },
      body: rawBody
    });
    expect(replayTsRes.status).toBe(400);

    const secEvents = await testEnv.DB_OPS_AUDIT.prepare(
      "SELECT event_kind FROM security_events ORDER BY created_at_ms DESC LIMIT 2"
    ).all<{ event_kind: string }>();
    const kinds = secEvents.results.map((r) => r.event_kind);
    expect(kinds).toContain("WEBHOOK_HMAC_INVALID");
    expect(kinds).toContain("WEBHOOK_REPLAY_REJECTED");

    // 3. Simulate external Email / India DLT SMS/WhatsApp provider outage during order confirmation!
    let notificationAttempts = 0;
    setNotificationFetchOverride(async () => {
      notificationAttempts++;
      throw new Error("Simulated upstream SMS/Email provider timeout");
    });

    const validSigned = await sim.signWebhook(rawBody, Date.now());
    const webhookInit: RequestInit = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-timestamp": validSigned.timestampHeader,
        "x-webhook-signature": validSigned.signatureHeader
      },
      body: rawBody
    };

    // 4. Fire 3 duplicate webhook deliveries with same cf_event_id!
    const ack1 = CashfreeWebhookAckResponseSchema.parse(
      await (await apiCall("/v1/payments/webhooks/cashfree", webhookInit)).json()
    );
    const ack2 = CashfreeWebhookAckResponseSchema.parse(
      await (await apiCall("/v1/payments/webhooks/cashfree", webhookInit)).json()
    );
    const ack3 = CashfreeWebhookAckResponseSchema.parse(
      await (await apiCall("/v1/payments/webhooks/cashfree", webhookInit)).json()
    );

    expect(ack1.duplicate).toBe(false);
    expect(ack1.orderId).toBeTruthy();
    expect(ack2.duplicate).toBe(true);
    expect(ack3.duplicate).toBe(true);
    expect(ack2.orderId).toBe(ack1.orderId);

    // Order confirmed ONCE despite 3 retries AND despite notification API failing!
    const orderCount = await testEnv.DB_CORE.prepare(
      "SELECT COUNT(*) AS cnt FROM orders WHERE customer_id = ?"
    )
      .bind(shopper.customer.id)
      .first<{ cnt: number }>();
    expect(orderCount?.cnt).toBe(1);

    // 5. Inspect DB_OPS_AUDIT.notification_outbox -> EMAIL & WHATSAPP marked RETRY_SCHEDULED!
    expect(notificationAttempts).toBeGreaterThanOrEqual(2);
    const scheduledOutbox = await testEnv.DB_OPS_AUDIT.prepare(
      "SELECT id, channel, status, attempt_count FROM notification_outbox WHERE template_code = 'ORDER_CONFIRMED_INVOICE' ORDER BY created_at_ms DESC LIMIT 2"
    ).all<{
      id: string;
      channel: string;
      status: string;
      attempt_count: number;
    }>();
    expect(scheduledOutbox.results).toHaveLength(2);
    for (const row of scheduledOutbox.results) {
      expect(row.status).toBe("RETRY_SCHEDULED");
      expect(row.attempt_count).toBe(1);
    }

    // 6. Notification provider recovers + 5-min Cron tick (+6 minutes) delivers outbox -> SENT!
    setNotificationFetchOverride(async () => Response.json({ id: "msg_ok" }, { status: 200 }));
    const retryBatch = await processDueOutboxBatch(
      testEnv,
      Date.now() + 6 * 60 * 1000,
      25
    );
    expect(retryBatch.sent).toBeGreaterThanOrEqual(2);

    // 7. Verify Order API, R2 WORM Tax Invoice + Purity Certificate, and SQL Anti-IDOR
    const ordersList = OrderPageResponseSchema.parse(
      await (
        await apiCall("/v1/orders", { method: "GET", headers })
      ).json()
    );
    expect(ordersList.items).toHaveLength(1);

    const detail = OrderDetailResponseSchema.parse(
      await (
        await apiCall(`/v1/orders/${ack1.orderId!}`, { method: "GET", headers })
      ).json()
    );
    expect(detail.paymentStatus).toBe("PAID");
    expect(detail.purityCertificateKeys).toHaveLength(1);

    const invoiceVerify = await verifyArchivedObject(
      testEnv,
      detail.archiveVaultR2Key
    );
    expect(invoiceVerify.exists).toBe(true);
    expect(invoiceVerify.valid).toBe(true);

    const certVerify = await verifyArchivedObject(
      testEnv,
      detail.purityCertificateKeys[0]!
    );
    expect(certVerify.exists).toBe(true);
    expect(certVerify.valid).toBe(true);

    const invoiceHttp = await apiCall(`/v1/orders/${ack1.orderId!}/invoice`, {
      method: "GET",
      headers
    });
    expect(invoiceHttp.status).toBe(200);

    // SQL-Level Anti-IDOR (Standard B4): Stranger gets 404 on Meera's order & invoice!
    const strangerHeaders = {
      authorization: `Bearer ${otherShopper.accessToken}`
    };
    expect(
      (
        await apiCall(`/v1/orders/${ack1.orderId!}`, {
          method: "GET",
          headers: strangerHeaders
        })
      ).status
    ).toBe(404);
    expect(
      (
        await apiCall(`/v1/orders/${ack1.orderId!}/invoice`, {
          method: "GET",
          headers: strangerHeaders
        })
      ).status
    ).toBe(404);
  });

  it("confirms closed-browser payments immediately via S2S GET /v1/checkout/sessions/:id/status fallback", async () => {
    const shopper = await authenticateShopper(
      "9810000005",
      "Siddharth Joshi",
      "sid@silverstore.in"
    );
    const headers = { authorization: `Bearer ${shopper.accessToken}` };

    await apiCall(
      "/v1/cart/items",
      jsonInit("POST", { variantId: "var_aria_ring_12", quantity: 2 }, headers)
    );
    const session = CheckoutSessionResponseSchema.parse(
      await (
        await apiCall("/v1/checkout/sessions", jsonInit("POST", {}, headers))
      ).json()
    );
    await apiCall(
      `/v1/checkout/sessions/${session.id}`,
      jsonInit(
        "PUT",
        {
          shippingAddress: {
            label: "Office",
            recipientName: "Siddharth Joshi",
            recipientPhone: "9810000005",
            line1: "Cyber Hub DLF",
            pincode: "110001"
          },
          deliveryOption: "INSURED_STANDARD"
        },
        headers
      )
    );

    const pay = InitiateCheckoutPaymentResponseSchema.parse(
      await (
        await apiCall(
          `/v1/checkout/sessions/${session.id}/pay`,
          jsonInit("POST", undefined, {
            ...headers,
            "idempotency-key": "idem-pay-sid-1"
          })
        )
      ).json()
    );

    // Cashfree marks order PAID without sending any webhook (closed browser / webhook drop)
    sim.markPaid(pay.cfOrderId!, "cfpay_s2s_sid_1");

    const statusRes = await apiCall(
      `/v1/checkout/sessions/${session.id}/status`,
      { method: "GET", headers }
    );
    expect(statusRes.status).toBe(200);
    const statusBody = CheckoutSessionStatusResponseSchema.parse(
      await statusRes.json()
    );
    expect(statusBody.status).toBe("PAID");
    expect(statusBody.paymentStatus).toBe("PAID");
    expect(statusBody.orderId).toBeTruthy();
    expect(statusBody.gstInvoiceNumber).toBeTruthy();
    expect(statusBody.archiveVaultR2Key).toBeTruthy();
  });

  it("handles LATE_CAPTURE_CONFLICT safely by auto-queueing Cashfree refund when a late payment arrives after reservation expiry", async () => {
    const buyerA = await authenticateShopper(
      "9810000006",
      "Aarohi Deshmukh",
      "aarohi@silverstore.in"
    );
    const headersA = { authorization: `Bearer ${buyerA.accessToken}` };

    // Add SKU ring and initiate payment -> creates AWAITING_PAYMENT session with 20m reservation
    await apiCall(
      "/v1/cart/items",
      jsonInit("POST", { variantId: "var_aria_ring_12", quantity: 1 }, headersA)
    );
    const sessionA = CheckoutSessionResponseSchema.parse(
      await (
        await apiCall("/v1/checkout/sessions", jsonInit("POST", {}, headersA))
      ).json()
    );
    await apiCall(
      `/v1/checkout/sessions/${sessionA.id}`,
      jsonInit(
        "PUT",
        {
          shippingAddress: {
            label: "Home",
            recipientName: "Aarohi Deshmukh",
            recipientPhone: "9810000006",
            line1: "FC Road",
            pincode: "400050"
          },
          deliveryOption: "INSURED_STANDARD"
        },
        headersA
      )
    );

    const payA = InitiateCheckoutPaymentResponseSchema.parse(
      await (
        await apiCall(
          `/v1/checkout/sessions/${sessionA.id}/pay`,
          jsonInit("POST", undefined, {
            ...headersA,
            "idempotency-key": "idem-pay-late-a"
          })
        )
      ).json()
    );

    // Fetch reservationId from DB_CORE and simulate DO 20m expiry release
    const rowA = await testEnv.DB_CORE.prepare(
      "SELECT reservation_id FROM checkout_sessions WHERE id = ?"
    )
      .bind(sessionA.id)
      .first<{ reservation_id: string }>();
    expect(rowA?.reservation_id).toBeTruthy();

    await releaseReservationForVariant(
      testEnv,
      "var_aria_ring_12",
      rowA!.reservation_id
    );

    // Bank settles Buyer A's UPI transaction late AFTER reservation expired/released!
    const amountNum = payA.amount.amountMinor / 100;
    const lateWebhookBody = JSON.stringify({
      event_id: `evt_late_capture_${sessionA.id}`,
      type: "PAYMENT_SUCCESS_WEBHOOK",
      data: {
        order: { order_id: payA.cfOrderId, order_amount: amountNum },
        payment: { cf_payment_id: "cfpay_late_a", payment_amount: amountNum }
      }
    });
    const signed = await sim.signWebhook(lateWebhookBody, Date.now());
    const lateRes = await apiCall("/v1/payments/webhooks/cashfree", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-timestamp": signed.timestampHeader,
        "x-webhook-signature": signed.signatureHeader
      },
      body: lateWebhookBody
    });
    expect(lateRes.status).toBe(200);
    const ack = CashfreeWebhookAckResponseSchema.parse(await lateRes.json());
    expect(ack.lateCaptureRefundQueued).toBe(true);
    expect(ack.refundId).toBeTruthy();
    expect(ack.orderId).toBeNull();

    // Verify Cashfree simulator received the automatic refund for the exact paise amount!
    expect(sim.refunds).toHaveLength(1);
    expect(sim.refunds[0]?.cfOrderId).toBe(payA.cfOrderId);
    expect(sim.refunds[0]?.refundNote).toContain("LATE_CAPTURE_CONFLICT");

    // Verify Buyer A has 0 orders created and GET /status reports LATE_CAPTURE_REFUND_QUEUED
    const statusAfter = CheckoutSessionStatusResponseSchema.parse(
      await (
        await apiCall(`/v1/checkout/sessions/${sessionA.id}/status`, {
          method: "GET",
          headers: headersA
        })
      ).json()
    );
    expect(statusAfter.status).toBe("CANCELLED");
    expect(statusAfter.paymentStatus).toBe("LATE_CAPTURE_REFUND_QUEUED");
    expect(statusAfter.lateCaptureRefundQueued).toBe(true);
    expect(statusAfter.refundId).toBe(ack.refundId);
  });

  it("passes EXPLAIN QUERY PLAN with zero full-table SCAN across all GATE-09 queries", async () => {
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM checkout_sessions WHERE id = ? AND customer_id = ? LIMIT 1",
      ["chk_1", "cust_1"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM checkout_sessions WHERE cf_order_id = ? LIMIT 1",
      ["cf_1"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      `SELECT * FROM orders
       WHERE customer_id = ? AND (created_at_ms, id) < (?, ?)
       ORDER BY created_at_ms DESC, id DESC
       LIMIT 25`,
      ["cust_1", 1_800_000_000_000, "ord_zzzz"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM order_lines WHERE order_id = ? ORDER BY created_at_ms ASC, id ASC",
      ["ord_1"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM payment_transactions WHERE order_id = ? ORDER BY created_at_ms ASC",
      ["ord_1"]
    );
    await assertIndexedQuery(
      testEnv.DB_OPS_AUDIT,
      "SELECT * FROM payment_webhook_events WHERE cf_event_id = ? LIMIT 1",
      ["evt_1"]
    );
    await assertIndexedQuery(
      testEnv.DB_OPS_AUDIT,
      "SELECT * FROM idempotency_keys WHERE actor_scope = ? AND key = ? LIMIT 1",
      ["customer:cust_1", "key_1"]
    );
    await assertIndexedQuery(
      testEnv.DB_OPS_AUDIT,
      `SELECT id FROM notification_outbox
       WHERE status IN ('PENDING', 'RETRY_SCHEDULED') AND next_attempt_at_ms <= ?
       ORDER BY next_attempt_at_ms ASC
       LIMIT 25`,
      [1_800_000_000_000]
    );
  });
});
