import type {
  CartAddItemRequest,
  CartUpdateItemRequest,
  CartUpdateMetaRequest,
  CartViewResponse,
  CustomerCartMergeSummary,
  PricingQuoteResponse
} from "@silver/api-contracts";
import type { WorkerBindings } from "../../bindings";
import type { CoreDb } from "../../db/core-client";
import { sha256Hex } from "../../lib/audit-chain";
import {
  loadKeyring,
  signHmac,
  verifyHmac,
  type ParsedKeyring
} from "../../lib/crypto-keyring";
import { AppError } from "../../lib/errors";
import {
  computeQuote,
  type PromotionInput,
  type TaxRateBps
} from "../pricing/engine";
import {
  buildAdjustments,
  mapQuoteLine,
  mapRateSnapshot,
  toMoney
} from "../pricing/mapper";
import {
  getActiveRateSnapshot,
  getComplianceConfig,
  getLatestRateSnapshot,
  getPincode,
  getPromotionByCode,
  getRateSnapshotById,
  getTaxSchedule
} from "../pricing/repository";
import { mapCartView, mapEmptyCartView } from "./mapper";
import {
  findActiveVariantForCart,
  findAvailableOnlinePiece,
  findCartByCustomerId,
  findCartByGuestTokenHash,
  findCartByIdForCustomer,
  findCartByIdForGuest,
  findCartItemByIdInCart,
  getOnlineAvailableSkuQty,
  listHydratedCartLines,
  listRawCartItems,
  type CartItemRow,
  type CartRow,
  type HydratedCartLineRow
} from "./repository";

const MAX_LINE_QTY = 50;

export type CartActor =
  | { readonly kind: "CUSTOMER"; readonly customerId: string }
  | {
      readonly kind: "GUEST";
      readonly guestToken: string | null;
      readonly guestTokenHash: string | null;
    };

export async function hashGuestCartTokenId(tokenId: string): Promise<string> {
  return sha256Hex(`silver:guest-cart:v1:${tokenId}`);
}

/**
 * Issues a `kid`-tagged HMAC-signed guest cart token (`gct_<uuid>~<kid>.<sig>`).
 */
export async function issueSignedGuestCartToken(
  keyring: ParsedKeyring
): Promise<{ rawToken: string; tokenId: string; tokenHash: string }> {
  const tokenId = `gct_${crypto.randomUUID()}`;
  const sig = await signHmac(keyring, `guest-cart:${tokenId}`);
  const rawToken = `${tokenId}~${sig}`;
  const tokenHash = await hashGuestCartTokenId(tokenId);
  return { rawToken, tokenId, tokenHash };
}

export async function verifySignedGuestCartToken(
  keyring: ParsedKeyring,
  rawToken: string
): Promise<{ tokenId: string; tokenHash: string }> {
  const tildeIdx = rawToken.indexOf("~");
  if (tildeIdx <= 0) {
    throw new AppError(401, "UNAUTHORIZED", "Malformed guest cart token");
  }
  const tokenId = rawToken.slice(0, tildeIdx);
  const sig = rawToken.slice(tildeIdx + 1);
  if (!tokenId.startsWith("gct_")) {
    throw new AppError(401, "UNAUTHORIZED", "Invalid guest cart token prefix");
  }
  const valid = await verifyHmac(keyring, `guest-cart:${tokenId}`, sig);
  if (!valid) {
    throw new AppError(
      401,
      "UNAUTHORIZED",
      "Invalid guest cart token signature"
    );
  }
  const tokenHash = await hashGuestCartTokenId(tokenId);
  return { tokenId, tokenHash };
}

