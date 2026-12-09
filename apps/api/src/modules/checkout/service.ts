import type {
  CheckoutReadinessDto,
  CheckoutRequirementDto,
  CheckoutSessionResponse,
  CheckoutSessionStatusResponse,
  CheckoutShippingAddressView,
  CodBlockedReason,
  CreateCheckoutSessionRequest,
  InitiateCheckoutPaymentResponse,
  PricingQuoteResponse,
  UpdateCheckoutSessionRequest
} from "@silver/api-contracts";
import { normalizeIndianPhone } from "@silver/api-contracts";
import type { WorkerBindings } from "../../bindings";
import { createCoreDb, type CoreDb } from "../../db/core-client";
import {
  RESERVATION_TTL_MS
} from "../../durable-objects/inventory-gate.do";
import { CashfreeAdapter } from "../../integrations/payments/cashfree.adapter";
import { appendAuditLog } from "../../lib/audit-chain";
import { encryptPii, loadKeyring, type ParsedKeyring } from "../../lib/crypto-keyring";
import { AppError } from "../../lib/errors";
import { executeIdempotent } from "../../lib/idempotency";
import { writeSecurityEvent } from "../../lib/security-events";
import { assertCheckoutEnabled, resolveSystemFlags } from "../../lib/system-flags";
import {
  findCartByCustomerId,
  listHydratedCartLines
} from "../cart/repository";
import {
  decryptCustomerAddress,
  decryptCustomerProfile
} from "../customers/mapper";
import {
  findAddressByIdForCustomer,
  findCustomerById,
  lookupPincodeGeo
} from "../customers/repository";
import {
  consumeReservationForVariant,
  releaseReservationForVariant,
  reserveSkuQuantity,
  reserveTaggedPiece
} from "../inventory/reservation.service";
import {
  writeInvoicePacket,
  writePurityCertificate,
  type CanonicalInvoicePacket,
  type PurityCertificate
} from "../invoicing/archive";
import { toArchiveSafeName } from "../invoicing/numbering";
import {
  allocateGstDocumentNumber,
  commitGstDocumentNumber
} from "../invoicing/sequence.service";
import {
  dispatchOutboxIdsBestEffort,
  enqueueNotifications
} from "../notifications/outbox.service";
import { buildPurityCertificateNumber } from "../orders/mapper";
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
  getPincode,
  getPromotionByCode,
  getRateSnapshotById,
  getTaxSchedule
} from "../pricing/repository";
import { resolveMaxCodOrderPaise } from "../shipping/service";
import {
  decryptCheckoutShippingAddress,
  mapCheckoutSessionResponse,
  parseCheckoutBreakdown,
  resolveCheckoutPanInfo,
  type CheckoutBreakdownEnvelope,
  type FrozenCheckoutLine
} from "./mapper";
import {
  findCheckoutSessionByIdForCustomer,
  findDefaultOnlineWarehouseStore,
  findHallmarkByPieceId,
  findOrderSummaryFieldsById,
  listAwaitingCheckoutSessionsBatch,
  type CheckoutSessionRow
} from "./repository";

/** Cashfree session expires strictly BEFORE the 20m `InventoryGateDO` reservation (`18m < 20m`). */
export const CASHFREE_PAYMENT_EXPIRY_MS = 18 * 60 * 1000;

function runInBackground(
  execCtx: Pick<ExecutionContext, "waitUntil"> | undefined,
  promise: Promise<unknown>
): void {
  if (execCtx) {
    execCtx.waitUntil(promise);
  }
}

