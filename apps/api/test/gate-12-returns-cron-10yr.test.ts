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
  IssueRefundResponseSchema,
  ReturnItemSchema,
  ReturnListResponseSchema,
  ShipmentDtoSchema,
  StaffAuthSessionResponseSchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import { assertIndexedQuery } from "../src/db/query-plan-guard";
import worker from "../src/index";
import { setCashfreeFetchOverride } from "../src/integrations/payments/cashfree.adapter";
import { setShippingFetchOverride } from "../src/integrations/shipping/port";
import { verifyAuditChain } from "../src/lib/audit-chain";
import { CanonicalInvoicePacketSchema, verifyArchivedObject } from "../src/modules/invoicing/archive";
import { issueRefundForReturn } from "../src/modules/refunds/service";
import { dispatchScheduled } from "../src/scheduled/dispatcher";
import { runIntegrityAudit } from "../src/scheduled/integrity-auditor";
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

async function createAndDeliverOnlineOrder(args: {
  readonly sim: ReturnType<typeof createCashfreeSim>;
  readonly staffHeaders: Record<string, string>;
  readonly phone: string;
  readonly variantId: string;
  readonly quantity: number;
  readonly pieceId?: string;
  readonly idemKey: string;
}) {
  const otp = CustomerOtpSendResponseSchema.parse(
    await (
      await apiCall("/v1/auth/customer/otp/send", jsonInit("POST", { phone: args.phone }))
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
          fullName: "Meera Collector"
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
          recipientName: "Meera Collector",
          recipientPhone: args.phone,
          line1: "42 Lavelle Road",
          pincode: "560001"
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
    event_id: `evt_g12_${args.idemKey}`,
    type: "PAYMENT_SUCCESS_WEBHOOK",
    data: {
      order: { order_id: pay.cfOrderId, order_amount: amountNum },
      payment: { cf_payment_id: `cfpay_g12_${args.idemKey}`, payment_amount: amountNum }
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
  const orderId = ack.orderId!;

  // Ship + tamper proof + manifest + deliver via tracking webhook
  const ship = ShipmentDtoSchema.parse(
    await (
      await apiCall(
        "/v1/shipping/shipments",
        jsonInit("POST", { orderId }, args.staffHeaders)
      )
    ).json()
  );
  const packKey = `dispatch/g12-${ship.id}.webp`;
  await testEnv.MEDIA_BUCKET.put(packKey, new Uint8Array([1, 2, 3]), {
    httpMetadata: { contentType: "image/webp" }
  });
  await apiCall(
    `/v1/shipping/shipments/${ship.id}/dispatch-proof`,
    jsonInit(
      "PATCH",
      {
        tamperSealSerial: `SEAL-${args.idemKey}`,
        weighedPackageGrams: 180,
        packingMediaR2Key: packKey
      },
      args.staffHeaders
    )
  );
  const manifested = ShipmentDtoSchema.parse(
    await (
      await apiCall(
        `/v1/shipping/shipments/${ship.id}/manifest`,
        jsonInit("POST", {}, args.staffHeaders)
      )
    ).json()
  );
  const delBody = JSON.stringify({
    awbNumber: manifested.awbNumber,
    status: "DELIVERED"
  });
  const delSig = await signTrackingWebhook(delBody, Date.now());
  expect(
    (
      await apiCall("/v1/shipping/webhooks/tracking", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shipping-timestamp": delSig.timestampHeader,
          "x-shipping-signature": delSig.signatureHeader
        },
        body: delBody
      })
    ).status
  ).toBe(200);

  const lineRow = await testEnv.DB_CORE.prepare(
    "SELECT id, taxable_amount_paise, tax_amount_paise, line_total_paise FROM order_lines WHERE order_id = ? LIMIT 1"
  )
    .bind(orderId)
    .first<{
      id: string;
      taxable_amount_paise: number;
      tax_amount_paise: number;
      line_total_paise: number;
    }>();

  return {
    orderId,
    orderLineId: lineRow!.id,
    lineTotalPaise: lineRow!.line_total_paise,
    lineTaxPaise: lineRow!.tax_amount_paise,
    cfOrderId: pay.cfOrderId!,
    customerId: auth.customer.id,
    custHeaders
  };
}

describe("GATE-12 — Omnichannel Quarantine Returns, Proportional Cashfree Refunds, 10-Yr GST Longevity & Cron (real workerd)", () => {
  let sim: ReturnType<typeof createCashfreeSim>;
  let ownerHeaders: Record<string, string>;
  let managerHeaders: Record<string, string>;
  let ownerStaffId: string;

  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);

    const ownerLogin = StaffAuthSessionResponseSchema.parse(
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
    ownerHeaders = { authorization: `Bearer ${ownerLogin.accessToken}` };
    ownerStaffId = ownerLogin.staff.id;

    // Provision a STORE_MANAGER using cashier's seeded PBKDF2 hash (no fresh step-up)
    const existingStaff = await testEnv.DB_CORE.prepare(
      "SELECT password_hash FROM staff_users WHERE email = 'cashier.blr@silverstore.in' LIMIT 1"
    ).first<{ password_hash: string }>();
    const now = Date.now();
    await testEnv.DB_CORE.prepare(
      `INSERT INTO staff_users (
        id, email, full_name, role, assigned_store_id, password_hash, is_active,
        last_step_up_auth_ms, created_at_ms, updated_at_ms
      ) VALUES ('staff_mgr_g12', 'manager.g12@silverstore.in', 'Store Mgr', 'STORE_MANAGER', 'store_blr_flagship', ?, 1, NULL, ?, ?)`
    )
      .bind(existingStaff!.password_hash, now, now)
      .run();

    const mgrLogin = StaffAuthSessionResponseSchema.parse(
      await (
        await apiCall(
          "/v1/auth/staff/login",
          jsonInit("POST", {
            email: "manager.g12@silverstore.in",
            password: "CashierSilver#2026!"
          })
        )
      ).json()
    );
    managerHeaders = { authorization: `Bearer ${mgrLogin.accessToken}` };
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

  it("enforces category returnability, return window, anti-IDOR, R2 unboxing quarantine & QC restock on piece_925_000101", async () => {
    // 1. Delivered piece order (piece_925_000101)
    const pieceOrd = await createAndDeliverOnlineOrder({
      sim,
      staffHeaders: ownerHeaders,
      phone: "9830000001",
      variantId: "var_nakshi_std",
      pieceId: "piece_925_000101",
      quantity: 1,
      idemKey: "g12-piece-1"
    });

    // Another customer cannot file a return (Anti-IDOR -> 404)
    const otherOtp = CustomerOtpSendResponseSchema.parse(
      await (
        await apiCall("/v1/auth/customer/otp/send", jsonInit("POST", { phone: "9830000002" }))
      ).json()
    );
    const otherAuth = CustomerAuthSessionResponseSchema.parse(
      await (
        await apiCall(
          "/v1/auth/customer/otp/verify",
          jsonInit("POST", {
            phone: "9830000002",
            challengeId: otherOtp.challengeId,
            otpCode: otherOtp.devOtpCode
          })
        )
      ).json()
    );
    expect(
      (
        await apiCall(
          "/v1/returns",
          jsonInit(
            "POST",
            {
              orderId: pieceOrd.orderId,
              orderLineId: pieceOrd.orderLineId,
              qty: 1,
              reasonCode: "UNAUTHORIZED_PROBE"
            },
            { authorization: `Bearer ${otherAuth.accessToken}` }
          )
        )
      ).status
    ).toBe(404);

    // 2. Non-returnable category (cat_earrings) rejection (422)
    const now = Date.now();
    const rateRow = await testEnv.DB_CORE.prepare(
      "SELECT id FROM metal_rate_snapshots LIMIT 1"
    ).first<{ id: string }>();
    await testEnv.DB_CORE.batch([
      testEnv.DB_CORE.prepare(
        `INSERT INTO products (
           id, slug, title, description, category_id, primary_collection_id,
           hsn_code, purity, inventory_mode, making_charge_mode, making_charge_value,
           stone_charge_paise, reference_gross_weight_mg, reference_less_weight_mg,
           reference_net_weight_mg, card_summary_json, status, created_at_ms, updated_at_ms
         ) VALUES (
           'prod_nonret_ear', 'silver-stud-earrings', 'Silver Studs', '925 silver studs',
           'cat_earrings', NULL, '711311', '925', 'SKU_QUANTITY', 'FLAT_PAISE',
           50000, 0, 5000, 0, 5000, '{}', 'ACTIVE', ?, ?
         )`
      ).bind(now, now),
      testEnv.DB_CORE.prepare(
        `INSERT INTO product_variants (
           id, product_id, sku_code, title, size_label,
           gross_weight_mg, less_weight_mg, net_weight_mg,
           stone_charge_paise, is_active, created_at_ms, updated_at_ms
         ) VALUES (
           'var_nonret_ear', 'prod_nonret_ear', 'SKU-STUD-01', 'Std Pair', 'Std',
           5000, 0, 5000, 0, 1, ?, ?
         )`
      ).bind(now, now),
      testEnv.DB_CORE.prepare(
        `INSERT INTO orders (id, order_number, channel, customer_id, store_id, rate_snapshot_id, gst_invoice_number, fiscal_year, seller_gstin, place_of_supply_state_code, is_inter_state, subtotal_paise, grand_total_paise, payment_status, fulfillment_status, archive_vault_r2_key, archive_sha256, adjustments_json, created_at_ms, updated_at_ms)
         VALUES ('ord_nonret_1', 'ORD-NR-1', 'ONLINE', ?, 'store_blr_online', ?, 'SL26900001', '2026-27', '29AABCC9250R1Z5', '29', 0, 100000, 103000, 'PAID', 'DELIVERED', 'invoices/fy-2026-27/SL26900001.json', 'abc', '{}', ?, ?)`
      ).bind(pieceOrd.customerId, rateRow!.id, now, now),
      testEnv.DB_CORE.prepare(
        `INSERT INTO order_lines (id, order_id, product_id, variant_id, title_snapshot, hsn_code, purity, quantity, unit_gross_weight_mg, unit_less_weight_mg, unit_net_weight_mg, applied_rate_per_gram_paise, metal_base_paise, making_charge_paise, stone_charge_paise, allocated_discount_paise, taxable_amount_paise, applied_cgst_bps, applied_sgst_bps, applied_igst_bps, tax_amount_paise, line_total_paise, refunded_qty, created_at_ms)
         VALUES ('ol_nonret_1', 'ord_nonret_1', 'prod_nonret_ear', 'var_nonret_ear', 'Silver Studs', '711311', '925', 1, 5000, 0, 5000, 10000, 50000, 50000, 0, 0, 100000, 150, 150, 0, 3000, 103000, 0, ?)`
      ).bind(now)
    ]);
    const nonRetRes = await apiCall(
      "/v1/returns",
      jsonInit(
        "POST",
        {
          orderId: "ord_nonret_1",
          orderLineId: "ol_nonret_1",
          qty: 1,
          reasonCode: "HYGIENE_TEST"
        },
        pieceOrd.custHeaders
      )
    );
    expect(nonRetRes.status).toBe(422);

    // 3. Expired return window rejection (422), then valid return + quarantine + QC restock
    await testEnv.DB_CORE.prepare(
      "UPDATE shipments SET delivered_at_ms = ? WHERE order_id = ?"
    )
      .bind(now - 10 * 86_400_000, pieceOrd.orderId)
      .run();
    const expiredRes = await apiCall(
      "/v1/returns",
      jsonInit(
        "POST",
        {
          orderId: pieceOrd.orderId,
          orderLineId: pieceOrd.orderLineId,
          qty: 1,
          reasonCode: "TOO_LATE"
        },
        pieceOrd.custHeaders
      )
    );
    expect(expiredRes.status).toBe(422);

    await testEnv.DB_CORE.prepare(
      "UPDATE shipments SET delivered_at_ms = ? WHERE order_id = ?"
    )
      .bind(now - 86_400_000, pieceOrd.orderId)
      .run();

    const retRes = await apiCall(
      "/v1/returns",
      jsonInit(
        "POST",
        {
          orderId: pieceOrd.orderId,
          orderLineId: pieceOrd.orderLineId,
          qty: 1,
          reasonCode: "CLASP_LOOSE"
        },
        pieceOrd.custHeaders
      )
    );
    expect(retRes.status).toBe(201);
    const createdRet = ReturnItemSchema.parse(await retRes.json());
    expect(createdRet.quarantineStatus).toBe("REQUESTED");

    const listRes = await apiCall("/v1/returns", {
      method: "GET",
      headers: pieceOrd.custHeaders
    });
    expect(listRes.status).toBe(200);
    expect(ReturnListResponseSchema.parse(await listRes.json()).items.length).toBeGreaterThanOrEqual(1);

    // Missing R2 unboxing photo -> 422 DISPATCH_PROOF_REQUIRED
    const missingProof = await apiCall(
      `/v1/admin/returns/${createdRet.id}/receive-quarantine`,
      jsonInit(
        "POST",
        { unboxingMediaR2Key: "returns/missing.jpg" },
        ownerHeaders
      )
    );
    expect(missingProof.status).toBe(422);
    expect(WireApiErrorSchema.parse(await missingProof.json()).error.code).toBe(
      "DISPATCH_PROOF_REQUIRED"
    );

    // Upload real unboxing media -> quarantine!
    const balBeforeQ = await testEnv.DB_CORE.prepare(
      "SELECT available_qty, quarantine_qty FROM inventory_balances WHERE variant_id = 'var_nakshi_std' AND store_id = 'store_blr_online'"
    ).first<{ available_qty: number; quarantine_qty: number }>();

    const unboxKey = `returns/${createdRet.id}-unbox.jpg`;
    await testEnv.MEDIA_BUCKET.put(unboxKey, new Uint8Array([9, 8, 7]), {
      httpMetadata: { contentType: "image/jpeg" }
    });
    const qRes = await apiCall(
      `/v1/admin/returns/${createdRet.id}/receive-quarantine`,
      jsonInit(
        "POST",
        { unboxingMediaR2Key: unboxKey, inspectedGrossWeightMg: 45200 },
        ownerHeaders
      )
    );
    expect(qRes.status).toBe(200);
    expect(ReturnItemSchema.parse(await qRes.json()).quarantineStatus).toBe(
      "RETURNED_QUARANTINE"
    );

    const pieceAfterQ = await testEnv.DB_CORE.prepare(
      "SELECT status FROM pieces WHERE id = 'piece_925_000101'"
    ).first<{ status: string }>();
    expect(pieceAfterQ?.status).toBe("returned_quarantine");

    const balAfterQ = await testEnv.DB_CORE.prepare(
      "SELECT available_qty, quarantine_qty FROM inventory_balances WHERE variant_id = 'var_nakshi_std' AND store_id = 'store_blr_online'"
    ).first<{ available_qty: number; quarantine_qty: number }>();
    expect(balAfterQ?.quarantine_qty).toBe((balBeforeQ?.quarantine_qty ?? 0) + 1);
    expect(balAfterQ?.available_qty).toBe(balBeforeQ?.available_qty ?? 0);

    // QC Approve Restock -> quarantine_qty -> available_qty & piece -> available
    const qcRes = await apiCall(
      `/v1/admin/returns/${createdRet.id}/qc`,
      jsonInit(
        "POST",
        { decision: "APPROVE_RESTOCK", inspectedGrossWeightMg: 45200 },
        ownerHeaders
      )
    );
    expect(qcRes.status).toBe(200);
    expect(ReturnItemSchema.parse(await qcRes.json()).quarantineStatus).toBe(
      "QC_APPROVED_RESTOCKED"
    );

    const balAfterQc = await testEnv.DB_CORE.prepare(
      "SELECT available_qty, quarantine_qty FROM inventory_balances WHERE variant_id = 'var_nakshi_std' AND store_id = 'store_blr_online'"
    ).first<{ available_qty: number; quarantine_qty: number }>();
    expect(balAfterQc?.quarantine_qty).toBe(balBeforeQ?.quarantine_qty ?? 0);
    expect(balAfterQc?.available_qty).toBe((balBeforeQ?.available_qty ?? 0) + 1);

    const pieceRestocked = await testEnv.DB_CORE.prepare(
      "SELECT status FROM pieces WHERE id = 'piece_925_000101'"
    ).first<{ status: string }>();
    expect(pieceRestocked?.status).toBe("available");
  });

  it("enforces Maker-Checker (>₹10k), issues exact proportional partial+final Cashfree refunds, WORM CN credit note, and REFUND_STATUS_WEBHOOK", async () => {
    const multiOrd = await createAndDeliverOnlineOrder({
      sim,
      staffHeaders: ownerHeaders,
      phone: "9830000003",
      variantId: "var_aria_ring_12",
      quantity: 13,
      idemKey: "g12-multi-13"
    });

    // Return 10 of 13 units (> ₹10,000 refund value)
    const ret1 = ReturnItemSchema.parse(
      await (
        await apiCall(
          "/v1/returns",
          jsonInit(
            "POST",
            {
              orderId: multiOrd.orderId,
              orderLineId: multiOrd.orderLineId,
              qty: 10,
              reasonCode: "BULK_PARTIAL_1"
            },
            multiOrd.custHeaders
          )
        )
      ).json()
    );
    const unbox1 = `returns/${ret1.id}-unbox.jpg`;
    await testEnv.MEDIA_BUCKET.put(unbox1, new Uint8Array([1, 2]), {
      httpMetadata: { contentType: "image/jpeg" }
    });
    await apiCall(
      `/v1/admin/returns/${ret1.id}/receive-quarantine`,
      jsonInit("POST", { unboxingMediaR2Key: unbox1 }, ownerHeaders)
    );

    // STORE_MANAGER without <5m step-up blocked by Maker-Checker -> 403 + STEP_UP_REQUIRED
    const blockedRes = await apiCall(
      "/v1/admin/refunds",
      jsonInit("POST", { returnId: ret1.id }, { ...managerHeaders, "idempotency-key": "idem-mgr-blocked-1" })
    );
    expect(blockedRes.status).toBe(403);
    const secEvt = await testEnv.DB_OPS_AUDIT.prepare(
      "SELECT event_kind FROM security_events WHERE actor_id = 'staff_mgr_g12' ORDER BY created_at_ms DESC LIMIT 1"
    ).first<{ event_kind: string }>();
    expect(secEvt?.event_kind).toBe("STEP_UP_REQUIRED");

    // OWNER issues first proportional refund (10/13) with Idempotency-Key
    const ref1Res = await apiCall(
      "/v1/admin/refunds",
      jsonInit(
        "POST",
        { returnId: ret1.id, reason: "First 10 units" },
        { ...ownerHeaders, "idempotency-key": "idem-owner-ref-1" }
      )
    );
    expect(ref1Res.status).toBe(201);
    const ref1 = IssueRefundResponseSchema.parse(await ref1Res.json());
    expect(ref1.refund.creditNoteNumber).toMatch(/^CN\d+/);
    expect(ref1.refund.amountPaise).toBeGreaterThan(1_000_000);
    expect(sim.refunds.length).toBeGreaterThanOrEqual(1);

    // Replay same Idempotency-Key -> same credit note without second Cashfree call
    const cashfreeCountBefore = sim.refunds.length;
    const replayRes = await apiCall(
      "/v1/admin/refunds",
      jsonInit(
        "POST",
        { returnId: ret1.id, reason: "First 10 units" },
        { ...ownerHeaders, "idempotency-key": "idem-owner-ref-1" }
      )
    );
    expect(replayRes.status).toBe(201);
    expect(sim.refunds.length).toBe(cashfreeCountBefore);

    // Verify WORM CREDIT_NOTE packet in ARCHIVE_VAULT
    const verifiedObj = await verifyArchivedObject(testEnv, ref1.refund.archiveVaultR2Key);
    expect(verifiedObj.exists).toBe(true);
    expect(verifiedObj.valid).toBe(true);
    const rawCn = await (await testEnv.ARCHIVE_VAULT.get(ref1.refund.archiveVaultR2Key))!.text();
    const cnPacket = CanonicalInvoicePacketSchema.parse(JSON.parse(rawCn));
    expect(cnPacket.documentType).toBe("CREDIT_NOTE");
    expect(cnPacket.documentNumber).toBe(ref1.refund.creditNoteNumber);
    expect(cnPacket.originalInvoiceNumber).toBeTruthy();

    // Cashfree REFUND_STATUS_WEBHOOK marks refund PROCESSED & order PARTIALLY_REFUNDED
    const rwBody = JSON.stringify({
      event_id: `evt_ref_${ref1.refund.id}`,
      type: "REFUND_STATUS_WEBHOOK",
      data: {
        refund: {
          refund_id: ref1.refund.id,
          cf_refund_id: ref1.refund.gatewayRefundId,
          order_id: multiOrd.cfOrderId,
          refund_amount: ref1.refund.amountPaise / 100,
          refund_status: "SUCCESS"
        }
      }
    });
    const rwSig = await sim.signWebhook(rwBody, Date.now());
    const rwAck = await apiCall("/v1/payments/webhooks/cashfree", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-timestamp": rwSig.timestampHeader,
        "x-webhook-signature": rwSig.signatureHeader
      },
      body: rwBody
    });
    expect(rwAck.status).toBe(200);

    // Return & refund final 3 units -> sum of partial refunds equals lineTotalPaise EXACTLY (0 paise drift)
    const ret2 = ReturnItemSchema.parse(
      await (
        await apiCall(
          "/v1/returns",
          jsonInit(
            "POST",
            {
              orderId: multiOrd.orderId,
              orderLineId: multiOrd.orderLineId,
              qty: 3,
              reasonCode: "FINAL_3"
            },
            multiOrd.custHeaders
          )
        )
      ).json()
    );
    await testEnv.MEDIA_BUCKET.put(`returns/${ret2.id}-unbox.jpg`, new Uint8Array([3, 4]));
    await apiCall(
      `/v1/admin/returns/${ret2.id}/receive-quarantine`,
      jsonInit("POST", { unboxingMediaR2Key: `returns/${ret2.id}-unbox.jpg` }, ownerHeaders)
    );
    const ref2 = IssueRefundResponseSchema.parse(
      await (
        await apiCall(
          "/v1/admin/refunds",
          jsonInit("POST", { returnId: ret2.id }, { ...ownerHeaders, "idempotency-key": "idem-owner-ref-2" })
        )
      ).json()
    );
    expect(ref1.refund.amountPaise + ref2.refund.amountPaise).toBe(
      multiOrd.lineTotalPaise
    );
    expect(ref1.refund.refundedTaxPaise + ref2.refund.refundedTaxPaise).toBe(
      multiOrd.lineTaxPaise
    );
  });

  it("proves 10-Year Longevity Standards D1 (2026 3% GST order refunded in 2029 after 5% GST hike) & D3 (archival compactor + integrity auditor cron)", async () => {
    // ---- Standard D1: Freeze 2026 order at 3% GST, mutate live config to 2029 5% GST, refund in July 2029 ----
    const t2026 = Date.UTC(2026, 11, 5);
    const t2029 = Date.UTC(2029, 6, 15, 22, 2, 0); // FY 2029-30, 22:02 UTC (03:32 IST)
    const d1Rate = await testEnv.DB_CORE.prepare(
      "SELECT id FROM metal_rate_snapshots LIMIT 1"
    ).first<{ id: string }>();

    await testEnv.DB_CORE.batch([
      testEnv.DB_CORE.prepare(
        `INSERT INTO orders (id, order_number, channel, customer_id, store_id, rate_snapshot_id, gst_invoice_number, fiscal_year, seller_gstin, place_of_supply_state_code, is_inter_state, subtotal_paise, grand_total_paise, payment_status, fulfillment_status, archive_vault_r2_key, archive_sha256, adjustments_json, created_at_ms, updated_at_ms)
         VALUES ('ord_2026_d1', 'ORD-2026-D1', 'POS', NULL, 'store_blr_flagship', ?, 'SL26999001', '2026-27', '29AABCC9250R1Z5', '29', 0, 100000, 103000, 'PAID', 'POS_HANDOVER', 'invoices/fy-2026-27/SL26999001.json', 'seed2026hash', '{}', ?, ?)`
      ).bind(d1Rate!.id, t2026, t2026),
      testEnv.DB_CORE.prepare(
        `INSERT INTO order_lines (id, order_id, product_id, variant_id, title_snapshot, hsn_code, purity, quantity, unit_gross_weight_mg, unit_less_weight_mg, unit_net_weight_mg, applied_rate_per_gram_paise, metal_base_paise, making_charge_paise, stone_charge_paise, allocated_discount_paise, taxable_amount_paise, applied_cgst_bps, applied_sgst_bps, applied_igst_bps, tax_amount_paise, line_total_paise, refunded_qty, created_at_ms)
         VALUES ('ol_2026_d1', 'ord_2026_d1', 'prod_solitaire_ring_02', 'var_aria_ring_12', 'Aria Ring 2026', '7113', '925', 1, 8000, 0, 8000, 10000, 80000, 20000, 0, 0, 100000, 150, 150, 0, 3000, 103000, 0, ?)`
      ).bind(t2026),
      testEnv.DB_CORE.prepare(
        `INSERT INTO returns (id, order_id, order_line_id, customer_id, return_channel, receiving_store_id, quantity, reason_code, unboxing_media_r2_key, quarantine_status, created_at_ms, updated_at_ms)
         VALUES ('ret_2029_d1', 'ord_2026_d1', 'ol_2026_d1', NULL, 'IN_STORE_DROP', 'store_blr_flagship', 1, 'D1_LONGEVITY_TEST', 'returns/d1.jpg', 'RETURNED_QUARANTINE', ?, ?)`
      ).bind(t2029 - 3600_000, t2029 - 1800_000),
      // Insert effective-dated 2029 5% GST schedule & higher 2029 silver bullion rate
      testEnv.DB_CORE.prepare(
        `INSERT INTO tax_rate_schedules (
           id, hsn_code, supply_kind, cgst_bps, sgst_bps, igst_bps,
           effective_from_ms, effective_until_ms, description, created_at_ms
         ) VALUES (
           'tax_2029_5pct', '7113', 'GOODS', 250, 250, 500,
           ?, NULL, 'Budget 2029 5% Silver GST', ?
         )`
      ).bind(t2029 - 86_400_000, t2029),
      testEnv.DB_CORE.prepare(
        `INSERT INTO metal_rate_snapshots (
           id, source, spot_xag_inr_paise_per_troy_oz, applied_duty_bps, applied_spread_bps,
           silver_999_paise_per_gram, silver_990_paise_per_gram, silver_925_paise_per_gram,
           is_manual_lock, effective_from_ms, valid_until_ms, created_at_ms
         ) VALUES (
           'rate_snap_2029', 'ADMIN_IBJA_LOCK', 620000, 600, 150,
           20000, 19800, 18500, 1, ?, ?, ?
         )`
      ).bind(t2029 - 86_400_000, t2029 + 30 * 86_400_000, t2029)
    ]);

    const d1Refund = await issueRefundForReturn({
      env: testEnv,
      staffId: ownerStaffId,
      staffRole: "OWNER",
      idempotencyKey: "idem-d1-2029-refund",
      input: { returnId: "ret_2029_d1", reason: "2029 return of 2026 order" },
      requestId: "req-d1-2029",
      rawIp: "127.0.0.1",
      nowMs: t2029
    });

    // Credit note is FY 2029-30 (`CN29...`), references `SL26999001`, and uses 3% tax (3000 paise), NOT 5% (5000)!
    expect(d1Refund.refund.creditNoteNumber).toMatch(/^CN29/);
    expect(d1Refund.refund.amountPaise).toBe(103000);
    expect(d1Refund.refund.refundedTaxPaise).toBe(3000);
    expect(d1Refund.refund.archiveVaultR2Key).toContain("fy-2029-30/");
    const d1Raw = await (await testEnv.ARCHIVE_VAULT.get(d1Refund.refund.archiveVaultR2Key))!.text();
    const d1Packet = CanonicalInvoicePacketSchema.parse(JSON.parse(d1Raw));
    expect(d1Packet.originalInvoiceNumber).toBe("SL26999001");
    expect(d1Packet.fiscalYear).toBe("2029-30");

    // ---- Standard D3: Archival Compactor + Nightly Integrity Auditor via Cron ----
    await testEnv.DB_OPS_AUDIT.batch([
      testEnv.DB_OPS_AUDIT.prepare(
        `INSERT INTO idempotency_keys (actor_scope, key, route, request_hash, response_status, response_body_json, status, expires_at_ms, created_at_ms)
         VALUES ('staff:old', 'old-idem-key-1', '/v1/pos/bills', 'h1', 201, '{}', 'COMPLETED', ?, ?)`
      ).bind(t2029 - 10_000, t2029 - 100_000),
      testEnv.DB_OPS_AUDIT.prepare(
        `INSERT INTO security_events (id, event_kind, severity, actor_id, ip_hash, route, request_id, details_json, created_at_ms)
         VALUES ('sec_old_18m', 'BRUTE_FORCE_LOCKOUT', 'WARN', 'actor1', NULL, '/v1/auth/staff/login', 'req_old', '{}', ?)`
      ).bind(t2026),
      testEnv.DB_OPS_AUDIT.prepare(
        `INSERT INTO payment_webhook_events (cf_event_id, event_type, cf_order_id, signature_verified, payload_sha256, processed_status, received_at_ms)
         VALUES ('evt_old_18m', 'PAYMENT_SUCCESS_WEBHOOK', 'cf_old_1', 1, 'sha_old', 'PROCESSED', ?)`
      ).bind(t2026)
    ]);

    const ctx = createExecutionContext();
    await dispatchScheduled(
      { scheduledTime: t2029, cron: "*/5 * * * *", noRetry: () => {} },
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);

    const oldIdemLeft = await testEnv.DB_OPS_AUDIT.prepare(
      "SELECT COUNT(*) AS cnt FROM idempotency_keys WHERE actor_scope = 'staff:old' AND key = 'old-idem-key-1'"
    ).first<{ cnt: number }>();
    expect(oldIdemLeft?.cnt).toBe(0);

    const oldSecLeft = await testEnv.DB_OPS_AUDIT.prepare(
      "SELECT COUNT(*) AS cnt FROM security_events WHERE id = 'sec_old_18m'"
    ).first<{ cnt: number }>();
    expect(oldSecLeft?.cnt).toBe(0);

    const oldWhLeft = await testEnv.DB_OPS_AUDIT.prepare(
      "SELECT COUNT(*) AS cnt FROM payment_webhook_events WHERE cf_event_id = 'evt_old_18m'"
    ).first<{ cnt: number }>();
    expect(oldWhLeft?.cnt).toBe(0);

    const archivedOps = await testEnv.ARCHIVE_VAULT.list({ prefix: "ops-archive/fy-2029-30/" });
    expect(archivedOps.objects.length).toBeGreaterThanOrEqual(2);

    const auditSummary = await runIntegrityAudit(testEnv, t2029);
    expect(auditSummary.ok).toBe(true);
    expect(auditSummary.auditChainValid).toBe(true);
    expect(auditSummary.gstGapCount).toBe(0);
    expect(auditSummary.coreBytes).toBeLessThan(350 * 1024 * 1024);
    expect((await verifyAuditChain(testEnv.DB_OPS_AUDIT)).valid).toBe(true);

    // ---- EXPLAIN QUERY PLAN guards ----
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT id FROM returns WHERE customer_id = ? AND id < ? ORDER BY id DESC LIMIT 20",
      ["cust_1", "ret_z"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT id FROM refunds WHERE gateway_refund_id = ? LIMIT 1",
      ["cf_ref_1"]
    );
  });
});