async function computeCartLiveQuote(args: {
  readonly db: CoreDb;
  readonly cart: CartRow;
  readonly lines: readonly HydratedCartLineRow[];
  readonly nowMs: number;
}): Promise<{
  quote: PricingQuoteResponse | null;
  rateSnapshotExpired: boolean;
}> {
  if (args.lines.length === 0) {
    return { quote: null, rateSnapshotExpired: false };
  }

  let rateSnapshotExpired = false;
  if (args.cart.rateSnapshotId) {
    const bound = await getRateSnapshotById(args.db, args.cart.rateSnapshotId);
    if (
      !bound ||
      bound.effectiveFromMs > args.nowMs ||
      bound.validUntilMs <= args.nowMs
    ) {
      rateSnapshotExpired = true;
    }
  }

  const snapshot =
    (await getActiveRateSnapshot(args.db, args.nowMs)) ??
    (await getLatestRateSnapshot(args.db));
  const config = await getComplianceConfig(args.db);
  if (!snapshot || !config) {
    return { quote: null, rateSnapshotExpired };
  }

  let placeOfSupplyStateCode = config.defaultSellerStateCode;
  if (args.cart.pincode) {
    const pin = await getPincode(args.db, args.cart.pincode);
    if (pin && pin.isServiceable === 1) {
      placeOfSupplyStateCode = pin.stateCode;
    }
  }
  const isInterState = placeOfSupplyStateCode !== config.defaultSellerStateCode;

  const hsnCodes = [...new Set(args.lines.map((l) => l.hsnCode))];
  const taxByHsn = new Map<string, TaxRateBps>();
  for (const hsn of hsnCodes) {
    const sched = await getTaxSchedule(args.db, hsn, args.nowMs);
    if (!sched) {
      return { quote: null, rateSnapshotExpired };
    }
    taxByHsn.set(hsn, {
      cgstBps: sched.cgstBps,
      sgstBps: sched.sgstBps,
      igstBps: sched.igstBps
    });
  }

  let promotionInput: PromotionInput | null = null;
  let promotionOutcome: PricingQuoteResponse["promotion"] = null;
  if (args.cart.couponCode) {
    const code = args.cart.couponCode.trim().toUpperCase();
    const promo = await getPromotionByCode(args.db, code);
    if (!promo) {
      promotionOutcome = { code, applied: false, reason: "NOT_FOUND" };
    } else if (promo.isActive !== 1) {
      promotionOutcome = { code, applied: false, reason: "INACTIVE" };
    } else if (args.nowMs < promo.startsAtMs) {
      promotionOutcome = { code, applied: false, reason: "NOT_STARTED" };
    } else if (promo.endsAtMs !== null && args.nowMs >= promo.endsAtMs) {
      promotionOutcome = { code, applied: false, reason: "EXPIRED" };
    } else if (
      promo.usageLimitTotal !== null &&
      promo.usageCount >= promo.usageLimitTotal
    ) {
      promotionOutcome = {
        code,
        applied: false,
        reason: "USAGE_LIMIT_REACHED"
      };
    } else {
      promotionInput = {
        code: promo.code,
        discountKind: promo.discountKind,
        discountValue: promo.discountValue,
        minOrderPaise: promo.minOrderPaise,
        maxDiscountPaise: promo.maxDiscountPaise
      };
    }
  }

  const engineLines = args.lines.map((row) => ({
    variantId: row.variantId,
    title: row.productTitle,
    purity: row.purity,
    hsnCode: row.hsnCode,
    quantity: row.quantity,
    grossWeightMg: row.pieceGrossMg ?? row.variantGrossMg,
    lessWeightMg: row.pieceLessMg ?? row.variantLessMg,
    netWeightMg: row.pieceNetMg ?? row.variantNetMg,
    makingChargeMode: row.makingChargeMode,
    makingChargeValue: row.makingChargeValue,
    makingChargeOverridePaise: row.makingChargeOverridePaise,
    stoneChargePaise: row.stoneChargePaise
  }));

  const result = computeQuote({
    lines: engineLines,
    ratePerGramByPurity: {
      "999": snapshot.silver999PaisePerGram,
      "990": snapshot.silver990PaisePerGram,
      "925": snapshot.silver925PaisePerGram
    },
    taxByHsn,
    isInterState,
    promotion: promotionInput,
    panThresholdPaise: config.panThresholdPaise,
    maxCashTenderPaise: config.maxCashTenderPaise
  });

  if (promotionInput) {
    promotionOutcome = result.promotionApplied
      ? { code: promotionInput.code, applied: true }
      : {
          code: promotionInput.code,
          applied: false,
          ...(result.promotionReason ? { reason: result.promotionReason } : {})
        };
  }

  const quote: PricingQuoteResponse = {
    rateSnapshot: mapRateSnapshot(snapshot),
    lines: result.lines.map((line, index) => {
      const src = engineLines[index];
      if (!src) {
        throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
      }
      return mapQuoteLine(line, src);
    }),
    adjustments: buildAdjustments(
      result,
      isInterState,
      promotionInput?.code ?? null
    ),
    promotion: promotionOutcome,
    placeOfSupplyStateCode,
    isInterState,
    subtotal: toMoney(result.subtotalPaise),
    discountTotal: toMoney(result.discountTotalPaise),
    shippingFee: toMoney(0),
    cgstTotal: toMoney(result.cgstTotalPaise),
    sgstTotal: toMoney(result.sgstTotalPaise),
    igstTotal: toMoney(result.igstTotalPaise),
    grandTotal: toMoney(result.grandTotalPaise),
    compliance: {
      kycPanRequired: result.kycPanRequired,
      cashTenderAllowed: result.cashTenderAllowed,
      maxCashTender: toMoney(config.maxCashTenderPaise)
    }
  };

  return { quote, rateSnapshotExpired };
}

