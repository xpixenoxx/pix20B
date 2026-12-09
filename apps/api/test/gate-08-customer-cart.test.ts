import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  CartViewResponseSchema,
  CustomerAddressSchema,
  CustomerAuthSessionResponseSchema,
  CustomerOtpSendResponseSchema,
  CustomerProfileSchema,
  ShippingServiceabilityResponseSchema,
  WireApiErrorSchema,
  WishlistItemSchema,
  WishlistPageResponseSchema
} from "@silver/api-contracts";
import { assertIndexedQuery } from "../src/db/query-plan-guard";
import worker from "../src/index";
import type { TestEnvBindings } from "./apply-migrations";
import { applyDeterministicSeeds } from "./seed-helper";

const testEnv = env as unknown as TestEnvBindings;

function buildRotated2027KeyringJson(currentKeyringJson: string | undefined): string {
  const parsed = JSON.parse(currentKeyringJson ?? "{}") as {
    keys?: Record<string, string>;
  };
  return JSON.stringify({
    activeKid: "k2027_01",
    keys: {
      k2027_01:
        "99887766554433221100ffeeddccbbaa99887766554433221100ffeeddccbbaa",
      ...(parsed.keys ?? {})
    }
  });
}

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
  body: unknown,
  headers: Record<string, string> = {}
): RequestInit {
  return {
    method,
    headers: {
      "content-type": "application/json",
      ...headers
    },
    body: JSON.stringify(body)
  };
}

async function authenticateCustomerViaOtp(args: {
  readonly phone: string;
  readonly fullName?: string;
  readonly email?: string;
  readonly password?: string;
  readonly cookieHeader?: string;
  readonly envOverride?: TestEnvBindings;
}) {
  const activeEnv = args.envOverride ?? testEnv;
  const sendRes = await apiCall(
    "/v1/auth/customer/otp/send",
    jsonInit("POST", { phone: args.phone }),
    activeEnv
  );
  expect(sendRes.status).toBe(200);
  const sendBody = CustomerOtpSendResponseSchema.parse(await sendRes.json());
  expect(sendBody.devOtpCode).toMatch(/^\d{6}$/);

  const verifyHeaders: Record<string, string> = {};
  if (args.cookieHeader) {
    verifyHeaders["cookie"] = args.cookieHeader;
  }

  const verifyRes = await apiCall(
    "/v1/auth/customer/otp/verify",
    jsonInit(
      "POST",
      {
        phone: args.phone,
        challengeId: sendBody.challengeId,
        otpCode: sendBody.devOtpCode,
        ...(args.fullName ? { fullName: args.fullName } : {}),
        ...(args.email ? { email: args.email } : {}),
        ...(args.password ? { password: args.password } : {})
      },
      verifyHeaders
    ),
    activeEnv
  );
  expect(verifyRes.status).toBe(200);
  return CustomerAuthSessionResponseSchema.parse(await verifyRes.json());
}

