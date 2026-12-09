import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CashfreeWebhookAckResponseSchema,
  CheckoutSessionResponseSchema,
  CustomerAuthSessionResponseSchema,
  CustomerOtpSendResponseSchema,
  InitiateCheckoutPaymentResponseSchema,
  ShipmentDtoSchema,
  StaffAuthSessionResponseSchema,
  TrackingWebhookAckSchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import { assertIndexedQuery } from "../src/db/query-plan-guard";
import worker from "../src/index";
import {
  setCashfreeFetchOverride
} from "../src/integrations/payments/cashfree.adapter";
import {
  assertStealthLabel,
  sanitizeStealthText,
  setShippingFetchOverride
} from "../src/integrations/shipping/port";
import { verifyAuditChain } from "../src/lib/audit-chain";
import { decryptPii, loadKeyring } from "../src/lib/crypto-keyring";
import type { TestEnvBindings } from "./apply-migrations";
import { createCashfreeSim } from "./helpers/cashfree-sim";
import { applyDeterministicSeeds } from "./seed-helper";

const testEnv = env as unknown as TestEnvBindings;
const CF_WEBHOOK_SECRET =
  testEnv.CASHFREE_WEBHOOK_SECRET ?? "cf_test_webhook_hmac_secret_32bytes!";
const SHIP_WEBHOOK_SECRET =
  testEnv.SHIPPING_WEBHOOK_SECRET ?? "ship_test_webhook_hmac_secret_32b!";
const encoder = new TextEncoder();

async function apiCall(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://api.silverstore.in${path}`, init),
    testEnv,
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
    headers: { "content-type": "application/json", ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  };
}

function uint8ToB64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