async function buildHydratedCartResponse(args: {
  readonly db: CoreDb;
  readonly cart: CartRow;
  readonly ownerKind: "GUEST" | "CUSTOMER";
  readonly guestCartToken: string | null;
  readonly nowMs: number;
}): Promise<CartViewResponse> {
  if (args.cart.status !== "ACTIVE") {
    return mapEmptyCartView({
      ownerKind: args.ownerKind,
      guestCartToken: args.guestCartToken,
      nowMs: args.nowMs
    });
  }
  const lines = await listHydratedCartLines(args.db, args.cart.id);
  const { quote, rateSnapshotExpired } = await computeCartLiveQuote({
    db: args.db,
    cart: args.cart,
    lines,
    nowMs: args.nowMs
  });

  return mapCartView({
    cart: args.cart,
    ownerKind: args.ownerKind,
    guestCartToken: args.guestCartToken,
    lines,
    rateSnapshotExpired,
    quote
  });
}

async function ensureWritableCart(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly actor: CartActor;
  readonly nowMs: number;
}): Promise<{
  cart: CartRow;
  ownerKind: "GUEST" | "CUSTOMER";
  guestCartToken: string | null;
  issuedNewGuestToken: boolean;
}> {
  const activeRate = await getActiveRateSnapshot(args.db, args.nowMs);
  const rateSnapshotId = activeRate?.id ?? null;

  if (args.actor.kind === "CUSTOMER") {
    const existing = await findCartByCustomerId(args.db, args.actor.customerId);
    if (existing) {
      if (existing.status !== "ACTIVE") {
        await args.env.DB_CORE.batch([
          args.env.DB_CORE.prepare(
            "DELETE FROM cart_items WHERE cart_id = ?"
          ).bind(existing.id),
          args.env.DB_CORE.prepare(
            `UPDATE carts
             SET status = 'ACTIVE', rate_snapshot_id = ?, coupon_code = NULL, updated_at_ms = ?
             WHERE id = ?`
          ).bind(rateSnapshotId, args.nowMs, existing.id)
        ]);
        const refreshed = await findCartByCustomerId(
          args.db,
          args.actor.customerId
        );
        if (!refreshed) {
          throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
        }
        return {
          cart: refreshed,
          ownerKind: "CUSTOMER",
          guestCartToken: null,
          issuedNewGuestToken: false
        };
      }
      return {
        cart: existing,
        ownerKind: "CUSTOMER",
        guestCartToken: null,
        issuedNewGuestToken: false
      };
    }

    const cartId = `cart_${crypto.randomUUID()}`;
    await args.env.DB_CORE.prepare(
      `INSERT INTO carts (
        id, customer_id, guest_token_hash, rate_snapshot_id,
        coupon_code, pincode, status, created_at_ms, updated_at_ms
      ) VALUES (?, ?, NULL, ?, NULL, NULL, 'ACTIVE', ?, ?)`
    )
      .bind(cartId, args.actor.customerId, rateSnapshotId, args.nowMs, args.nowMs)
      .run();

    const created = await findCartByCustomerId(args.db, args.actor.customerId);
    if (!created) {
      throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
    }
    return {
      cart: created,
      ownerKind: "CUSTOMER",
      guestCartToken: null,
      issuedNewGuestToken: false
    };
  }

  // Guest actor
  if (args.actor.guestToken && args.actor.guestTokenHash) {
    const existing = await findCartByGuestTokenHash(
      args.db,
      args.actor.guestTokenHash
    );
    if (existing && existing.status === "ACTIVE") {
      return {
        cart: existing,
        ownerKind: "GUEST",
        guestCartToken: args.actor.guestToken,
        issuedNewGuestToken: false
      };
    }
  }

  const keyring = await loadKeyring(args.env.KEYRING_JSON);
  const issued =
    args.actor.guestToken && args.actor.guestTokenHash
      ? null
      : await issueSignedGuestCartToken(keyring);

  const rawGuestToken = issued?.rawToken ?? args.actor.guestToken;
  const guestHash = issued?.tokenHash ?? args.actor.guestTokenHash;
  if (!rawGuestToken || !guestHash) {
    throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
  }

  // If the guest hash belonged to an already-MERGED cart, issue a brand-new guest token
  const maybeOld = await findCartByGuestTokenHash(args.db, guestHash);
  if (maybeOld && maybeOld.status !== "ACTIVE") {
    const fresh = await issueSignedGuestCartToken(keyring);
    const cartId = `cart_${crypto.randomUUID()}`;
    await args.env.DB_CORE.prepare(
      `INSERT INTO carts (
        id, customer_id, guest_token_hash, rate_snapshot_id,
        coupon_code, pincode, status, created_at_ms, updated_at_ms
      ) VALUES (?, NULL, ?, ?, NULL, NULL, 'ACTIVE', ?, ?)`
    )
      .bind(cartId, fresh.tokenHash, rateSnapshotId, args.nowMs, args.nowMs)
      .run();
    const created = await findCartByGuestTokenHash(args.db, fresh.tokenHash);
    if (!created) {
      throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
    }
    return {
      cart: created,
      ownerKind: "GUEST",
      guestCartToken: fresh.rawToken,
      issuedNewGuestToken: true
    };
  }

  const cartId = `cart_${crypto.randomUUID()}`;
  await args.env.DB_CORE.prepare(
    `INSERT INTO carts (
      id, customer_id, guest_token_hash, rate_snapshot_id,
      coupon_code, pincode, status, created_at_ms, updated_at_ms
    ) VALUES (?, NULL, ?, ?, NULL, NULL, 'ACTIVE', ?, ?)`
  )
    .bind(cartId, guestHash, rateSnapshotId, args.nowMs, args.nowMs)
    .run();

  const created = await findCartByGuestTokenHash(args.db, guestHash);
  if (!created) {
    throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
  }
  return {
    cart: created,
    ownerKind: "GUEST",
    guestCartToken: rawGuestToken,
    issuedNewGuestToken: issued !== null
  };
}