describe("GATE-08 — Customer Auth, kid-Encrypted PII, Atomic Guest-Cart Merge & Local 19k PIN Serviceability (real workerd)", () => {
  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);
  });

  it("encrypts customer PII & addresses at rest with kid-tagged AES-256-GCM (enc_v1:k2026_01:...) and enqueues encrypted SMS_DLT OTP outbox rows", async () => {
    const priyaSession = await authenticateCustomerViaOtp({
      phone: "9876543210",
      fullName: "Priya Sharma",
      email: "priya@silverstore.in",
      password: "PriyaSilver#2026!"
    });

    expect(priyaSession.isNewCustomer).toBe(true);
    expect(priyaSession.customer.phone).toBe("+919876543210");
    expect(priyaSession.customer.fullName).toBe("Priya Sharma");
    expect(priyaSession.customer.email).toBe("priya@silverstore.in");

    // Verify transactional notification_outbox in DB_OPS_AUDIT stores encrypted recipient & payload
    const outboxRow = await testEnv.DB_OPS_AUDIT.prepare(
      "SELECT channel, template_code, recipient_enc, payload_json_enc, status FROM notification_outbox ORDER BY created_at_ms DESC LIMIT 1"
    ).first<{
      channel: string;
      template_code: string;
      recipient_enc: string;
      payload_json_enc: string;
      status: string;
    }>();
    expect(outboxRow?.channel).toBe("SMS_DLT");
    expect(outboxRow?.template_code).toBe("CUSTOMER_LOGIN_OTP");
    expect(outboxRow?.recipient_enc.startsWith("enc_v1:k2026_01:")).toBe(true);
    expect(outboxRow?.recipient_enc).not.toContain("9876543210");
    expect(outboxRow?.payload_json_enc.startsWith("enc_v1:k2026_01:")).toBe(true);

    // Update profile with PAN (Rule 114B readiness) -> PAN masked on wire, encrypted in D1
    const patchRes = await apiCall(
      "/v1/customers/me",
      jsonInit(
        "PATCH",
        { pan: "ABCDE1234F" },
        { authorization: `Bearer ${priyaSession.accessToken}` }
      )
    );
    expect(patchRes.status).toBe(200);
    const updatedProfile = CustomerProfileSchema.parse(await patchRes.json());
    expect(updatedProfile.hasPan).toBe(true);
    expect(updatedProfile.maskedPan).toBe("ABCDE****F");

    // Create encrypted shipping address
    const addrRes = await apiCall(
      "/v1/customers/me/addresses",
      jsonInit(
        "POST",
        {
          label: "Home Vault",
          recipientName: "Priya Sharma",
          recipientPhone: "9876543210",
          line1: "14th Main, Jayanagar 4th Block",
          landmark: "Near Madhavan Park",
          pincode: "560011"
        },
        { authorization: `Bearer ${priyaSession.accessToken}` }
      )
    );
    expect(addrRes.status).toBe(201);
    const addrDto = CustomerAddressSchema.parse(await addrRes.json());
    expect(addrDto.city).toBe("Bengaluru");
    expect(addrDto.stateCode).toBe("29");
    expect(addrDto.isDefault).toBe(true);

    // Inspect raw D1 SQLite rows directly -> zero plaintext PII stored at rest!
    const rawCustomer = await testEnv.DB_CORE.prepare(
      "SELECT phone_hash, email_hash, phone_enc, email_enc, full_name_enc, pan_enc FROM customers WHERE id = ?"
    )
      .bind(priyaSession.customer.id)
      .first<{
        phone_hash: string;
        email_hash: string;
        phone_enc: string;
        email_enc: string;
        full_name_enc: string;
        pan_enc: string;
      }>();

    expect(rawCustomer?.phone_hash.startsWith("k2026_01.")).toBe(true);
    expect(rawCustomer?.email_hash.startsWith("k2026_01.")).toBe(true);
    expect(rawCustomer?.phone_enc.startsWith("enc_v1:k2026_01:")).toBe(true);
    expect(rawCustomer?.email_enc.startsWith("enc_v1:k2026_01:")).toBe(true);
    expect(rawCustomer?.full_name_enc.startsWith("enc_v1:k2026_01:")).toBe(true);
    expect(rawCustomer?.pan_enc.startsWith("enc_v1:k2026_01:")).toBe(true);
    expect(JSON.stringify(rawCustomer)).not.toContain("9876543210");
    expect(JSON.stringify(rawCustomer)).not.toContain("Priya");
    expect(JSON.stringify(rawCustomer)).not.toContain("ABCDE1234F");

    const rawAddr = await testEnv.DB_CORE.prepare(
      "SELECT address_payload_enc FROM customer_addresses WHERE id = ?"
    )
      .bind(addrDto.id)
      .first<{ address_payload_enc: string }>();
    expect(rawAddr?.address_payload_enc.startsWith("enc_v1:k2026_01:")).toBe(
      true
    );
    expect(rawAddr?.address_payload_enc).not.toContain("Jayanagar");
  });

  it("atomically merges 2 guest rings + 1 hallmarked necklace into authenticated customer cart on OTP verify with zero lost items", async () => {
    // 1. Anonymous visitor adds 2 Aria 925 Silver Rings
    const addRingRes = await apiCall(
      "/v1/cart/items",
      jsonInit("POST", {
        variantId: "var_aria_ring_12",
        quantity: 2,
        giftWrap: true
      })
    );
    expect(addRingRes.status).toBe(200);
    const guestToken = addRingRes.headers.get("x-guest-cart-token");
    expect(guestToken).toBeTruthy();
    const guestCookie = `guest_cart_token=${guestToken!}`;

    // 2. Same anonymous visitor adds 1 barcoded hallmarked necklace + sets Mumbai PIN 400001 & FESTIVE925 coupon
    const addPieceRes = await apiCall(
      "/v1/cart/items",
      jsonInit(
        "POST",
        {
          variantId: "var_nakshi_std",
          pieceId: "piece_925_000101",
          quantity: 1
        },
        { cookie: guestCookie }
      )
    );
    expect(addPieceRes.status).toBe(200);

    const metaRes = await apiCall(
      "/v1/cart",
      jsonInit(
        "PATCH",
        { pincode: "400001", couponCode: "FESTIVE925" },
        { cookie: guestCookie }
      )
    );
    expect(metaRes.status).toBe(200);
    const guestCartBefore = CartViewResponseSchema.parse(await metaRes.json());
    expect(guestCartBefore.totalQuantity).toBe(3);
    expect(guestCartBefore.quote?.isInterState).toBe(true);
    expect(guestCartBefore.quote?.promotion?.applied).toBe(true);

    // 3. Mobile shopper verifies OTP while preserving `guest_cart_token` cookie -> atomic merge!
    const mergedSession = await authenticateCustomerViaOtp({
      phone: "9888777666",
      fullName: "Ananya Iyer",
      cookieHeader: guestCookie
    });
    expect(mergedSession.cartMerge.merged).toBe(true);
    expect(mergedSession.cartMerge.mergedItemCount).toBe(3);
    expect(mergedSession.cartMerge.cartId).toBeTruthy();

    // 4. Authenticated customer fetches `/v1/cart` -> all 3 items, Mumbai PIN, and FESTIVE925 discount intact!
    const custCartRes = await apiCall("/v1/cart", {
      method: "GET",
      headers: { authorization: `Bearer ${mergedSession.accessToken}` }
    });
    expect(custCartRes.status).toBe(200);
    const custCart = CartViewResponseSchema.parse(await custCartRes.json());
    expect(custCart.ownerKind).toBe("CUSTOMER");
    expect(custCart.totalQuantity).toBe(3);
    expect(custCart.items).toHaveLength(2);
    expect(custCart.pincode).toBe("400001");
    expect(custCart.couponCode).toBe("FESTIVE925");
    expect(custCart.quote?.igstTotal.amountMinor).toBeGreaterThan(0);

    // 5. Guest cart row in D1 is permanently marked MERGED
    const guestRow = await testEnv.DB_CORE.prepare(
      "SELECT status FROM carts WHERE id = ?"
    )
      .bind(guestCartBefore.id)
      .first<{ status: string }>();
    expect(guestRow?.status).toBe("MERGED");
  });

  it("Standard B4 & B1: enforces SQL-level Anti-IDOR (cust_rahul gets 404 on cust_priya cart, items & addresses) and 403 ACTOR_MISMATCH on Admin/POS", async () => {
    const priyaLogin = await apiCall(
      "/v1/auth/customer/password/login",
      jsonInit("POST", {
        identifier: "priya@silverstore.in",
        password: "PriyaSilver#2026!"
      })
    );
    expect(priyaLogin.status).toBe(200);
    const priya = CustomerAuthSessionResponseSchema.parse(
      await priyaLogin.json()
    );

    // Priya adds an item to her cart and fetches her address
    const priyaCartRes = await apiCall(
      "/v1/cart/items",
      jsonInit(
        "POST",
        { variantId: "var_aria_ring_12", quantity: 1 },
        { authorization: `Bearer ${priya.accessToken}` }
      )
    );
    const priyaCart = CartViewResponseSchema.parse(await priyaCartRes.json());
    const priyaCartId = priyaCart.id!;
    const priyaItemId = priyaCart.items[0]!.id;

    const priyaAddrsRes = await apiCall("/v1/customers/me/addresses", {
      method: "GET",
      headers: { authorization: `Bearer ${priya.accessToken}` }
    });
    const priyaAddrId = (
      (await priyaAddrsRes.json()) as { items: Array<{ id: string }> }
    ).items[0]!.id;

    // Authenticate Rahul as a separate customer
    const rahul = await authenticateCustomerViaOtp({
      phone: "9777666555",
      fullName: "Rahul Verma"
    });
    const rahulHeaders = { authorization: `Bearer ${rahul.accessToken}` };

    // Rahul attempts IDOR against Priya's cart, cart item, and address -> ALL return 404 NOT_FOUND
    const idorCart = await apiCall(`/v1/carts/${priyaCartId}`, {
      method: "GET",
      headers: rahulHeaders
    });
    expect(idorCart.status).toBe(404);
    expect(WireApiErrorSchema.parse(await idorCart.json()).error.code).toBe(
      "NOT_FOUND"
    );

    const idorPatchItem = await apiCall(
      `/v1/cart/items/${priyaItemId}`,
      jsonInit("PATCH", { quantity: 5 }, rahulHeaders)
    );
    expect(idorPatchItem.status).toBe(404);

    const idorDelItem = await apiCall(`/v1/cart/items/${priyaItemId}`, {
      method: "DELETE",
      headers: rahulHeaders
    });
    expect(idorDelItem.status).toBe(404);

    const idorGetAddr = await apiCall(
      `/v1/customers/me/addresses/${priyaAddrId}`,
      { method: "GET", headers: rahulHeaders }
    );
    expect(idorGetAddr.status).toBe(404);

    const idorPatchAddr = await apiCall(
      `/v1/customers/me/addresses/${priyaAddrId}`,
      jsonInit("PATCH", { label: "Hacked" }, rahulHeaders)
    );
    expect(idorPatchAddr.status).toBe(404);

    const idorDelAddr = await apiCall(
      `/v1/customers/me/addresses/${priyaAddrId}`,
      { method: "DELETE", headers: rahulHeaders }
    );
    expect(idorDelAddr.status).toBe(404);

    // Standard B1: Customer JWT rejected with 403 ACTOR_MISMATCH on Admin and POS surfaces
    const adminAttempt = await apiCall("/v1/admin/stores", {
      method: "GET",
      headers: rahulHeaders
    });
    expect(adminAttempt.status).toBe(403);
    expect(
      WireApiErrorSchema.parse(await adminAttempt.json()).error.code
    ).toBe("ACTOR_MISMATCH");
  });

  it("Standards B2, B3 & B5: blocks price/quantity/oversized payload tampering, locks out after 5 bad OTPs, and detects customer refresh-token reuse", async () => {
    // Standard B5: Injected priceMinor, negative quantity, excessive quantity -> 400 VALIDATION_ERROR
    const tamperPrice = await apiCall(
      "/v1/cart/items",
      jsonInit("POST", {
        variantId: "var_aria_ring_12",
        quantity: 1,
        priceMinor: 100
      })
    );
    expect(tamperPrice.status).toBe(400);
    expect(
      WireApiErrorSchema.parse(await tamperPrice.json()).error.code
    ).toBe("VALIDATION_ERROR");

    const tamperNeg = await apiCall(
      "/v1/cart/items",
      jsonInit("POST", { variantId: "var_aria_ring_12", quantity: -5 })
    );
    expect(tamperNeg.status).toBe(400);

    // > 64 KB JSON body -> 413 PAYLOAD_TOO_LARGE
    const hugeBody = JSON.stringify({
      variantId: "var_aria_ring_12",
      engravingText: "A".repeat(80_000)
    });
    const oversizedRes = await apiCall("/v1/cart/items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: hugeBody
    });
    expect(oversizedRes.status).toBe(413);
    expect(
      WireApiErrorSchema.parse(await oversizedRes.json()).error.code
    ).toBe("PAYLOAD_TOO_LARGE");

    // Standard B3: 5 wrong OTP attempts -> locked; 6th attempt even with real OTP -> 429 TOO_MANY_ATTEMPTS
    const brutePhone = "9111222333";
    const sendOtp = await apiCall(
      "/v1/auth/customer/otp/send",
      jsonInit("POST", { phone: brutePhone })
    );
    const { challengeId, devOtpCode } = CustomerOtpSendResponseSchema.parse(
      await sendOtp.json()
    );
    const wrongOtp = devOtpCode === "000000" ? "999999" : "000000";

    for (let attempt = 1; attempt <= 4; attempt++) {
      const bad = await apiCall(
        "/v1/auth/customer/otp/verify",
        jsonInit("POST", {
          phone: brutePhone,
          challengeId,
          otpCode: wrongOtp
        })
      );
      expect(bad.status).toBe(401);
    }

    // 5th bad attempt triggers lockout -> 429
    const fifth = await apiCall(
      "/v1/auth/customer/otp/verify",
      jsonInit("POST", {
        phone: brutePhone,
        challengeId,
        otpCode: wrongOtp
      })
    );
    expect(fifth.status).toBe(429);
    expect(fifth.headers.get("retry-after")).toBeTruthy();

    // 6th attempt WITH THE CORRECT OTP still returns 429 TOO_MANY_ATTEMPTS!
    const sixth = await apiCall(
      "/v1/auth/customer/otp/verify",
      jsonInit("POST", {
        phone: brutePhone,
        challengeId,
        otpCode: devOtpCode
      })
    );
    expect(sixth.status).toBe(429);
    expect(WireApiErrorSchema.parse(await sixth.json()).error.code).toBe(
      "TOO_MANY_ATTEMPTS"
    );

    // Standard B2: Customer Refresh-Token Family Reuse Detection
    const victim = await authenticateCustomerViaOtp({ phone: "9666555444" });
    const rot1Res = await apiCall(
      "/v1/auth/customer/refresh",
      jsonInit("POST", { refreshToken: victim.refreshToken })
    );
    expect(rot1Res.status).toBe(200);
    const rot1 = CustomerAuthSessionResponseSchema.parse(await rot1Res.json());

    // Replay old refreshToken #1 -> 401 SESSION_COMPROMISED & revokes rot1.refreshToken too!
    const replayRes = await apiCall(
      "/v1/auth/customer/refresh",
      jsonInit("POST", { refreshToken: victim.refreshToken })
    );
    expect(replayRes.status).toBe(401);
    expect(WireApiErrorSchema.parse(await replayRes.json()).error.code).toBe(
      "SESSION_COMPROMISED"
    );

    const afterCompromiseRes = await apiCall(
      "/v1/auth/customer/refresh",
      jsonInit("POST", { refreshToken: rot1.refreshToken })
    );
    expect(afterCompromiseRes.status).toBe(401);
  });

  it("Standard D2 (10-Year Key Rotation): rotating activeKid k2026_01 -> k2027_01 decrypts existing customer seamlessly and lazily re-encrypts PII to k2027_01", async () => {
    const env2027: TestEnvBindings = {
      ...testEnv,
      KEYRING_JSON: buildRotated2027KeyringJson(testEnv.KEYRING_JSON)
    };

    // Priya (created under k2026_01) logs in with password under k2027_01 -> zero downtime + lazy re-encryption!
    const loginRes = await apiCall(
      "/v1/auth/customer/password/login",
      jsonInit("POST", {
        identifier: "9876543210",
        password: "PriyaSilver#2026!"
      }),
      env2027
    );
    expect(loginRes.status).toBe(200);
    const session2027 = CustomerAuthSessionResponseSchema.parse(
      await loginRes.json()
    );
    expect(session2027.customer.fullName).toBe("Priya Sharma");
    expect(session2027.customer.maskedPan).toBe("ABCDE****F");

    // Verify Priya's customer columns were lazily re-encrypted to k2027_01!
    const migratedRow = await testEnv.DB_CORE.prepare(
      "SELECT phone_hash, phone_enc, full_name_enc, pan_enc FROM customers WHERE id = ?"
    )
      .bind(session2027.customer.id)
      .first<{
        phone_hash: string;
        phone_enc: string;
        full_name_enc: string;
        pan_enc: string;
      }>();
    expect(migratedRow?.phone_hash.startsWith("k2027_01.")).toBe(true);
    expect(migratedRow?.phone_enc.startsWith("enc_v1:k2027_01:")).toBe(true);
    expect(migratedRow?.full_name_enc.startsWith("enc_v1:k2027_01:")).toBe(
      true
    );
    expect(migratedRow?.pan_enc.startsWith("enc_v1:k2027_01:")).toBe(true);

    // Priya's existing k2026_01 address still decrypts seamlessly under k2027_01
    const addrListRes = await apiCall(
      "/v1/customers/me/addresses",
      {
        method: "GET",
        headers: { authorization: `Bearer ${session2027.accessToken}` }
      },
      env2027
    );
    expect(addrListRes.status).toBe(200);

    // New customer created in 2027 encrypts directly with k2027_01
    const new2027 = await authenticateCustomerViaOtp({
      phone: "9555444333",
      fullName: "Vikram Nair",
      envOverride: env2027
    });
    const newRow = await testEnv.DB_CORE.prepare(
      "SELECT phone_enc FROM customers WHERE id = ?"
    )
      .bind(new2027.customer.id)
      .first<{ phone_enc: string }>();
    expect(newRow?.phone_enc.startsWith("enc_v1:k2027_01:")).toBe(true);
  });

  it("serves local D1 pincode serviceability with meta.rows_read === 1, blocks COD > ₹2,500 or high-RTO, paginates wishlist via keyset cursor, and passes EXPLAIN QUERY PLAN", async () => {
    // 1. Bengaluru 560001 with ₹1,500 cart -> serviceable, COD allowed, meta.rows_read === 1
    const t0 = performance.now();
    const blrLowRes = await apiCall(
      "/v1/shipping/serviceability?pincode=560001&cartValueMinor=150000"
    );
    const elapsedMs = performance.now() - t0;
    expect(blrLowRes.status).toBe(200);
    expect(blrLowRes.headers.get("x-d1-rows-read")).toBe("1");
    expect(elapsedMs).toBeLessThan(15);
    const blrLow = ShippingServiceabilityResponseSchema.parse(
      await blrLowRes.json()
    );
    expect(blrLow.serviceable).toBe(true);
    expect(blrLow.codAvailable).toBe(true);
    expect(blrLow.codBlockedReason).toBeNull();
    expect(blrLow.recommendedCarrierTier).toBe("BLUEDART_DIRECT");
    expect(blrLow.etaMinDays).toBe(1);
    expect(blrLow.etaMaxDays).toBe(2);

    // 2. Cart value > ₹2,500 (250,001 paise) -> COD disabled!
    const blrOverCodRes = await apiCall(
      "/v1/shipping/serviceability?pincode=560001&cartValueMinor=250001"
    );
    expect(blrOverCodRes.headers.get("x-d1-rows-read")).toBe("1");
    const blrOverCod = ShippingServiceabilityResponseSchema.parse(
      await blrOverCodRes.json()
    );
    expect(blrOverCod.codAvailable).toBe(false);
    expect(blrOverCod.codBlockedReason).toBe("ORDER_VALUE_EXCEEDS_COD_LIMIT");

    // 3. Value-tier routing: ₹6,000 -> BVC_ESHIP; ₹18,000 -> SEQUEL247
    const bvcRes = await apiCall(
      "/v1/shipping/serviceability?pincode=560001&cartValueMinor=600000"
    );
    expect(
      ShippingServiceabilityResponseSchema.parse(await bvcRes.json())
        .recommendedCarrierTier
    ).toBe("BVC_ESHIP");

    const sequelRes = await apiCall(
      "/v1/shipping/serviceability?pincode=560001&cartValueMinor=1800000"
    );
    expect(
      ShippingServiceabilityResponseSchema.parse(await sequelRes.json())
        .recommendedCarrierTier
    ).toBe("SEQUEL247");

    // 4. High-RTO PIN 800001 (Patna) -> COD blocked even at ₹1,000!
    const patnaRes = await apiCall(
      "/v1/shipping/serviceability?pincode=800001&cartValueMinor=100000"
    );
    expect(patnaRes.headers.get("x-d1-rows-read")).toBe("1");
    const patna = ShippingServiceabilityResponseSchema.parse(
      await patnaRes.json()
    );
    expect(patna.serviceable).toBe(true);
    expect(patna.codAvailable).toBe(false);
    expect(patna.codBlockedReason).toBe("HIGH_RTO_PINCODE");

    // 5. Unserviceable PIN 744301 -> serviceable: false
    const nicobarRes = await apiCall(
      "/v1/shipping/serviceability?pincode=744301&cartValueMinor=100000"
    );
    const nicobar = ShippingServiceabilityResponseSchema.parse(
      await nicobarRes.json()
    );
    expect(nicobar.serviceable).toBe(false);
    expect(nicobar.codAvailable).toBe(false);
    expect(nicobar.codBlockedReason).toBe("NOT_SERVICEABLE");

    // 6. Customer Keyset-Paginated Wishlist
    const shopper = await authenticateCustomerViaOtp({ phone: "9444333222" });
    const authHeaders = { authorization: `Bearer ${shopper.accessToken}` };

    const wl1 = await apiCall(
      "/v1/customers/me/wishlist",
      jsonInit("POST", { productId: "prod_nakshi_necklace_01" }, authHeaders)
    );
    expect(wl1.status).toBe(200);
    WishlistItemSchema.parse(await wl1.json());

    const wl2 = await apiCall(
      "/v1/customers/me/wishlist",
      jsonInit("POST", { productId: "prod_solitaire_ring_02" }, authHeaders)
    );
    expect(wl2.status).toBe(200);

    const page1Res = await apiCall("/v1/customers/me/wishlist?limit=1", {
      method: "GET",
      headers: authHeaders
    });
    expect(page1Res.status).toBe(200);
    const page1 = WishlistPageResponseSchema.parse(await page1Res.json());
    expect(page1.items).toHaveLength(1);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    const page2Res = await apiCall(
      `/v1/customers/me/wishlist?limit=1&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      { method: "GET", headers: authHeaders }
    );
    expect(page2Res.status).toBe(200);
    const page2 = WishlistPageResponseSchema.parse(await page2Res.json());
    expect(page2.items).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect(page2.items[0]?.productId).not.toBe(page1.items[0]?.productId);

    const delWl = await apiCall(
      "/v1/customers/me/wishlist/prod_solitaire_ring_02",
      { method: "DELETE", headers: authHeaders }
    );
    expect(delWl.status).toBe(200);

    // 7. EXPLAIN QUERY PLAN assertions — zero full-table SCAN across all GATE-08 queries!
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM serviceable_pincodes WHERE pincode = ? LIMIT 1",
      ["560001"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM customers WHERE phone_hash IN (?, ?) LIMIT 1",
      ["k2027_01.a", "k2026_01.b"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM customer_addresses WHERE id = ? AND customer_id = ? LIMIT 1",
      ["addr_1", "cust_1"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM carts WHERE id = ? AND customer_id = ? LIMIT 1",
      ["cart_1", "cust_1"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM cart_items WHERE cart_id = ? ORDER BY created_at_ms ASC",
      ["cart_1"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      `SELECT w.id, w.created_at_ms, p.title
       FROM wishlist_items w
       INNER JOIN products p ON w.product_id = p.id
       WHERE w.customer_id = ? AND p.status = 'ACTIVE' AND (w.created_at_ms, w.id) < (?, ?)
       ORDER BY w.created_at_ms DESC, w.id DESC
       LIMIT 25`,
      ["cust_1", 1_800_000_000_000, "wl_zzzz"]
    );
  });
});