async function computeBreakdownFromFrozenLines(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly frozenLines: readonly FrozenCheckoutLine[];
  readonly rateSnapshotId: string;
  readonly shippingPincode: string | null;
  readonly couponCode: string | null;
  readonly nowMs: number;
}): Promise<PricingQuoteResponse> {
  const config = await getComplianceConfig(args.db);
  if (!config) {
    throw new AppError(
      503,
      "SERVICE_UNAVAILABLE",
      "Compliance configuration is not initialised"
    );
  }

  const snapshot = await getRateSnapshotById(args.db, args.rateSnapshotId);
  if (
    !snapshot ||
    snapshot.effectiveFromMs > args.nowMs ||
    snapshot.validUntilMs <= args.nowMs
  ) {
    throw new AppError(
      409,
      "RATE_SNAPSHOT_EXPIRED",
      "Silver bullion rate snapshot has expired; refresh your checkout quote"
    );
  }

  let placeOfSupplyStateCode = config.defaultSellerStateCode;
  if (args.shippingPincode) {
    const pin = await getPincode(args.db, args.shippingPincode);
    if (!pin || pin.isServiceable !== 1) {
      throw new AppError(
        422,
        "UNPROCESSABLE_ENTITY",
        "Delivery is not serviceable for the selected PIN code",
        [{ path: "shippingAddress.pincode", message: "Pincode is not serviceable" }]
      );
    }
    placeOfSupplyStateCode = pin.stateCode;
  }

  const isInterState = placeOfSupplyStateCode !== config.defaultSellerStateCode;

  const hsnCodes = [...new Set(args.frozenLines.map((l) => l.hsnCode))];
  const taxByHsn = new Map<string, TaxRateBps>();
  for (const hsn of hsnCodes) {
    const sched = await getTaxSchedule(args.db, hsn, args.nowMs);
    if (!sched) {
      throw new AppError(
        503,
        "SERVICE_UNAVAILABLE",
        "Tax schedule is not configured for this item"
      );
    }
    taxByHsn.set(hsn, {
      cgstBps: sched.cgstBps,
      sgstBps: sched.sgstBps,
      igstBps: sched.igstBps
    });
  }

  let promotionInput: PromotionInput | null = null;
  let promotionOutcome: PricingQuoteResponse["promotion"] = null;
  const normalizedCoupon = args.couponCode?.trim().toUpperCase() || null;
  if (normalizedCoupon) {
    const promo = await getPromotionByCode(args.db, normalizedCoupon);
    if (!promo) {
      promotionOutcome = {
        code: normalizedCoupon,
        applied: false,
        reason: "NOT_FOUND"
      };
    } else if (promo.isActive !== 1) {
      promotionOutcome = {
        code: normalizedCoupon,
        applied: false,
        reason: "INACTIVE"
      };
    } else if (args.nowMs < promo.startsAtMs) {
      promotionOutcome = {
        code: normalizedCoupon,
        applied: false,
        reason: "NOT_STARTED"
      };
    } else if (promo.endsAtMs !== null && args.nowMs >= promo.endsAtMs) {
      promotionOutcome = {
        code: normalizedCoupon,
        applied: false,
        reason: "EXPIRED"
      };
    } else if (
      promo.usageLimitTotal !== null &&
      promo.usageCount >= promo.usageLimitTotal
    ) {
      promotionOutcome = {
        code: normalizedCoupon,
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

  const engineLines = args.frozenLines.map((line) => ({
    variantId: line.variantId,
    title: line.title,
    purity: line.purity,
    hsnCode: line.hsnCode,
    quantity: line.quantity,
    grossWeightMg: line.grossWeightMg,
    lessWeightMg: line.lessWeightMg,
    netWeightMg: line.netWeightMg,
    makingChargeMode: line.makingChargeMode,
    makingChargeValue: line.makingChargeValue,
    makingChargeOverridePaise: line.makingChargeOverridePaise,
    stoneChargePaise: line.stoneChargePaise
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

  return {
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
}

async function computeCheckoutReadiness(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly shippingAddress: CheckoutShippingAddressView | null;
  readonly deliveryOption: CheckoutSessionRow["deliveryOption"];
  readonly hasKycPan: boolean;
  readonly maskedPan: string | null;
  readonly quote: PricingQuoteResponse;
}): Promise<CheckoutReadinessDto> {
  const flags = resolveSystemFlags(args.env);
  const maxCodOrderPaise = resolveMaxCodOrderPaise(args.env);
  const missing: CheckoutRequirementDto[] = [];

  if (!args.shippingAddress) {
    missing.push("SHIPPING_ADDRESS");
  }
  if (!args.deliveryOption) {
    missing.push("DELIVERY_OPTION");
  }

  let codAvailable = false;
  let codBlockedReason: CodBlockedReason | null = null;

  if (!args.shippingAddress) {
    codBlockedReason = "PINCODE_COD_DISABLED";
  } else {
    const pin = await getPincode(args.db, args.shippingAddress.pincode);
    if (!pin || pin.isServiceable !== 1) {
      missing.push("UNSERVICEABLE_PINCODE");
      codBlockedReason = "NOT_SERVICEABLE";
    } else if (!flags.codGlobalEnabled) {
      codBlockedReason = "COD_GLOBALLY_DISABLED";
    } else if (pin.isHighRto === 1) {
      codBlockedReason = "HIGH_RTO_PINCODE";
    } else if (pin.codAllowed !== 1) {
      codBlockedReason = "PINCODE_COD_DISABLED";
    } else if (args.quote.grandTotal.amountMinor > maxCodOrderPaise) {
      codBlockedReason = "ORDER_VALUE_EXCEEDS_COD_LIMIT";
    } else {
      codAvailable = true;
    }
  }

  if (args.deliveryOption === "INSURED_COD" && !codAvailable) {
    missing.push("COD_NOT_AVAILABLE");
  }

  const kycPanRequired = args.quote.compliance.kycPanRequired;
  if (kycPanRequired && !args.hasKycPan) {
    missing.push("KYC_PAN");
  }

  return {
    canInitiatePayment: missing.length === 0,
    kycPanRequired,
    hasKycPan: args.hasKycPan,
    maskedPan: args.maskedPan,
    codAvailable,
    codBlockedReason,
    missingRequirements: missing
  };
}

async function buildSessionDto(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly keyring: ParsedKeyring;
  readonly session: CheckoutSessionRow;
  readonly customerPanEnc: string | null;
  readonly quote?: PricingQuoteResponse;
}): Promise<CheckoutSessionResponse> {
  const envelope = parseCheckoutBreakdown(args.session.breakdownJson);
  const quote = args.quote ?? envelope.quote;
  const [shippingAddress, panInfo] = await Promise.all([
    decryptCheckoutShippingAddress(args.keyring, args.session),
    resolveCheckoutPanInfo({
      keyring: args.keyring,
      session: args.session,
      customerPanEnc: args.customerPanEnc,
      customerId: args.session.customerId
    })
  ]);

  const readiness = await computeCheckoutReadiness({
    env: args.env,
    db: args.db,
    shippingAddress,
    deliveryOption: args.session.deliveryOption,
    hasKycPan: panInfo.plainPan !== null,
    maskedPan: panInfo.maskedPan,
    quote
  });

  return mapCheckoutSessionResponse({
    session: args.session,
    shippingAddress,
    readiness,
    breakdown: quote
  });
}

export async function createCheckoutSession(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly customerId: string;
  readonly input: CreateCheckoutSessionRequest;
  readonly nowMs?: number;
}): Promise<CheckoutSessionResponse> {
  assertCheckoutEnabled(resolveSystemFlags(args.env));
  const nowMs = args.nowMs ?? Date.now();

  const customer = await findCustomerById(args.db, args.customerId);
  if (!customer || customer.isActive !== 1) {
    throw new AppError(401, "UNAUTHORIZED", "Customer account is inactive");
  }

  const cart = await findCartByCustomerId(args.db, args.customerId);
  if (!cart || cart.status !== "ACTIVE") {
    throw new AppError(422, "UNPROCESSABLE_ENTITY", "Your cart is empty");
  }

  const lines = await listHydratedCartLines(args.db, cart.id);
  if (lines.length === 0) {
    throw new AppError(422, "UNPROCESSABLE_ENTITY", "Your cart is empty");
  }

  const warehouse = await findDefaultOnlineWarehouseStore(args.db);
  if (!warehouse) {
    throw new AppError(
      503,
      "SERVICE_UNAVAILABLE",
      "Online warehouse store is not configured"
    );
  }

  const snapshot = args.input.rateSnapshotId
    ? await getRateSnapshotById(args.db, args.input.rateSnapshotId)
    : cart.rateSnapshotId
      ? await getRateSnapshotById(args.db, cart.rateSnapshotId)
      : await getActiveRateSnapshot(args.db, nowMs);

  const effectiveSnapshot =
    snapshot &&
    snapshot.effectiveFromMs <= nowMs &&
    snapshot.validUntilMs > nowMs
      ? snapshot
      : args.input.rateSnapshotId
        ? null
        : await getActiveRateSnapshot(args.db, nowMs);

  if (
    !effectiveSnapshot ||
    effectiveSnapshot.effectiveFromMs > nowMs ||
    effectiveSnapshot.validUntilMs <= nowMs
  ) {
    throw new AppError(
      409,
      "RATE_SNAPSHOT_EXPIRED",
      "Silver bullion rate snapshot has expired; refresh cart pricing"
    );
  }

  const keyring = await loadKeyring(args.env.KEYRING_JSON);
  let initialAddress: CheckoutShippingAddressView | null = null;
  let initialPincode: string | null = cart.pincode;
  let initialStateCode: string | null = null;

  if (args.input.addressId) {
    const addrRow = await findAddressByIdForCustomer(
      args.db,
      args.input.addressId,
      args.customerId
    );
    if (!addrRow) {
      throw new AppError(404, "NOT_FOUND", "Shipping address not found");
    }
    const { dto } = await decryptCustomerAddress(keyring, addrRow);
    initialAddress = {
      label: dto.label,
      recipientName: dto.recipientName,
      recipientPhone: dto.recipientPhone,
      line1: dto.line1,
      line2: dto.line2,
      landmark: dto.landmark,
      pincode: dto.pincode,
      city: dto.city,
      stateCode: dto.stateCode
    };
    initialPincode = dto.pincode;
    initialStateCode = dto.stateCode;
  }

  const frozenLines: FrozenCheckoutLine[] = [];
  for (const row of lines) {
    let huidCode: string | null = null;
    if (row.pieceId) {
      const hm = await findHallmarkByPieceId(args.db, row.pieceId);
      huidCode = hm?.huidCode ?? null;
    }
    frozenLines.push({
      productId: row.productId,
      variantId: row.variantId,
      pieceId: row.pieceId,
      barcodeTag: row.barcodeTag,
      huidCode,
      title: row.productTitle,
      hsnCode: row.hsnCode,
      purity: row.purity,
      inventoryMode: row.inventoryMode,
      storeId: warehouse.id,
      quantity: row.quantity,
      grossWeightMg: row.pieceGrossMg ?? row.variantGrossMg,
      lessWeightMg: row.pieceLessMg ?? row.variantLessMg,
      netWeightMg: row.pieceNetMg ?? row.variantNetMg,
      makingChargeMode: row.makingChargeMode,
      makingChargeValue: row.makingChargeValue,
      makingChargeOverridePaise: row.makingChargeOverridePaise,
      stoneChargePaise: row.stoneChargePaise
    });
  }

  const quote = await computeBreakdownFromFrozenLines({
    env: args.env,
    db: args.db,
    frozenLines,
    rateSnapshotId: effectiveSnapshot.id,
    shippingPincode: initialPincode,
    couponCode: cart.couponCode,
    nowMs
  });

  if (initialAddress && !initialStateCode) {
    initialStateCode = quote.placeOfSupplyStateCode;
  }

  const sessionId = `chk_${crypto.randomUUID()}`;
  const addressEnc = initialAddress
    ? await encryptPii(
        keyring,
        JSON.stringify(initialAddress),
        `checkout:${sessionId}:shipping_address`
      )
    : null;

  const envelope: CheckoutBreakdownEnvelope = { quote, frozenLines };

  await args.env.DB_CORE.prepare(
    `INSERT INTO checkout_sessions (
      id, cart_id, customer_id, rate_snapshot_id, shipping_address_json_enc,
      shipping_pincode, shipping_state_code, delivery_option, coupon_code,
      gift_note, billing_gstin, kyc_pan_enc, reservation_id, reservation_expires_at_ms,
      cf_order_id, cf_payment_session_id, payment_expires_at_ms,
      quoted_grand_total_paise, breakdown_json, status, confirmed_order_id,
      created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, 'DRAFT', NULL, ?, ?)`
  )
    .bind(
      sessionId,
      cart.id,
      args.customerId,
      effectiveSnapshot.id,
      addressEnc,
      initialPincode,
      initialStateCode,
      cart.couponCode,
      quote.grandTotal.amountMinor,
      JSON.stringify(envelope),
      nowMs,
      nowMs
    )
    .run();

  const created = await findCheckoutSessionByIdForCustomer(
    args.db,
    sessionId,
    args.customerId
  );
  if (!created) {
    throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
  }

  return buildSessionDto({
    env: args.env,
    db: args.db,
    keyring,
    session: created,
    customerPanEnc: customer.panEnc,
    quote
  });
}

export async function getCheckoutSessionScoped(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly customerId: string;
  readonly sessionId: string;
}): Promise<CheckoutSessionResponse> {
  const session = await findCheckoutSessionByIdForCustomer(
    args.db,
    args.sessionId,
    args.customerId
  );
  if (!session) {
    throw new AppError(404, "NOT_FOUND", "Checkout session not found");
  }

  const [customer, keyring] = await Promise.all([
    findCustomerById(args.db, args.customerId),
    loadKeyring(args.env.KEYRING_JSON)
  ]);

  return buildSessionDto({
    env: args.env,
    db: args.db,
    keyring,
    session,
    customerPanEnc: customer?.panEnc ?? null
  });
}

export async function updateCheckoutSession(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly customerId: string;
  readonly sessionId: string;
  readonly input: UpdateCheckoutSessionRequest;
  readonly nowMs?: number;
}): Promise<CheckoutSessionResponse> {
  assertCheckoutEnabled(resolveSystemFlags(args.env));
  const nowMs = args.nowMs ?? Date.now();

  const session = await findCheckoutSessionByIdForCustomer(
    args.db,
    args.sessionId,
    args.customerId
  );
  if (!session) {
    throw new AppError(404, "NOT_FOUND", "Checkout session not found");
  }
  if (session.status !== "DRAFT") {
    throw new AppError(
      409,
      "CONFLICT",
      "Checkout session can only be edited while in DRAFT state"
    );
  }

  const customer = await findCustomerById(args.db, args.customerId);
  if (!customer || customer.isActive !== 1) {
    throw new AppError(401, "UNAUTHORIZED", "Customer account is inactive");
  }

  const keyring = await loadKeyring(args.env.KEYRING_JSON);
  const envelope = parseCheckoutBreakdown(session.breakdownJson);

  let nextAddressEnc = session.shippingAddressJsonEnc;
  let nextPincode = session.shippingPincode;
  let nextStateCode = session.shippingStateCode;

  if (args.input.addressId !== undefined) {
    const addrRow = await findAddressByIdForCustomer(
      args.db,
      args.input.addressId,
      args.customerId
    );
    if (!addrRow) {
      throw new AppError(404, "NOT_FOUND", "Shipping address not found");
    }
    const { dto } = await decryptCustomerAddress(keyring, addrRow);
    const view: CheckoutShippingAddressView = {
      label: dto.label,
      recipientName: dto.recipientName,
      recipientPhone: dto.recipientPhone,
      line1: dto.line1,
      line2: dto.line2,
      landmark: dto.landmark,
      pincode: dto.pincode,
      city: dto.city,
      stateCode: dto.stateCode
    };
    nextAddressEnc = await encryptPii(
      keyring,
      JSON.stringify(view),
      `checkout:${session.id}:shipping_address`
    );
    nextPincode = view.pincode;
    nextStateCode = view.stateCode;
  } else if (args.input.shippingAddress !== undefined) {
    const addrIn = args.input.shippingAddress;
    const pinGeo = await lookupPincodeGeo(args.db, addrIn.pincode);
    const city = addrIn.city?.trim() || pinGeo?.city;
    const stateCode = addrIn.stateCode || pinGeo?.stateCode;
    if (!city || !stateCode) {
      throw new AppError(
        422,
        "UNPROCESSABLE_ENTITY",
        "Delivery is not serviceable for the selected PIN code",
        [{ path: "shippingAddress.pincode", message: "Unknown or unserviceable pincode" }]
      );
    }
    const view: CheckoutShippingAddressView = {
      label: addrIn.label.trim(),
      recipientName: addrIn.recipientName.trim(),
      recipientPhone: normalizeIndianPhone(addrIn.recipientPhone),
      line1: addrIn.line1.trim(),
      line2: addrIn.line2?.trim() || null,
      landmark: addrIn.landmark?.trim() || null,
      pincode: addrIn.pincode,
      city,
      stateCode
    };
    nextAddressEnc = await encryptPii(
      keyring,
      JSON.stringify(view),
      `checkout:${session.id}:shipping_address`
    );
    nextPincode = view.pincode;
    nextStateCode = view.stateCode;
  }

  let nextSnapshotId = args.input.rateSnapshotId ?? session.rateSnapshotId;
  if (args.input.refreshRateSnapshot) {
    const active = await getActiveRateSnapshot(args.db, nowMs);
    if (!active) {
      throw new AppError(
        409,
        "RATE_SNAPSHOT_EXPIRED",
        "No active silver bullion rate snapshot available"
      );
    }
    nextSnapshotId = active.id;
  }

  const nextCoupon =
    args.input.couponCode === undefined
      ? session.couponCode
      : args.input.couponCode
        ? args.input.couponCode.trim().toUpperCase()
        : null;
  const nextDeliveryOption =
    args.input.deliveryOption ?? session.deliveryOption;
  const nextGiftNote =
    args.input.giftNote === undefined
      ? session.giftNote
      : args.input.giftNote?.trim() || null;
  const nextBillingGstin =
    args.input.billingGstin === undefined
      ? session.billingGstin
      : args.input.billingGstin?.trim().toUpperCase() || null;

  let nextKycPanEnc = session.kycPanEnc;
  if (args.input.kycPan !== undefined) {
    nextKycPanEnc = args.input.kycPan
      ? await encryptPii(
          keyring,
          args.input.kycPan.trim().toUpperCase(),
          `checkout:${session.id}:pan`
        )
      : null;
  }

  const quote = await computeBreakdownFromFrozenLines({
    env: args.env,
    db: args.db,
    frozenLines: envelope.frozenLines,
    rateSnapshotId: nextSnapshotId,
    shippingPincode: nextPincode,
    couponCode: nextCoupon,
    nowMs
  });

  const nextEnvelope: CheckoutBreakdownEnvelope = {
    quote,
    frozenLines: envelope.frozenLines
  };

  await args.env.DB_CORE.prepare(
    `UPDATE checkout_sessions
     SET rate_snapshot_id = ?, shipping_address_json_enc = ?,
         shipping_pincode = ?, shipping_state_code = ?,
         delivery_option = ?, coupon_code = ?, gift_note = ?,
         billing_gstin = ?, kyc_pan_enc = ?,
         quoted_grand_total_paise = ?, breakdown_json = ?, updated_at_ms = ?
     WHERE id = ? AND customer_id = ? AND status = 'DRAFT'`
  )
    .bind(
      nextSnapshotId,
      nextAddressEnc,
      nextPincode,
      nextStateCode ?? quote.placeOfSupplyStateCode,
      nextDeliveryOption,
      nextCoupon,
      nextGiftNote,
      nextBillingGstin,
      nextKycPanEnc,
      quote.grandTotal.amountMinor,
      JSON.stringify(nextEnvelope),
      nowMs,
      session.id,
      args.customerId
    )
    .run();

  const updated = await findCheckoutSessionByIdForCustomer(
    args.db,
    session.id,
    args.customerId
  );
  if (!updated) {
    throw new AppError(404, "NOT_FOUND", "Checkout session not found");
  }

  return buildSessionDto({
    env: args.env,
    db: args.db,
    keyring,
    session: updated,
    customerPanEnc: customer.panEnc,
    quote
  });
}

async function releaseVariantsBestEffort(
  env: WorkerBindings,
  variantIds: readonly string[],
  reservationId: string
): Promise<void> {
  for (const variantId of variantIds) {
    try {
      await releaseReservationForVariant(env, variantId, reservationId);
    } catch {
      // Variant reservation may already be expired or released; continue releasing others.
    }
  }
}

export async function initiateCheckoutPayment(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly customerId: string;
  readonly sessionId: string;
  readonly idempotencyKey: string;
  readonly originUrl: string;
  readonly requestId: string;
  readonly execCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly nowMs?: number;
}): Promise<{
  statusCode: 200 | 201;
  body: InitiateCheckoutPaymentResponse;
}> {
  assertCheckoutEnabled(resolveSystemFlags(args.env));
  const nowMs = args.nowMs ?? Date.now();

  const result = await executeIdempotent<InitiateCheckoutPaymentResponse>({
    opsD1: args.env.DB_OPS_AUDIT,
    actorScope: `customer:${args.customerId}`,
    idempotencyKey: args.idempotencyKey,
    route: `/v1/checkout/sessions/${args.sessionId}/pay`,
    requestPayload: { sessionId: args.sessionId },
    nowMs,
    handler: async () => {
      const session = await findCheckoutSessionByIdForCustomer(
        args.db,
        args.sessionId,
        args.customerId
      );
      if (!session) {
        throw new AppError(404, "NOT_FOUND", "Checkout session not found");
      }
      if (session.status === "PAID" && session.confirmedOrderId) {
        const ord = await findOrderSummaryFieldsById(
          args.db,
          session.confirmedOrderId
        );
        return {
          status: 200,
          body: {
            sessionId: session.id,
            status: "PAID",
            cfOrderId: session.cfOrderId,
            paymentSessionId: session.cfPaymentSessionId,
            orderId: ord?.id ?? session.confirmedOrderId,
            orderNumber: ord?.orderNumber ?? null,
            gstInvoiceNumber: ord?.gstInvoiceNumber ?? null,
            amount: {
              amountMinor: session.quotedGrandTotalPaise,
              currency: "INR"
            },
            reservationExpiresAt:
              session.reservationExpiresAtMs !== null
                ? new Date(session.reservationExpiresAtMs).toISOString()
                : null,
            paymentExpiresAt:
              session.paymentExpiresAtMs !== null
                ? new Date(session.paymentExpiresAtMs).toISOString()
                : null
          }
        };
      }
      if (session.status !== "DRAFT") {
        throw new AppError(
          409,
          "CONFLICT",
          `Cannot initiate payment when session is ${session.status}`
        );
      }

      const customerRow = await findCustomerById(args.db, args.customerId);
      if (!customerRow || customerRow.isActive !== 1) {
        throw new AppError(401, "UNAUTHORIZED", "Customer account is inactive");
      }

      const keyring = await loadKeyring(args.env.KEYRING_JSON);
      const envelope = parseCheckoutBreakdown(session.breakdownJson);
      const freshQuote = await computeBreakdownFromFrozenLines({
        env: args.env,
        db: args.db,
        frozenLines: envelope.frozenLines,
        rateSnapshotId: session.rateSnapshotId,
        shippingPincode: session.shippingPincode,
        couponCode: session.couponCode,
        nowMs
      });

      const [shippingAddress, panInfo, customerDecrypted] = await Promise.all([
        decryptCheckoutShippingAddress(keyring, session),
        resolveCheckoutPanInfo({
          keyring,
          session,
          customerPanEnc: customerRow.panEnc,
          customerId: args.customerId
        }),
        decryptCustomerProfile(keyring, customerRow)
      ]);

      const readiness = await computeCheckoutReadiness({
        env: args.env,
        db: args.db,
        shippingAddress,
        deliveryOption: session.deliveryOption,
        hasKycPan: panInfo.plainPan !== null,
        maskedPan: panInfo.maskedPan,
        quote: freshQuote
      });

      if (!shippingAddress || !session.deliveryOption) {
        throw new AppError(
          422,
          "UNPROCESSABLE_ENTITY",
          "Shipping address and delivery option are required before payment"
        );
      }
      if (readiness.kycPanRequired && !readiness.hasKycPan) {
        throw new AppError(
          422,
          "KYC_PAN_REQUIRED",
          "Indian Income Tax Rule 114B requires Customer PAN for orders >= ₹2,00,000"
        );
      }
      if (
        session.deliveryOption === "INSURED_COD" &&
        !readiness.codAvailable
      ) {
        throw new AppError(
          422,
          "UNPROCESSABLE_ENTITY",
          "Cash on Delivery is not available for this order or PIN code"
        );
      }
      if (!readiness.canInitiatePayment) {
        throw new AppError(
          422,
          "UNPROCESSABLE_ENTITY",
          "Checkout requirements are incomplete"
        );
      }

      // Reserve inventory via single-threaded InventoryGateDO (20 minutes TTL)
      const reservationId = `res_${crypto.randomUUID()}`;
      const reservedVariantIds: string[] = [];
      let reservationExpiresAtMs = nowMs + RESERVATION_TTL_MS;

      try {
        const skuTotals = new Map<
          string,
          { variantId: string; storeId: string; qty: number }
        >();

        for (const line of envelope.frozenLines) {
          if (line.inventoryMode === "TAGGED_PIECE") {
            if (!line.pieceId) {
              throw new AppError(
                422,
                "UNPROCESSABLE_ENTITY",
                "Tagged piece identifier missing from checkout line"
              );
            }
            const resPiece = await reserveTaggedPiece(args.env, {
              pieceId: line.pieceId,
              ownerRef: session.id,
              reservationId,
              nowMs
            });
            reservationExpiresAtMs = resPiece.expiresAtMs;
            if (!reservedVariantIds.includes(resPiece.variantId)) {
              reservedVariantIds.push(resPiece.variantId);
            }
          } else {
            const key = `${line.variantId}:${line.storeId}`;
            const cur = skuTotals.get(key);
            skuTotals.set(key, {
              variantId: line.variantId,
              storeId: line.storeId,
              qty: (cur?.qty ?? 0) + line.quantity
            });
          }
        }

        for (const skuEntry of skuTotals.values()) {
          const resSku = await reserveSkuQuantity(args.env, {
            variantId: skuEntry.variantId,
            storeId: skuEntry.storeId,
            qty: skuEntry.qty,
            ownerRef: session.id,
            reservationId,
            nowMs
          });
          reservationExpiresAtMs = resSku.expiresAtMs;
          if (!reservedVariantIds.includes(skuEntry.variantId)) {
            reservedVariantIds.push(skuEntry.variantId);
          }
        }
      } catch (err) {
        await releaseVariantsBestEffort(
          args.env,
          reservedVariantIds,
          reservationId
        );
        throw err;
      }

      // COD flow: consume reservation & finalize order directly with paymentStatus = PENDING
      if (session.deliveryOption === "INSURED_COD") {
        await args.env.DB_CORE.prepare(
          `UPDATE checkout_sessions
           SET reservation_id = ?, reservation_expires_at_ms = ?, status = 'AWAITING_PAYMENT', updated_at_ms = ?
           WHERE id = ? AND status = 'DRAFT'`
        )
          .bind(reservationId, reservationExpiresAtMs, nowMs, session.id)
          .run();

        const updatedSession = await findCheckoutSessionByIdForCustomer(
          args.db,
          session.id,
          args.customerId
        );
        if (!updatedSession) {
          throw new AppError(404, "NOT_FOUND", "Checkout session not found");
        }

        const finalized = await finalizeCheckoutOrder({
          env: args.env,
          db: args.db,
          session: updatedSession,
          isCod: true,
          capturedAmountPaise: 0,
          cfPaymentId: null,
          requestId: args.requestId,
          execCtx: args.execCtx,
          nowMs
        });
        if (finalized.outcome !== "PAID") {
          throw new AppError(
            409,
            "PIECE_UNAVAILABLE",
            "Reserved silver stock expired before COD confirmation"
          );
        }

        return {
          status: 201,
          body: {
            sessionId: session.id,
            status: "PAID",
            cfOrderId: null,
            paymentSessionId: null,
            orderId: finalized.orderId,
            orderNumber: finalized.orderNumber,
            gstInvoiceNumber: finalized.gstInvoiceNumber,
            amount: {
              amountMinor: freshQuote.grandTotal.amountMinor,
              currency: "INR"
            },
            reservationExpiresAt: new Date(reservationExpiresAtMs).toISOString(),
            paymentExpiresAt: null
          }
        };
      }

      // Online Cashfree PG flow: Cashfree order expiry = now + 18m (< 20m reservation)
      const cfOrderId = `cf_${session.id.replace(/^chk_/, "")}`;
      const paymentExpiresAtMs = nowMs + CASHFREE_PAYMENT_EXPIRY_MS;
      const adapter = new CashfreeAdapter(args.env);

      let cfOrder: { cfOrderId: string; paymentSessionId: string };
      try {
        const res = await adapter.createOrder({
          cfOrderId,
          amountPaise: freshQuote.grandTotal.amountMinor,
          customerId: customerRow.id,
          customerPhone: customerDecrypted.profile.phone,
          customerName: customerDecrypted.profile.fullName,
          customerEmail: customerDecrypted.profile.email,
          expiresAtMs: paymentExpiresAtMs,
          returnUrl: `${args.originUrl}/checkout/confirmation?sessionId=${encodeURIComponent(session.id)}`,
          notifyUrl: `${args.originUrl}/v1/payments/webhooks/cashfree`
        });
        cfOrder = res;
      } catch {
        await releaseVariantsBestEffort(
          args.env,
          reservedVariantIds,
          reservationId
        );
        throw new AppError(
          503,
          "SERVICE_UNAVAILABLE",
          "Payment gateway is temporarily unavailable; please retry"
        );
      }

      const nextEnvelope: CheckoutBreakdownEnvelope = {
        quote: freshQuote,
        frozenLines: envelope.frozenLines
      };

      await args.env.DB_CORE.prepare(
        `UPDATE checkout_sessions
         SET reservation_id = ?, reservation_expires_at_ms = ?,
             cf_order_id = ?, cf_payment_session_id = ?, payment_expires_at_ms = ?,
             quoted_grand_total_paise = ?, breakdown_json = ?,
             status = 'AWAITING_PAYMENT', updated_at_ms = ?
         WHERE id = ? AND status = 'DRAFT'`
      )
        .bind(
          reservationId,
          reservationExpiresAtMs,
          cfOrder.cfOrderId,
          cfOrder.paymentSessionId,
          paymentExpiresAtMs,
          freshQuote.grandTotal.amountMinor,
          JSON.stringify(nextEnvelope),
          nowMs,
          session.id
        )
        .run();

      return {
        status: 201,
        body: {
          sessionId: session.id,
          status: "AWAITING_PAYMENT",
          cfOrderId: cfOrder.cfOrderId,
          paymentSessionId: cfOrder.paymentSessionId,
          orderId: null,
          orderNumber: null,
          gstInvoiceNumber: null,
          amount: {
            amountMinor: freshQuote.grandTotal.amountMinor,
            currency: "INR"
          },
          reservationExpiresAt: new Date(reservationExpiresAtMs).toISOString(),
          paymentExpiresAt: new Date(paymentExpiresAtMs).toISOString()
        }
      };
    }
  });

  return {
    statusCode: result.status === 201 ? 201 : 200,
    body: result.body
  };
}

export type FinalizeOutcome =
  | {
      readonly outcome: "PAID";
      readonly orderId: string;
      readonly orderNumber: string;
      readonly gstInvoiceNumber: string;
      readonly archiveVaultR2Key: string;
    }
  | {
      readonly outcome: "LATE_CAPTURE_REFUND_QUEUED";
      readonly refundId: string;
    };

/**
 * Shared atomic order finalizer invoked by Cashfree Webhook, S2S status fallback,
 * Cron reconciler, and COD confirmation. Handles reservation consumption, GST Invoice
 * allocation, WORM Invoice + Purity Certificate sealing, D1 order batch, and outbox alerts.
 */
export async function finalizeCheckoutOrder(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly session: CheckoutSessionRow;
  readonly isCod: boolean;
  readonly capturedAmountPaise: number;
  readonly cfPaymentId: string | null;
  readonly requestId: string;
  readonly execCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly nowMs?: number;
}): Promise<FinalizeOutcome> {
  const nowMs = args.nowMs ?? Date.now();
  const { session } = args;

  if (session.status === "PAID" && session.confirmedOrderId) {
    const existingOrder = await findOrderSummaryFieldsById(
      args.db,
      session.confirmedOrderId
    );
    if (existingOrder) {
      return {
        outcome: "PAID",
        orderId: existingOrder.id,
        orderNumber: existingOrder.orderNumber,
        gstInvoiceNumber: existingOrder.gstInvoiceNumber,
        archiveVaultR2Key: existingOrder.archiveVaultR2Key
      };
    }
  }

  if (!args.isCod && args.capturedAmountPaise !== session.quotedGrandTotalPaise) {
    await writeSecurityEvent(args.env.DB_OPS_AUDIT, {
      eventKind: "WEBHOOK_HMAC_INVALID",
      severity: "CRITICAL",
      actorId: session.customerId,
      route: "/v1/payments/webhooks/cashfree",
      requestId: args.requestId,
      nowMs,
      details: {
        reason: "AMOUNT_MISMATCH",
        sessionId: session.id,
        expectedPaise: session.quotedGrandTotalPaise,
        capturedPaise: args.capturedAmountPaise
      }
    });
    throw new AppError(
      422,
      "UNPROCESSABLE_ENTITY",
      "Captured payment amount does not match checkout session total"
    );
  }

  const envelope = parseCheckoutBreakdown(session.breakdownJson);
  const uniqueVariantIds = [
    ...new Set(envelope.frozenLines.map((l) => l.variantId))
  ];
  const orderId = `ord_${crypto.randomUUID()}`;

  if (!session.reservationId) {
    return handleLateCaptureConflict({
      env: args.env,
      db: args.db,
      session,
      capturedAmountPaise: args.capturedAmountPaise,
      cfPaymentId: args.cfPaymentId,
      requestId: args.requestId,
      execCtx: args.execCtx,
      nowMs
    });
  }

  const consumedVariantIds: string[] = [];
  let consumptionFailed = false;
  for (const variantId of uniqueVariantIds) {
    try {
      await consumeReservationForVariant(
        args.env,
        variantId,
        session.reservationId,
        orderId
      );
      consumedVariantIds.push(variantId);
    } catch {
      consumptionFailed = true;
      break;
    }
  }

  if (consumptionFailed) {
    const unconsumed = uniqueVariantIds.filter(
      (v) => !consumedVariantIds.includes(v)
    );
    await releaseVariantsBestEffort(args.env, unconsumed, session.reservationId);
    return handleLateCaptureConflict({
      env: args.env,
      db: args.db,
      session,
      capturedAmountPaise: args.capturedAmountPaise,
      cfPaymentId: args.cfPaymentId,
      requestId: args.requestId,
      execCtx: args.execCtx,
      nowMs
    });
  }

  const [warehouse, customerRow, keyring] = await Promise.all([
    findDefaultOnlineWarehouseStore(args.db),
    findCustomerById(args.db, session.customerId),
    loadKeyring(args.env.KEYRING_JSON)
  ]);

  if (!warehouse || !customerRow) {
    throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
  }

  const [shippingAddress, panInfo, customerDecrypted] = await Promise.all([
    decryptCheckoutShippingAddress(keyring, session),
    resolveCheckoutPanInfo({
      keyring,
      session,
      customerPanEnc: customerRow.panEnc,
      customerId: customerRow.id
    }),
    decryptCustomerProfile(keyring, customerRow)
  ]);

  // Backfill customer profile PAN if KYC PAN was supplied cleanly on checkout
  if (panInfo.plainPan && !customerRow.panEnc) {
    const profilePanEnc = await encryptPii(
      keyring,
      panInfo.plainPan,
      `customer:${customerRow.id}:pan`
    );
    await args.env.DB_CORE.prepare(
      "UPDATE customers SET pan_enc = ?, updated_at_ms = ? WHERE id = ? AND pan_enc IS NULL"
    )
      .bind(profilePanEnc, nowMs, customerRow.id)
      .run();
  }

  const allocation = await allocateGstDocumentNumber(args.env, {
    kind: "INVOICE",
    gstin: warehouse.gstin,
    idempotencyRef: session.id,
    nowMs
  });
  const gstInvoiceNumber = allocation.documentNumber;
  const orderNumber = `ORD-${toArchiveSafeName(gstInvoiceNumber)}`;

  const [orderShippingEnc, orderPanEnc] = await Promise.all([
    shippingAddress
      ? encryptPii(
          keyring,
          JSON.stringify(shippingAddress),
          `order:${orderId}:shipping_address`
        )
      : Promise.resolve(null),
    panInfo.plainPan
      ? encryptPii(keyring, panInfo.plainPan, `order:${orderId}:pan`)
      : Promise.resolve(null)
  ]);

  const quote = envelope.quote;
  const packet: CanonicalInvoicePacket = {
    schemaVersion: 1,
    documentType: "TAX_INVOICE",
    documentNumber: gstInvoiceNumber,
    fiscalYear: allocation.fiscalYear,
    issuedAtMs: nowMs,
    originalInvoiceNumber: null,
    seller: {
      legalName: "Chandi Heritage Silver Pvt Ltd",
      gstin: warehouse.gstin,
      stateCode: warehouse.stateCode
    },
    buyer: {
      gstin: session.billingGstin,
      stateCode: quote.placeOfSupplyStateCode,
      panEncRef: orderPanEnc
    },
    rateSnapshotId: session.rateSnapshotId,
    isInterState: quote.isInterState,
    lines: envelope.frozenLines.map((frozen, idx) => {
      const qLine = quote.lines[idx]!;
      return {
        title: frozen.title,
        hsnCode: frozen.hsnCode,
        purity: frozen.purity,
        quantity: frozen.quantity,
        grossMg: frozen.grossWeightMg,
        lessMg: frozen.lessWeightMg,
        netMg: frozen.netWeightMg,
        ratePerGramPaise: qLine.ratePerGram.amountMinor,
        metalBasePaise: qLine.metalBase.amountMinor,
        makingChargePaise: qLine.makingCharge.amountMinor,
        stoneChargePaise: qLine.stoneCharge.amountMinor,
        discountPaise: qLine.allocatedDiscount.amountMinor,
        taxablePaise: qLine.taxable.amountMinor,
        cgstBps: qLine.appliedCgstBps,
        sgstBps: qLine.appliedSgstBps,
        igstBps: qLine.appliedIgstBps,
        taxPaise: qLine.tax.amountMinor,
        lineTotalPaise: qLine.lineTotal.amountMinor,
        barcodeTags: frozen.barcodeTag ? [frozen.barcodeTag] : [],
        huidCodes: frozen.huidCode ? [frozen.huidCode] : []
      };
    }),
    totals: {
      subtotalPaise: quote.subtotal.amountMinor,
      discountPaise: quote.discountTotal.amountMinor,
      cgstPaise: quote.cgstTotal.amountMinor,
      sgstPaise: quote.sgstTotal.amountMinor,
      igstPaise: quote.igstTotal.amountMinor,
      grandTotalPaise: quote.grandTotal.amountMinor
    },
    payment: {
      method: args.isCod ? "INSURED_COD" : "CASHFREE_ONLINE",
      gatewayReference: args.isCod ? null : args.cfPaymentId ?? session.cfOrderId
    }
  };

  let invoiceArchive: { r2Key: string; sha256: string };
  try {
    invoiceArchive = await writeInvoicePacket(args.env, packet);
  } catch (err) {
    // Handle retry idempotency if R2 WORM object was already written in a previous interrupted attempt
    if (err instanceof AppError && err.code === "CONFLICT") {
      const existingByInvoice = await args.env.DB_CORE.prepare(
        "SELECT id, order_number, gst_invoice_number, archive_vault_r2_key FROM orders WHERE gst_invoice_number = ? LIMIT 1"
      )
        .bind(gstInvoiceNumber)
        .first<{
          id: string;
          order_number: string;
          gst_invoice_number: string;
          archive_vault_r2_key: string;
        }>();
      if (existingByInvoice) {
        return {
          outcome: "PAID",
          orderId: existingByInvoice.id,
          orderNumber: existingByInvoice.order_number,
          gstInvoiceNumber: existingByInvoice.gst_invoice_number,
          archiveVaultR2Key: existingByInvoice.archive_vault_r2_key
        };
      }
    }
    throw err;
  }

  // Seal immutable Digital Purity Certificate per unique tagged silver piece
  const purityCertKeys: string[] = [];
  for (const frozen of envelope.frozenLines) {
    if (!frozen.pieceId || !frozen.barcodeTag) {
      continue;
    }
    const hm = await findHallmarkByPieceId(args.db, frozen.pieceId);
    const certNo = buildPurityCertificateNumber(
      gstInvoiceNumber,
      frozen.barcodeTag
    );
    const cert: PurityCertificate = {
      schemaVersion: 1,
      certificateNumber: certNo,
      invoiceNumber: gstInvoiceNumber,
      issuedAtMs: nowMs,
      sellerGstin: warehouse.gstin,
      productTitle: frozen.title,
      barcodeTag: frozen.barcodeTag,
      purity: frozen.purity,
      grossMg: frozen.grossWeightMg,
      lessMg: frozen.lessWeightMg,
      netMg: frozen.netWeightMg,
      hallmark: hm
        ? {
            huidCode: hm.huidCode,
            assayCentreName: hm.bisAssayCentreName,
            licenceNo: hm.bisLicenceNo,
            certifiedPurity: hm.certifiedPurity,
            hallmarkedAtMs: hm.hallmarkedAtMs
          }
        : null
    };
    const written = await writePurityCertificate(
      args.env,
      allocation.fiscalYear,
      cert
    );
    purityCertKeys.push(written.r2Key);
  }

  const statements: D1PreparedStatement[] = [
    args.env.DB_CORE.prepare(
      `INSERT INTO orders (
        id, order_number, channel, customer_id, store_id,
        pos_shift_id, pos_terminal_id, staff_id, rate_snapshot_id,
        gst_invoice_number, fiscal_year, seller_gstin, buyer_gstin,
        kyc_pan_enc, place_of_supply_state_code, is_inter_state,
        subtotal_paise, discount_total_paise, shipping_fee_paise,
        cgst_total_paise, sgst_total_paise, igst_total_paise, grand_total_paise,
        payment_status, fulfillment_status, archive_vault_r2_key, archive_sha256,
        adjustments_json, shipping_address_enc, created_at_ms, updated_at_ms
      ) VALUES (?, ?, 'ONLINE', ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', ?, ?, ?, ?, ?, ?)`
    ).bind(
      orderId,
      orderNumber,
      session.customerId,
      warehouse.id,
      session.rateSnapshotId,
      gstInvoiceNumber,
      allocation.fiscalYear,
      warehouse.gstin,
      session.billingGstin,
      orderPanEnc,
      quote.placeOfSupplyStateCode,
      quote.isInterState ? 1 : 0,
      quote.subtotal.amountMinor,
      quote.discountTotal.amountMinor,
      quote.shippingFee.amountMinor,
      quote.cgstTotal.amountMinor,
      quote.sgstTotal.amountMinor,
      quote.igstTotal.amountMinor,
      quote.grandTotal.amountMinor,
      args.isCod ? "PENDING" : "PAID",
      invoiceArchive.r2Key,
      invoiceArchive.sha256,
      JSON.stringify(quote.adjustments),
      orderShippingEnc,
      nowMs,
      nowMs
    )
  ];

  for (let i = 0; i < envelope.frozenLines.length; i++) {
    const frozen = envelope.frozenLines[i]!;
    const qLine = quote.lines[i]!;
    statements.push(
      args.env.DB_CORE.prepare(
        `INSERT INTO order_lines (
          id, order_id, product_id, variant_id, piece_id,
          barcode_tag, huid_code, title_snapshot, hsn_code, purity,
          quantity, unit_gross_weight_mg, unit_less_weight_mg, unit_net_weight_mg,
          applied_rate_per_gram_paise, metal_base_paise, making_charge_paise,
          stone_charge_paise, allocated_discount_paise, taxable_amount_paise,
          applied_cgst_bps, applied_sgst_bps, applied_igst_bps,
          tax_amount_paise, line_total_paise, refunded_qty, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      ).bind(
        `ol_${crypto.randomUUID()}`,
        orderId,
        frozen.productId,
        frozen.variantId,
        frozen.pieceId,
        frozen.barcodeTag,
        frozen.huidCode,
        frozen.title,
        frozen.hsnCode,
        frozen.purity,
        frozen.quantity,
        frozen.grossWeightMg,
        frozen.lessWeightMg,
        frozen.netWeightMg,
        qLine.ratePerGram.amountMinor,
        qLine.metalBase.amountMinor,
        qLine.makingCharge.amountMinor,
        qLine.stoneCharge.amountMinor,
        qLine.allocatedDiscount.amountMinor,
        qLine.taxable.amountMinor,
        qLine.appliedCgstBps,
        qLine.appliedSgstBps,
        qLine.appliedIgstBps,
        qLine.tax.amountMinor,
        qLine.lineTotal.amountMinor,
        nowMs
      )
    );
  }

  if (!args.isCod) {
    statements.push(
      args.env.DB_CORE.prepare(
        `INSERT INTO payment_transactions (
          id, order_id, method, amount_paise, gateway_order_id,
          gateway_payment_id, status, captured_at_ms, created_at_ms
        ) VALUES (?, ?, 'CASHFREE_ONLINE', ?, ?, ?, 'CAPTURED', ?, ?)`
      ).bind(
        `pay_${crypto.randomUUID()}`,
        orderId,
        args.capturedAmountPaise,
        session.cfOrderId,
        args.cfPaymentId,
        nowMs,
        nowMs
      )
    );
  }

  statements.push(
    args.env.DB_CORE.prepare(
      `UPDATE checkout_sessions
       SET status = 'PAID', confirmed_order_id = ?, updated_at_ms = ?
       WHERE id = ? AND status = 'AWAITING_PAYMENT'`
    ).bind(orderId, nowMs, session.id),
    args.env.DB_CORE.prepare(
      "UPDATE carts SET status = 'CONVERTED', updated_at_ms = ? WHERE id = ?"
    ).bind(nowMs, session.cartId),
    args.env.DB_CORE.prepare("DELETE FROM cart_items WHERE cart_id = ?").bind(
      session.cartId
    )
  );

  if (quote.promotion?.applied) {
    statements.push(
      args.env.DB_CORE.prepare(
        "UPDATE promotions SET usage_count = usage_count + 1, updated_at_ms = ? WHERE code = ?"
      ).bind(nowMs, quote.promotion.code)
    );
  }

  await args.env.DB_CORE.batch(statements);

  await commitGstDocumentNumber(args.env, {
    kind: "INVOICE",
    gstin: warehouse.gstin,
    fiscalYear: allocation.fiscalYear,
    sequence: allocation.sequence,
    orderRef: orderId
  });

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "SYSTEM",
    actorId: "checkout-finalizer",
    action: args.isCod ? "ORDER_CONFIRMED_COD" : "ORDER_CONFIRMED_ONLINE",
    entityType: "orders",
    entityId: orderId,
    after: {
      orderNumber,
      gstInvoiceNumber,
      grandTotalPaise: quote.grandTotal.amountMinor,
      archiveVaultR2Key: invoiceArchive.r2Key,
      purityCertKeys
    },
    requestId: args.requestId,
    nowMs
  });

  const outboxInputs = [
    {
      channel: "WHATSAPP" as const,
      templateCode: "ORDER_CONFIRMED_INVOICE",
      recipient: customerDecrypted.profile.phone,
      payload: {
        orderId,
        orderNumber,
        gstInvoiceNumber,
        grandTotalPaise: quote.grandTotal.amountMinor,
        archiveVaultR2Key: invoiceArchive.r2Key,
        purityCertificateKeys: purityCertKeys
      },
      dedupeKey: `order_confirmed_wa:${orderId}`
    },
    ...(customerDecrypted.profile.email
      ? [
          {
            channel: "EMAIL" as const,
            templateCode: "ORDER_CONFIRMED_INVOICE",
            recipient: customerDecrypted.profile.email,
            payload: {
              subject: `Order ${orderNumber} Confirmed — Tax Invoice ${gstInvoiceNumber}`,
              orderId,
              orderNumber,
              gstInvoiceNumber,
              grandTotalPaise: quote.grandTotal.amountMinor,
              archiveVaultR2Key: invoiceArchive.r2Key,
              purityCertificateKeys: purityCertKeys
            },
            dedupeKey: `order_confirmed_email:${orderId}`
          }
        ]
      : [])
  ];

  const insertedOutboxIds = await enqueueNotifications(
    args.env,
    outboxInputs,
    nowMs
  );
  runInBackground(
    args.execCtx,
    dispatchOutboxIdsBestEffort(args.env, insertedOutboxIds, nowMs)
  );

  return {
    outcome: "PAID",
    orderId,
    orderNumber,
    gstInvoiceNumber,
    archiveVaultR2Key: invoiceArchive.r2Key
  };
}

async function handleLateCaptureConflict(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly session: CheckoutSessionRow;
  readonly capturedAmountPaise: number;
  readonly cfPaymentId: string | null;
  readonly requestId: string;
  readonly execCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly nowMs: number;
}): Promise<FinalizeOutcome> {
  const refundId = `ref_late_${args.session.id.replace(/^chk_/, "")}`;
  const cfOrderId =
    args.session.cfOrderId ?? `cf_${args.session.id.replace(/^chk_/, "")}`;

  const adapter = new CashfreeAdapter(args.env);
  await adapter.createRefund({
    cfOrderId,
    refundId,
    refundAmountPaise:
      args.capturedAmountPaise > 0
        ? args.capturedAmountPaise
        : args.session.quotedGrandTotalPaise,
    refundNote: "LATE_CAPTURE_CONFLICT: Silver inventory already released/sold"
  });

  await args.env.DB_CORE.prepare(
    `UPDATE checkout_sessions
     SET status = 'CANCELLED', cf_payment_session_id = ?, updated_at_ms = ?
     WHERE id = ?`
  )
    .bind(refundId, args.nowMs, args.session.id)
    .run();

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "SYSTEM",
    actorId: "checkout-finalizer",
    action: "LATE_CAPTURE_CONFLICT_REFUND_QUEUED",
    entityType: "checkout_sessions",
    entityId: args.session.id,
    after: {
      cfOrderId,
      cfPaymentId: args.cfPaymentId,
      refundId,
      refundAmountPaise: args.capturedAmountPaise
    },
    requestId: args.requestId,
    nowMs: args.nowMs
  });

  const customerRow = await findCustomerById(args.db, args.session.customerId);
  if (customerRow) {
    const keyring = await loadKeyring(args.env.KEYRING_JSON);
    const { profile } = await decryptCustomerProfile(keyring, customerRow);
    const outboxIds = await enqueueNotifications(
      args.env,
      [
        {
          channel: "WHATSAPP",
          templateCode: "LATE_CAPTURE_AUTO_REFUND",
          recipient: profile.phone,
          payload: {
            sessionId: args.session.id,
            refundId,
            amountPaise: args.capturedAmountPaise
          },
          dedupeKey: `late_capture_wa:${args.session.id}`
        }
      ],
      args.nowMs
    );
    runInBackground(
      args.execCtx,
      dispatchOutboxIdsBestEffort(args.env, outboxIds, args.nowMs)
    );
  }

  return { outcome: "LATE_CAPTURE_REFUND_QUEUED", refundId };
}

/**
 * Queries live checkout session confirmation state (`GET /v1/checkout/sessions/:id/status`).
 * If still `AWAITING_PAYMENT`, polls Cashfree S2S (`GET /pg/orders/{cfOrderId}`) so closed-browser
 * or delayed-webhook checkouts confirm immediately without losing payment!
 */
export async function getCheckoutSessionStatusWithS2SFallback(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly customerId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly execCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly nowMs?: number;
}): Promise<CheckoutSessionStatusResponse> {
  const nowMs = args.nowMs ?? Date.now();
  let session = await findCheckoutSessionByIdForCustomer(
    args.db,
    args.sessionId,
    args.customerId
  );
  if (!session) {
    throw new AppError(404, "NOT_FOUND", "Checkout session not found");
  }

  if (session.status === "AWAITING_PAYMENT" && session.cfOrderId) {
    const adapter = new CashfreeAdapter(args.env);
    try {
      const gwStatus = await adapter.getOrderStatus(session.cfOrderId);
      if (gwStatus.orderStatus === "PAID") {
        await finalizeCheckoutOrder({
          env: args.env,
          db: args.db,
          session,
          isCod: false,
          capturedAmountPaise:
            gwStatus.paidAmountPaise ?? session.quotedGrandTotalPaise,
          cfPaymentId: gwStatus.cfPaymentId,
          requestId: args.requestId,
          execCtx: args.execCtx,
          nowMs
        });
        session =
          (await findCheckoutSessionByIdForCustomer(
            args.db,
            args.sessionId,
            args.customerId
          )) ?? session;
      } else if (
        gwStatus.orderStatus === "EXPIRED" ||
        gwStatus.orderStatus === "TERMINATED"
      ) {
        const envelope = parseCheckoutBreakdown(session.breakdownJson);
        if (session.reservationId) {
          await releaseVariantsBestEffort(
            args.env,
            [...new Set(envelope.frozenLines.map((l) => l.variantId))],
            session.reservationId
          );
        }
        await args.env.DB_CORE.prepare(
          "UPDATE checkout_sessions SET status = 'EXPIRED', updated_at_ms = ? WHERE id = ? AND status = 'AWAITING_PAYMENT'"
        )
          .bind(nowMs, session.id)
          .run();
        session =
          (await findCheckoutSessionByIdForCustomer(
            args.db,
            args.sessionId,
            args.customerId
          )) ?? session;
      }
    } catch {
      // Leave status as PENDING on transient S2S gateway network blip
    }
  }

  const order = session.confirmedOrderId
    ? await findOrderSummaryFieldsById(args.db, session.confirmedOrderId)
    : undefined;

  const lateRefundQueued =
    session.status === "CANCELLED" &&
    session.cfPaymentSessionId?.startsWith("ref_late_") === true;

  return {
    sessionId: session.id,
    status: session.status,
    paymentStatus: lateRefundQueued
      ? "LATE_CAPTURE_REFUND_QUEUED"
      : session.status === "PAID"
        ? "PAID"
        : session.status === "EXPIRED" || session.status === "CANCELLED"
          ? "FAILED"
          : "PENDING",
    orderId: order?.id ?? session.confirmedOrderId,
    orderNumber: order?.orderNumber ?? null,
    gstInvoiceNumber: order?.gstInvoiceNumber ?? null,
    archiveVaultR2Key: order?.archiveVaultR2Key ?? null,
    lateCaptureRefundQueued: lateRefundQueued,
    refundId: lateRefundQueued ? session.cfPaymentSessionId : null,
    reservationExpiresAt:
      session.reservationExpiresAtMs !== null
        ? new Date(session.reservationExpiresAtMs).toISOString()
        : null,
    paymentExpiresAt:
      session.paymentExpiresAtMs !== null
        ? new Date(session.paymentExpiresAtMs).toISOString()
        : null
  };
}

/**
 * Bounded `LIMIT 25` cron reconciler for stale `AWAITING_PAYMENT` sessions:
 * confirms paid sessions missed due to lost webhooks or expires timed-out ones cleanly.
 */
export async function reconcileStaleAwaitingCheckoutSessions(
  env: WorkerBindings,
  nowMs = Date.now(),
  limit = 25
): Promise<{ checked: number; confirmed: number; expired: number }> {
  const db = createCoreDb(env);
  const sessions = await listAwaitingCheckoutSessionsBatch(db, limit);
  const adapter = new CashfreeAdapter(env);

  let confirmed = 0;
  let expired = 0;

  for (const session of sessions) {
    if (
      session.paymentExpiresAtMs !== null &&
      session.paymentExpiresAtMs > nowMs
    ) {
      continue;
    }
    if (!session.cfOrderId) {
      continue;
    }

    try {
      const gw = await adapter.getOrderStatus(session.cfOrderId);
      if (gw.orderStatus === "PAID") {
        const res = await finalizeCheckoutOrder({
          env,
          db,
          session,
          isCod: false,
          capturedAmountPaise: gw.paidAmountPaise ?? session.quotedGrandTotalPaise,
          cfPaymentId: gw.cfPaymentId,
          requestId: `cron-reconcile-${session.id}`,
          nowMs
        });
        if (res.outcome === "PAID") confirmed++;
      } else if (
        gw.orderStatus === "EXPIRED" ||
        gw.orderStatus === "TERMINATED" ||
        (session.reservationExpiresAtMs !== null &&
          session.reservationExpiresAtMs <= nowMs)
      ) {
        const envelope = parseCheckoutBreakdown(session.breakdownJson);
        if (session.reservationId) {
          await releaseVariantsBestEffort(
            env,
            [...new Set(envelope.frozenLines.map((l) => l.variantId))],
            session.reservationId
          );
        }
        await env.DB_CORE.prepare(
          "UPDATE checkout_sessions SET status = 'EXPIRED', updated_at_ms = ? WHERE id = ? AND status = 'AWAITING_PAYMENT'"
        )
          .bind(nowMs, session.id)
          .run();
        expired++;
      }
    } catch {
      // Skip until next 5-minute tick
    }
  }

  return { checked: sessions.length, confirmed, expired };
}

export async function markCheckoutSessionFailed(args: {
  readonly env: WorkerBindings;
  readonly cfOrderId: string;
  readonly nowMs: number;
}): Promise<void> {
  const row = await args.env.DB_CORE.prepare(
    "SELECT id, status, reservation_id, breakdown_json FROM checkout_sessions WHERE cf_order_id = ? LIMIT 1"
  )
    .bind(args.cfOrderId)
    .first<{
      id: string;
      status: string;
      reservation_id: string | null;
      breakdown_json: string;
    }>();

  if (!row || row.status !== "AWAITING_PAYMENT") {
    return;
  }
  const envelope = parseCheckoutBreakdown(row.breakdown_json);
  if (row.reservation_id) {
    await releaseVariantsBestEffort(
      args.env,
      [...new Set(envelope.frozenLines.map((l) => l.variantId))],
      row.reservation_id
    );
  }
  await args.env.DB_CORE.prepare(
    "UPDATE checkout_sessions SET status = 'EXPIRED', updated_at_ms = ? WHERE id = ? AND status = 'AWAITING_PAYMENT'"
  )
    .bind(args.nowMs, row.id)
    .run();
}