export async function getActiveCartView(args: {
  readonly db: CoreDb;
  readonly actor: CartActor;
  readonly nowMs?: number;
}): Promise<CartViewResponse> {
  const nowMs = args.nowMs ?? Date.now();
  if (args.actor.kind === "CUSTOMER") {
    const cart = await findCartByCustomerId(args.db, args.actor.customerId);
    if (!cart || cart.status !== "ACTIVE") {
      return mapEmptyCartView({
        ownerKind: "CUSTOMER",
        guestCartToken: null,
        nowMs
      });
    }
    return buildHydratedCartResponse({
      db: args.db,
      cart,
      ownerKind: "CUSTOMER",
      guestCartToken: null,
      nowMs
    });
  }

  if (!args.actor.guestTokenHash) {
    return mapEmptyCartView({
      ownerKind: "GUEST",
      guestCartToken: args.actor.guestToken,
      nowMs
    });
  }

  const cart = await findCartByGuestTokenHash(args.db, args.actor.guestTokenHash);
  if (!cart || cart.status !== "ACTIVE") {
    return mapEmptyCartView({
      ownerKind: "GUEST",
      guestCartToken: null,
      nowMs
    });
  }
  return buildHydratedCartResponse({
    db: args.db,
    cart,
    ownerKind: "GUEST",
    guestCartToken: args.actor.guestToken,
    nowMs
  });
}

/**
 * SQL-Level Anti-IDOR (`Standard B4`):
 * Fetches `/v1/carts/:cartId` strictly scoped to the caller (`WHERE id = ? AND customer_id = ?`).
 * Returns `404 NOT_FOUND` if the cart belongs to another customer.
 */
export async function getCartByIdScoped(args: {
  readonly db: CoreDb;
  readonly cartId: string;
  readonly actor: CartActor;
  readonly nowMs?: number;
}): Promise<CartViewResponse> {
  const nowMs = args.nowMs ?? Date.now();
  let cart: CartRow | undefined;

  if (args.actor.kind === "CUSTOMER") {
    cart = await findCartByIdForCustomer(
      args.db,
      args.cartId,
      args.actor.customerId
    );
  } else if (args.actor.guestTokenHash) {
    cart = await findCartByIdForGuest(
      args.db,
      args.cartId,
      args.actor.guestTokenHash
    );
  }

  if (!cart) {
    throw new AppError(404, "NOT_FOUND", "Cart not found");
  }

  return buildHydratedCartResponse({
    db: args.db,
    cart,
    ownerKind: args.actor.kind,
    guestCartToken: args.actor.kind === "GUEST" ? args.actor.guestToken : null,
    nowMs
  });
}