async function signTrackingWebhook(rawBody: string, tsMs: number) {
  const ts = String(tsMs);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(SHIP_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${ts}${rawBody}`)
  );
  return { timestampHeader: ts, signatureHeader: uint8ToB64(new Uint8Array(sig)) };
}

async function placeOnlineOrder(args: {
  readonly sim: ReturnType<typeof createCashfreeSim>;
  readonly phone: string;
  readonly variantId: string;
  readonly quantity: number;
  readonly pieceId?: string;
  readonly pincode: string;
  readonly idemKey: string;
}) {
  const otp = CustomerOtpSendResponseSchema.parse(
    await (
      await apiCall(
        "/v1/auth/customer/otp/send",
        jsonInit("POST", { phone: args.phone })
      )
    ).json()
  );
  const auth = CustomerAuthSessionResponseSchema.parse(
    await (
      await apiCall(
        "/v1/auth/customer/otp/verify",
        jsonInit("POST", {
          phone: args.phone,
          challengeId: otp.challengeId,
          otpCode: otp.devOtpCode,
          fullName: "Nandini Silver Buyer"
        })
      )
    ).json()
  );
  const custHeaders = { authorization: `Bearer ${auth.accessToken}` };

  expect(
    (
      await apiCall(
        "/v1/cart/items",
        jsonInit(
          "POST",
          {
            variantId: args.variantId,
            quantity: args.quantity,
            ...(args.pieceId ? { pieceId: args.pieceId } : {})
          },
          custHeaders
        )
      )
    ).status
  ).toBe(200);

  const session = CheckoutSessionResponseSchema.parse(
    await (
      await apiCall("/v1/checkout/sessions", jsonInit("POST", {}, custHeaders))
    ).json()
  );

  await apiCall(
    `/v1/checkout/sessions/${session.id}`,
    jsonInit(
      "PUT",
      {
        shippingAddress: {
          label: "Home",
          recipientName: "Nandini Silver Buyer",
          recipientPhone: args.phone,
          line1: "77 Indiranagar",
          pincode: args.pincode
        },
        deliveryOption: "INSURED_STANDARD"
      },
      custHeaders
    )
  );

  const pay = InitiateCheckoutPaymentResponseSchema.parse(
    await (
      await apiCall(
        `/v1/checkout/sessions/${session.id}/pay`,
        jsonInit("POST", undefined, {
          ...custHeaders,
          "idempotency-key": args.idemKey
        })
      )
    ).json()
  );

  const amountNum = pay.amount.amountMinor / 100;
  const webhookBody = JSON.stringify({
    event_id: `evt_ship_${args.idemKey}`,
    type: "PAYMENT_SUCCESS_WEBHOOK",
    data: {
      order: { order_id: pay.cfOrderId, order_amount: amountNum },
      payment: { cf_payment_id: `cfpay_${args.idemKey}`, payment_amount: amountNum }
    }
  });
  const signed = await args.sim.signWebhook(webhookBody, Date.now());
  const ack = CashfreeWebhookAckResponseSchema.parse(
    await (
      await apiCall("/v1/payments/webhooks/cashfree", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-webhook-timestamp": signed.timestampHeader,
          "x-webhook-signature": signed.signatureHeader
        },
        body: webhookBody
      })
    ).json()
  );
  return { orderId: ack.orderId!, accessToken: auth.accessToken };
}

describe("GATE-11 — Tiered Insured Silver Logistics, R2 Tamper-Seal Gate & Stealth AWB (real workerd)", () => {
  let sim: ReturnType<typeof createCashfreeSim>;
  let staffHeaders: Record<string, string>;

  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);

    const staffLogin = StaffAuthSessionResponseSchema.parse(
      await (
        await apiCall(
          "/v1/auth/staff/login",
          jsonInit("POST", {
            email: "owner@silverstore.in",
            password: "OwnerSilver#2026!"
          })
        )
      ).json()
    );
    staffHeaders = { authorization: `Bearer ${staffLogin.accessToken}` };
  });

  beforeEach(() => {
    sim = createCashfreeSim(CF_WEBHOOK_SECRET);
    setCashfreeFetchOverride(sim.fetchHandler);
    setShippingFetchOverride(null);
  });

  afterEach(() => {
    setCashfreeFetchOverride(null);
    setShippingFetchOverride(null);
  });

  it("routes shipments across BlueDartDirect (<₹4k), BvcEship (hallmarked), and Sequel247 (>=₹15k), enforces R2 422 DISPATCH_PROOF_REQUIRED, verifies stealth labels & sends tamper-seal customer alert", async () => {
    // 1. < ₹4,000 unhallmarked SKU ring -> BLUEDART_DIRECT (~₹1,244)
    const lowOrder = await placeOnlineOrder({
      sim,
      phone: "9820000001",
      variantId: "var_aria_ring_12",
      quantity: 1,
      pincode: "560001",
      idemKey: "ship-low-1"
    });
    const shipLowRes = await apiCall(
      "/v1/shipping/shipments",
      jsonInit("POST", { orderId: lowOrder.orderId }, staffHeaders)
    );
    expect(shipLowRes.status).toBe(201);
    const shipLow = ShipmentDtoSchema.parse(await shipLowRes.json());
    expect(shipLow.carrierTier).toBe("BLUEDART_DIRECT");

    // 2. Hallmarked piece TAG-925-000101 (~₹5,350, HUID present) -> BVC_ESHIP
    const midOrder = await placeOnlineOrder({
      sim,
      phone: "9820000002",
      variantId: "var_nakshi_std",
      pieceId: "piece_925_000101",
      quantity: 1,
      pincode: "560001",
      idemKey: "ship-mid-1"
    });
    const shipMidRes = await apiCall(
      "/v1/shipping/shipments",
      jsonInit("POST", { orderId: midOrder.orderId }, staffHeaders)
    );
    expect(shipMidRes.status).toBe(201);
    const shipMid = ShipmentDtoSchema.parse(await shipMidRes.json());
    expect(shipMid.carrierTier).toBe("BVC_ESHIP");

    // 3. >= ₹15,000 heavy order (13x ring -> ~₹16,174) -> SEQUEL247
    const highOrder = await placeOnlineOrder({
      sim,
      phone: "9820000003",
      variantId: "var_aria_ring_12",
      quantity: 13,
      pincode: "560001",
      idemKey: "ship-high-1"
    });
    const shipHighRes = await apiCall(
      "/v1/shipping/shipments",
      jsonInit("POST", { orderId: highOrder.orderId }, staffHeaders)
    );
    expect(shipHighRes.status).toBe(201);
    const shipHigh = ShipmentDtoSchema.parse(await shipHighRes.json());
    expect(shipHigh.carrierTier).toBe("SEQUEL247");

    // 4. Attempting manifest without tamper proof -> 422 DISPATCH_PROOF_REQUIRED!
    const failNoProof = await apiCall(
      `/v1/shipping/shipments/${shipMid.id}/manifest`,
      jsonInit("POST", {}, staffHeaders)
    );
    expect(failNoProof.status).toBe(422);
    expect(WireApiErrorSchema.parse(await failNoProof.json()).error.code).toBe(
      "DISPATCH_PROOF_REQUIRED"
    );

    // Attempting dispatch-proof with nonexistent R2 object -> 422 DISPATCH_PROOF_REQUIRED!
    const failMissingR2 = await apiCall(
      `/v1/shipping/shipments/${shipMid.id}/dispatch-proof`,
      jsonInit(
        "PATCH",
        {
          tamperSealSerial: "SEAL-BVC-778899",
          weighedPackageGrams: 142,
          packingMediaR2Key: "dispatch/does-not-exist.webp"
        },
        staffHeaders
      )
    );
    expect(failMissingR2.status).toBe(422);

    // 5. Upload real packing photo to MEDIA_BUCKET, record dispatch proof, and manifest!
    const mediaKey = `dispatch/${shipMid.id}-pack.webp`;
    await testEnv.MEDIA_BUCKET.put(mediaKey, new Uint8Array([1, 2, 3, 4]), {
      httpMetadata: { contentType: "image/webp" }
    });

    const proofRes = await apiCall(
      `/v1/shipping/shipments/${shipMid.id}/dispatch-proof`,
      jsonInit(
        "PATCH",
        {
          tamperSealSerial: "SEAL-BVC-778899",
          weighedPackageGrams: 142,
          packingMediaR2Key: mediaKey
        },
        staffHeaders
      )
    );
    expect(proofRes.status).toBe(200);
    expect(ShipmentDtoSchema.parse(await proofRes.json()).status).toBe(
      "READY_FOR_MANIFEST"
    );

    const manifestRes = await apiCall(
      `/v1/shipping/shipments/${shipMid.id}/manifest`,
      jsonInit("POST", {}, staffHeaders)
    );
    expect(manifestRes.status).toBe(200);
    const manifested = ShipmentDtoSchema.parse(await manifestRes.json());
    expect(manifested.status).toBe("MANIFESTED");
    expect(manifested.stealthLabelVerified).toBe(true);
    expect(manifested.awbNumber).toMatch(/^BVC/);
    expect(manifested.stealthLabel).toBeTruthy();

    // 6. Verify stealth label contains ZERO forbidden words (Silver, 925, Sterling, Jewellery, etc.)
    assertStealthLabel(manifested.stealthLabel!);
    expect(sanitizeStealthText("925 Sterling Silver Haram Jewellery")).toBe(
      "Fashion Accessory"
    );
    expect(() =>
      assertStealthLabel({
        ...manifested.stealthLabel!,
        contentsDescription: "925 Sterling Silver Necklace"
      })
    ).toThrow("STEALTH_LABEL_VIOLATION");

    // 7. Verify Tamper-Seal Customer Alert queued in notification_outbox with exact tamperSealSerial!
    const outbox = await testEnv.DB_OPS_AUDIT.prepare(
      "SELECT id, channel, template_code, payload_json_enc FROM notification_outbox WHERE template_code = 'SHIPMENT_DISPATCHED_TAMPER_SEAL' ORDER BY created_at_ms DESC LIMIT 2"
    ).all<{
      id: string;
      channel: string;
      template_code: string;
      payload_json_enc: string;
    }>();
    expect(outbox.results).toHaveLength(2);
    const keyring = await loadKeyring(testEnv.KEYRING_JSON);
    const decryptedPayload = await decryptPii(
      keyring,
      outbox.results[0]!.payload_json_enc,
      `outbox:${outbox.results[0]!.id}:payload`
    );
    expect(decryptedPayload).toContain("SEAL-BVC-778899");
    expect(decryptedPayload).toContain(manifested.awbNumber!);

    // Verify Tracking Webhooks (bad HMAC -> 401, old ts -> 400, valid OFD -> DELIVERED) + Anti-IDOR
    const deliveredBody = JSON.stringify({
      awbNumber: manifested.awbNumber,
      status: "DELIVERED"
    });
    expect(
      (
        await apiCall("/v1/shipping/webhooks/tracking", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-shipping-timestamp": String(Date.now()),
            "x-shipping-signature": btoa("bad_sig_0123456789")
          },
          body: deliveredBody
        })
      ).status
    ).toBe(401);

    const oldSigned = await signTrackingWebhook(
      deliveredBody,
      Date.now() - 10 * 60 * 1000
    );
    expect(
      (
        await apiCall("/v1/shipping/webhooks/tracking", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-shipping-timestamp": oldSigned.timestampHeader,
            "x-shipping-signature": oldSigned.signatureHeader
          },
          body: deliveredBody
        })
      ).status
    ).toBe(400);

    const ofdBody = JSON.stringify({
      awbNumber: manifested.awbNumber,
      status: "OUT_FOR_DELIVERY"
    });
    const ofdSigned = await signTrackingWebhook(ofdBody, Date.now());
    expect(
      TrackingWebhookAckSchema.parse(
        await (
          await apiCall("/v1/shipping/webhooks/tracking", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-shipping-timestamp": ofdSigned.timestampHeader,
              "x-shipping-signature": ofdSigned.signatureHeader
            },
            body: ofdBody
          })
        ).json()
      ).status
    ).toBe("OUT_FOR_DELIVERY");

    const delivSigned = await signTrackingWebhook(deliveredBody, Date.now());
    expect(
      TrackingWebhookAckSchema.parse(
        await (
          await apiCall("/v1/shipping/webhooks/tracking", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-shipping-timestamp": delivSigned.timestampHeader,
              "x-shipping-signature": delivSigned.signatureHeader
            },
            body: deliveredBody
          })
        ).json()
      ).status
    ).toBe("DELIVERED");

    // Customer owner sees DELIVERED shipment; stranger gets 404 NOT_FOUND (Anti-IDOR)
    expect(
      ShipmentDtoSchema.parse(
        await (
          await apiCall(`/v1/orders/${midOrder.orderId}/shipment`, {
            method: "GET",
            headers: { authorization: `Bearer ${midOrder.accessToken}` }
          })
        ).json()
      ).status
    ).toBe("DELIVERED");

    expect(
      (
        await apiCall(`/v1/orders/${midOrder.orderId}/shipment`, {
          method: "GET",
          headers: { authorization: `Bearer ${lowOrder.accessToken}` }
        })
      ).status
    ).toBe(404);

    // Audit hash chain remains intact
    expect((await verifyAuditChain(testEnv.DB_OPS_AUDIT)).valid).toBe(true);
  });

  it("passes EXPLAIN QUERY PLAN with zero full-table SCAN across all GATE-11 queries", async () => {
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM shipments WHERE order_id = ? LIMIT 1",
      ["ord_1"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM shipments WHERE awb_number = ? LIMIT 1",
      ["BVC123456"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT s.id FROM shipments s INNER JOIN orders o ON s.order_id = o.id WHERE o.id = ? AND o.customer_id = ? LIMIT 1",
      ["ord_1", "cust_1"]
    );
  });
});