export async function addItemToCart(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly actor: CartActor;
  readonly input: CartAddItemRequest;
  readonly nowMs?: number;
}): Promise<{ view: CartViewResponse; issuedGuestToken: string | null }> {
  const nowMs = args.nowMs ?? Date.now();
  const variant = await findActiveVariantForCart(args.db, args.input.variantId);
  if (!variant) {
    throw new AppError(404, "NOT_FOUND", "Product variant not found");
  }

  const ensured = await ensureWritableCart({
    env: args.env,
    db: args.db,
    actor: args.actor,
    nowMs
  });

  const existingItems = await listRawCartItems(args.db, ensured.cart.id);
  const activeSnapshot = await getActiveRateSnapshot(args.db, nowMs);
  const engraving = args.input.engravingText?.trim() || null;
  const giftWrapInt = args.input.giftWrap ? 1 : 0;

  if (variant.inventoryMode === "TAGGED_PIECE") {
    if (args.input.quantity !== 1) {
      throw new AppError(
        422,
        "UNPROCESSABLE_ENTITY",
        "Unique barcoded silver pieces must have quantity 1",
        [{ path: "quantity", message: "Quantity must be 1 for tagged pieces" }]
      );
    }

    const availablePieces = await findAvailableOnlinePiece(
      args.db,
      variant.variantId,
      args.input.pieceId
    );
    const alreadyInCartIds = new Set(
      existingItems
        .map((i) => i.pieceId)
        .filter((id): id is string => id !== null)
    );

    let chosenPieceId: string | undefined;
    if (args.input.pieceId) {
      const exact = availablePieces.find((p) => p.id === args.input.pieceId);
      if (!exact) {
        throw new AppError(
          409,
          "PIECE_UNAVAILABLE",
          "Requested hallmarked silver piece is no longer available"
        );
      }
      if (alreadyInCartIds.has(exact.id)) {
        // Idempotent: piece already in caller's cart
        const view = await buildHydratedCartResponse({
          db: args.db,
          cart: ensured.cart,
          ownerKind: ensured.ownerKind,
          guestCartToken: ensured.guestCartToken,
          nowMs
        });
        return {
          view,
          issuedGuestToken: ensured.issuedNewGuestToken
            ? ensured.guestCartToken
            : null
        };
      }
      chosenPieceId = exact.id;
    } else {
      chosenPieceId = availablePieces.find(
        (p) => !alreadyInCartIds.has(p.id)
      )?.id;
      if (!chosenPieceId) {
        throw new AppError(
          409,
          "PIECE_UNAVAILABLE",
          "No available pieces remain in stock for this design"
        );
      }
    }

    const lineId = `ci_${crypto.randomUUID()}`;
    await args.env.DB_CORE.batch([
      args.env.DB_CORE.prepare(
        `INSERT INTO cart_items (
          id, cart_id, product_id, variant_id, piece_id,
          quantity, engraving_text, gift_wrap, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
      ).bind(
        lineId,
        ensured.cart.id,
        variant.productId,
        variant.variantId,
        chosenPieceId,
        engraving,
        giftWrapInt,
        nowMs,
        nowMs
      ),
      args.env.DB_CORE.prepare(
        "UPDATE carts SET rate_snapshot_id = COALESCE(?, rate_snapshot_id), updated_at_ms = ? WHERE id = ?"
      ).bind(activeSnapshot?.id ?? null, nowMs, ensured.cart.id)
    ]);
  } else {
    if (args.input.pieceId !== undefined) {
      throw new AppError(
        422,
        "UNPROCESSABLE_ENTITY",
        "SKU-quantity variants do not accept pieceId",
        [{ path: "pieceId", message: "Omit pieceId for SKU_QUANTITY products" }]
      );
    }

    const matchingLine = existingItems.find(
      (i) =>
        i.variantId === variant.variantId &&
        i.pieceId === null &&
        (i.engravingText ?? null) === engraving &&
        i.giftWrap === giftWrapInt
    );
    const currentVariantTotal = existingItems
      .filter((i) => i.variantId === variant.variantId)
      .reduce((sum, i) => sum + i.quantity, 0);

    const newTotalForVariant = currentVariantTotal + args.input.quantity;
    const newLineQty = (matchingLine?.quantity ?? 0) + args.input.quantity;
    if (newLineQty > MAX_LINE_QTY) {
      throw new AppError(
        422,
        "UNPROCESSABLE_ENTITY",
        "Maximum quantity per cart line is 50",
        [{ path: "quantity", message: "Total line quantity cannot exceed 50" }]
      );
    }

    const onlineAvail = await getOnlineAvailableSkuQty(
      args.db,
      variant.variantId
    );
    if (newTotalForVariant > onlineAvail) {
      throw new AppError(
        409,
        "PIECE_UNAVAILABLE",
        "Requested quantity exceeds available online stock"
      );
    }

    if (matchingLine) {
      await args.env.DB_CORE.batch([
        args.env.DB_CORE.prepare(
          "UPDATE cart_items SET quantity = ?, updated_at_ms = ? WHERE id = ? AND cart_id = ?"
        ).bind(newLineQty, nowMs, matchingLine.id, ensured.cart.id),
        args.env.DB_CORE.prepare(
          "UPDATE carts SET rate_snapshot_id = COALESCE(?, rate_snapshot_id), updated_at_ms = ? WHERE id = ?"
        ).bind(activeSnapshot?.id ?? null, nowMs, ensured.cart.id)
      ]);
    } else {
      const lineId = `ci_${crypto.randomUUID()}`;
      await args.env.DB_CORE.batch([
        args.env.DB_CORE.prepare(
          `INSERT INTO cart_items (
            id, cart_id, product_id, variant_id, piece_id,
            quantity, engraving_text, gift_wrap, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
        ).bind(
          lineId,
          ensured.cart.id,
          variant.productId,
          variant.variantId,
          args.input.quantity,
          engraving,
          giftWrapInt,
          nowMs,
          nowMs
        ),
        args.env.DB_CORE.prepare(
          "UPDATE carts SET rate_snapshot_id = COALESCE(?, rate_snapshot_id), updated_at_ms = ? WHERE id = ?"
        ).bind(activeSnapshot?.id ?? null, nowMs, ensured.cart.id)
      ]);
    }
  }

  const refreshedCart: CartRow = {
    ...ensured.cart,
    rateSnapshotId: activeSnapshot?.id ?? ensured.cart.rateSnapshotId,
    updatedAtMs: nowMs
  };
  const view = await buildHydratedCartResponse({
    db: args.db,
    cart: refreshedCart,
    ownerKind: ensured.ownerKind,
    guestCartToken: ensured.guestCartToken,
    nowMs
  });
  return {
    view,
    issuedGuestToken: ensured.issuedNewGuestToken
      ? ensured.guestCartToken
      : null
  };
}

export async function updateCartItemScoped(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly actor: CartActor;
  readonly itemId: string;
  readonly input: CartUpdateItemRequest;
  readonly nowMs?: number;
}): Promise<CartViewResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const cart =
    args.actor.kind === "CUSTOMER"
      ? await findCartByCustomerId(args.db, args.actor.customerId)
      : args.actor.guestTokenHash
        ? await findCartByGuestTokenHash(args.db, args.actor.guestTokenHash)
        : undefined;

  if (!cart || cart.status !== "ACTIVE") {
    throw new AppError(404, "NOT_FOUND", "Cart item not found");
  }

  const item = await findCartItemByIdInCart(args.db, cart.id, args.itemId);
  if (!item) {
    throw new AppError(404, "NOT_FOUND", "Cart item not found");
  }

  const nextQty = args.input.quantity ?? item.quantity;
  if (item.pieceId !== null && nextQty !== 1) {
    throw new AppError(
      422,
      "UNPROCESSABLE_ENTITY",
      "Unique barcoded silver pieces must have quantity 1"
    );
  }

  if (item.pieceId === null && args.input.quantity !== undefined) {
    const onlineAvail = await getOnlineAvailableSkuQty(args.db, item.variantId);
    if (nextQty > onlineAvail) {
      throw new AppError(
        409,
        "PIECE_UNAVAILABLE",
        "Requested quantity exceeds available online stock"
      );
    }
  }

  const nextEngraving =
    args.input.engravingText === undefined
      ? item.engravingText
      : args.input.engravingText?.trim() || null;
  const nextGiftWrap =
    args.input.giftWrap === undefined
      ? item.giftWrap
      : args.input.giftWrap
        ? 1
        : 0;

  await args.env.DB_CORE.batch([
    args.env.DB_CORE.prepare(
      `UPDATE cart_items
       SET quantity = ?, engraving_text = ?, gift_wrap = ?, updated_at_ms = ?
       WHERE id = ? AND cart_id = ?`
    ).bind(nextQty, nextEngraving, nextGiftWrap, nowMs, item.id, cart.id),
    args.env.DB_CORE.prepare(
      "UPDATE carts SET updated_at_ms = ? WHERE id = ?"
    ).bind(nowMs, cart.id)
  ]);

  return buildHydratedCartResponse({
    db: args.db,
    cart: { ...cart, updatedAtMs: nowMs },
    ownerKind: args.actor.kind,
    guestCartToken: args.actor.kind === "GUEST" ? args.actor.guestToken : null,
    nowMs
  });
}

export async function removeCartItemScoped(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly actor: CartActor;
  readonly itemId: string;
  readonly nowMs?: number;
}): Promise<CartViewResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const cart =
    args.actor.kind === "CUSTOMER"
      ? await findCartByCustomerId(args.db, args.actor.customerId)
      : args.actor.guestTokenHash
        ? await findCartByGuestTokenHash(args.db, args.actor.guestTokenHash)
        : undefined;

  if (!cart || cart.status !== "ACTIVE") {
    throw new AppError(404, "NOT_FOUND", "Cart item not found");
  }

  const item = await findCartItemByIdInCart(args.db, cart.id, args.itemId);
  if (!item) {
    throw new AppError(404, "NOT_FOUND", "Cart item not found");
  }

  await args.env.DB_CORE.batch([
    args.env.DB_CORE.prepare(
      "DELETE FROM cart_items WHERE id = ? AND cart_id = ?"
    ).bind(item.id, cart.id),
    args.env.DB_CORE.prepare(
      "UPDATE carts SET updated_at_ms = ? WHERE id = ?"
    ).bind(nowMs, cart.id)
  ]);

  return buildHydratedCartResponse({
    db: args.db,
    cart: { ...cart, updatedAtMs: nowMs },
    ownerKind: args.actor.kind,
    guestCartToken: args.actor.kind === "GUEST" ? args.actor.guestToken : null,
    nowMs
  });
}

export async function updateCartMetadata(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly actor: CartActor;
  readonly input: CartUpdateMetaRequest;
  readonly nowMs?: number;
}): Promise<{ view: CartViewResponse; issuedGuestToken: string | null }> {
  const nowMs = args.nowMs ?? Date.now();
  if (args.input.pincode) {
    const pin = await getPincode(args.db, args.input.pincode);
    if (!pin || pin.isServiceable !== 1) {
      throw new AppError(
        422,
        "UNPROCESSABLE_ENTITY",
        "Delivery is not serviceable for this PIN code",
        [{ path: "pincode", message: "Pincode is not serviceable" }]
      );
    }
  }

  const ensured = await ensureWritableCart({
    env: args.env,
    db: args.db,
    actor: args.actor,
    nowMs
  });

  const nextPincode =
    args.input.pincode === undefined
      ? ensured.cart.pincode
      : args.input.pincode;
  const nextCoupon =
    args.input.couponCode === undefined
      ? ensured.cart.couponCode
      : args.input.couponCode
        ? args.input.couponCode.trim().toUpperCase()
        : null;
  const activeSnapshot = await getActiveRateSnapshot(args.db, nowMs);
  const nextRateSnapshotId = activeSnapshot?.id ?? ensured.cart.rateSnapshotId;

  await args.env.DB_CORE.prepare(
    `UPDATE carts
     SET pincode = ?, coupon_code = ?, rate_snapshot_id = ?, updated_at_ms = ?
     WHERE id = ?`
  )
    .bind(nextPincode, nextCoupon, nextRateSnapshotId, nowMs, ensured.cart.id)
    .run();

  const updatedCart: CartRow = {
    ...ensured.cart,
    pincode: nextPincode,
    couponCode: nextCoupon,
    rateSnapshotId: nextRateSnapshotId,
    updatedAtMs: nowMs
  };
  const view = await buildHydratedCartResponse({
    db: args.db,
    cart: updatedCart,
    ownerKind: ensured.ownerKind,
    guestCartToken: ensured.guestCartToken,
    nowMs
  });
  return {
    view,
    issuedGuestToken: ensured.issuedNewGuestToken
      ? ensured.guestCartToken
      : null
  };
}

/**
 * Atomic Guest-to-Customer Cart Merge (`GATE-08`):
 * Merges all items from a signed `guest_cart_token` into the authenticated customer's cart
 * inside ONE atomic `DB_CORE.batch([...])` so zero items can ever be lost on login.
 */
export async function mergeGuestCartIntoCustomerCart(args: {
  readonly coreD1: D1Database;
  readonly db: CoreDb;
  readonly keyring: ParsedKeyring;
  readonly customerId: string;
  readonly rawGuestCartToken: string | undefined;
  readonly nowMs: number;
}): Promise<CustomerCartMergeSummary> {
  const existingCustomerCart = await findCartByCustomerId(
    args.db,
    args.customerId
  );

  if (!args.rawGuestCartToken) {
    return {
      merged: false,
      mergedItemCount: 0,
      cartId:
        existingCustomerCart?.status === "ACTIVE"
          ? existingCustomerCart.id
          : null
    };
  }

  let verifiedGuest: { tokenId: string; tokenHash: string };
  try {
    verifiedGuest = await verifySignedGuestCartToken(
      args.keyring,
      args.rawGuestCartToken
    );
  } catch {
    return {
      merged: false,
      mergedItemCount: 0,
      cartId:
        existingCustomerCart?.status === "ACTIVE"
          ? existingCustomerCart.id
          : null
    };
  }

  const guestCart = await findCartByGuestTokenHash(
    args.db,
    verifiedGuest.tokenHash
  );
  if (!guestCart || guestCart.status !== "ACTIVE") {
    return {
      merged: false,
      mergedItemCount: 0,
      cartId:
        existingCustomerCart?.status === "ACTIVE"
          ? existingCustomerCart.id
          : null
    };
  }

  const guestItems = await listRawCartItems(args.db, guestCart.id);
  if (guestItems.length === 0) {
    await args.coreD1
      .prepare(
        "UPDATE carts SET status = 'MERGED', updated_at_ms = ? WHERE id = ? AND status = 'ACTIVE'"
      )
      .bind(args.nowMs, guestCart.id)
      .run();
    return {
      merged: false,
      mergedItemCount: 0,
      cartId:
        existingCustomerCart?.status === "ACTIVE"
          ? existingCustomerCart.id
          : null
    };
  }

  const activeSnapshot = await getActiveRateSnapshot(args.db, args.nowMs);
  const statements: D1PreparedStatement[] = [];
  let targetCartId: string;
  let customerItems: CartItemRow[] = [];

  if (!existingCustomerCart) {
    targetCartId = `cart_${crypto.randomUUID()}`;
    statements.push(
      args.coreD1
        .prepare(
          `INSERT INTO carts (
            id, customer_id, guest_token_hash, rate_snapshot_id,
            coupon_code, pincode, status, created_at_ms, updated_at_ms
          ) VALUES (?, ?, NULL, ?, ?, ?, 'ACTIVE', ?, ?)`
        )
        .bind(
          targetCartId,
          args.customerId,
          activeSnapshot?.id ?? guestCart.rateSnapshotId,
          guestCart.couponCode,
          guestCart.pincode,
          args.nowMs,
          args.nowMs
        )
    );
  } else {
    targetCartId = existingCustomerCart.id;
    if (existingCustomerCart.status === "ACTIVE") {
      customerItems = await listRawCartItems(args.db, existingCustomerCart.id);
    } else {
      statements.push(
        args.coreD1
          .prepare("DELETE FROM cart_items WHERE cart_id = ?")
          .bind(existingCustomerCart.id)
      );
    }

    const mergedCoupon =
      existingCustomerCart.couponCode ?? guestCart.couponCode;
    const mergedPincode = existingCustomerCart.pincode ?? guestCart.pincode;
    const mergedRateId =
      activeSnapshot?.id ??
      existingCustomerCart.rateSnapshotId ??
      guestCart.rateSnapshotId;

    statements.push(
      args.coreD1
        .prepare(
          `UPDATE carts
           SET status = 'ACTIVE', rate_snapshot_id = ?, coupon_code = ?, pincode = ?, updated_at_ms = ?
           WHERE id = ?`
        )
        .bind(
          mergedRateId,
          mergedCoupon,
          mergedPincode,
          args.nowMs,
          existingCustomerCart.id
        )
    );
  }

  let mergedItemCount = 0;
  const existingPieceIds = new Set(
    customerItems
      .map((i) => i.pieceId)
      .filter((id): id is string => id !== null)
  );

  for (const gItem of guestItems) {
    if (gItem.pieceId !== null) {
      if (existingPieceIds.has(gItem.pieceId)) {
        statements.push(
          args.coreD1
            .prepare("DELETE FROM cart_items WHERE id = ?")
            .bind(gItem.id)
        );
      } else {
        existingPieceIds.add(gItem.pieceId);
        mergedItemCount += 1;
        statements.push(
          args.coreD1
            .prepare(
              "UPDATE cart_items SET cart_id = ?, updated_at_ms = ? WHERE id = ?"
            )
            .bind(targetCartId, args.nowMs, gItem.id)
        );
      }
      continue;
    }

    const match = customerItems.find(
      (cItem) =>
        cItem.pieceId === null &&
        cItem.variantId === gItem.variantId &&
        (cItem.engravingText ?? null) === (gItem.engravingText ?? null) &&
        cItem.giftWrap === gItem.giftWrap
    );

    if (match) {
      const combinedQty = Math.min(MAX_LINE_QTY, match.quantity + gItem.quantity);
      mergedItemCount += gItem.quantity;
      statements.push(
        args.coreD1
          .prepare(
            "UPDATE cart_items SET quantity = ?, updated_at_ms = ? WHERE id = ?"
          )
          .bind(combinedQty, args.nowMs, match.id),
        args.coreD1
          .prepare("DELETE FROM cart_items WHERE id = ?")
          .bind(gItem.id)
      );
    } else {
      mergedItemCount += gItem.quantity;
      statements.push(
        args.coreD1
          .prepare(
            "UPDATE cart_items SET cart_id = ?, updated_at_ms = ? WHERE id = ?"
          )
          .bind(targetCartId, args.nowMs, gItem.id)
      );
    }
  }

  statements.push(
    args.coreD1
      .prepare(
        "UPDATE carts SET status = 'MERGED', updated_at_ms = ? WHERE id = ? AND status = 'ACTIVE'"
      )
      .bind(args.nowMs, guestCart.id)
  );

  // Single atomic D1 batch execution — all-or-nothing!
  await args.coreD1.batch(statements);

  return {
    merged: true,
    mergedItemCount,
    cartId: targetCartId
  };
}
