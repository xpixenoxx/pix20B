import type {
  CurrentMetalRateResponse,
  PricingQuoteRequest,
  PricingQuoteResponse,
  WireValidationIssue
} from "@silver/api-contracts";
import type { WorkerBindings } from "../../bindings";
import { createCoreDb, type CoreDb } from "../../db/core-client";
import { AppError } from "../../lib/errors";
import {
  computeQuote,
  type PromotionInput,
  type TaxRateBps
} from "./engine";
import {
  buildAdjustments,
  mapCurrentMetalRate,
  mapQuoteLine,
  mapRateSnapshot,
  toMoney
} from "./mapper";
import {
  getActiveRateSnapshot,
  getActiveVariantsWithProducts,
  getComplianceConfig,
  getLatestRateSnapshot,
  getPincode,
  getPromotionByCode,
  getRateSnapshotById,
  getTaxSchedule,
  type PromotionRow
} from "./repository";

type PromotionOutcome = NonNullable<PricingQuoteResponse["promotion"]>;
type PromotionReason = NonNullable<PromotionOutcome["reason"]>;

function checkPromotionEligibility(
  promo: PromotionRow | undefined,
  nowMs: number
): PromotionReason | null {
  if (!promo) return "NOT_FOUND";
  if (promo.isActive !== 1) return "INACTIVE";
  if (nowMs < promo.startsAtMs) return "NOT_STARTED";
  if (promo.endsAtMs !== null && nowMs >= promo.endsAtMs) return "EXPIRED";
  if (promo.usageLimitTotal !== null && promo.usageCount >= promo.usageLimitTotal) {
    return "USAGE_LIMIT_REACHED";
  }
  return null;
}

/**
 * Stateless authoritative price quote. Never mutates cart/checkout state and
 * never trusts any client-supplied price, weight, or tax value.
 */
export async function buildQuote(
  env: WorkerBindings,
  request: PricingQuoteRequest,
  nowMs: number
): Promise<PricingQuoteResponse> {
  const db = createCoreDb(env);

  const config = await getComplianceConfig(db);
  if (!config) {
    throw new AppError(503, "SERVICE_UNAVAILABLE", "Compliance configuration is not initialised");
  }

  const snapshot = request.rateSnapshotId
    ? await getRateSnapshotById(db, request.rateSnapshotId)
    : await getActiveRateSnapshot(db, nowMs);
  if (
    !snapshot ||
    snapshot.effectiveFromMs > nowMs ||
    snapshot.validUntilMs <= nowMs
  ) {
    throw new AppError(
      409,
      "RATE_SNAPSHOT_EXPIRED",
      "The silver rate snapshot has expired; request a fresh quote"
    );
  }

  const pin = await getPincode(db, request.pincode);
  if (!pin || pin.isServiceable !== 1) {
    throw new AppError(422, "UNPROCESSABLE_ENTITY", "Delivery is not available for this pincode", [
      { path: "pincode", message: "Pincode is not serviceable" }
    ]);
  }

  const variantRows = await getActiveVariantsWithProducts(
    db,
    request.items.map((i) => i.variantId)
  );
  const variantById = new Map(variantRows.map((v) => [v.variantId, v]));
  const missing: WireValidationIssue[] = [];
  request.items.forEach((item, index) => {
    if (!variantById.has(item.variantId)) {
      missing.push({
        path: `items.${String(index)}.variantId`,
        message: "Unknown or unavailable variant"
      });
    }
  });
  if (missing.length > 0) {
    throw new AppError(422, "UNPROCESSABLE_ENTITY", "One or more items are unavailable", missing);
  }

  const hsnCodes = [...new Set(variantRows.map((v) => v.hsnCode))];
  const taxByHsn = new Map<string, TaxRateBps>();
  for (const hsn of hsnCodes) {
    const schedule = await getTaxSchedule(db, hsn, nowMs);
    if (!schedule) {
      throw new AppError(503, "SERVICE_UNAVAILABLE", "Tax schedule is not configured for this item");
    }
    taxByHsn.set(hsn, {
      cgstBps: schedule.cgstBps,
      sgstBps: schedule.sgstBps,
      igstBps: schedule.igstBps
    });
  }

  // Promotion resolution (invalid coupons never fail the quote; they report why)
  let promotionInput: PromotionInput | null = null;
  let promotionOutcome: PromotionOutcome | null = null;
  const couponCode = request.couponCode?.trim().toUpperCase();
  if (couponCode) {
    const promo = await getPromotionByCode(db, couponCode);
    const reason = checkPromotionEligibility(promo, nowMs);
    if (reason !== null || !promo) {
      promotionOutcome = { code: couponCode, applied: false, reason: reason ?? "NOT_FOUND" };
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

  const isInterState = pin.stateCode !== config.defaultSellerStateCode;

  const engineLines = request.items.map((item) => {
    const v = variantById.get(item.variantId);
    if (!v) {
      throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
    }
    return {
      variantId: v.variantId,
      title: v.productTitle,
      purity: v.purity,
      hsnCode: v.hsnCode,
      quantity: item.quantity,
      grossWeightMg: v.grossWeightMg,
      lessWeightMg: v.lessWeightMg,
      netWeightMg: v.netWeightMg,
      makingChargeMode: v.makingChargeMode,
      makingChargeValue: v.makingChargeValue,
      makingChargeOverridePaise: v.makingChargeOverridePaise,
      stoneChargePaise: v.stoneChargePaise
    };
  });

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
    adjustments: buildAdjustments(result, isInterState, promotionInput?.code ?? null),
    promotion: promotionOutcome,
    placeOfSupplyStateCode: pin.stateCode,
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

/**
 * Returns the active silver bullion rate snapshot for Storefront browsing.
 * Falls back gracefully to the latest published snapshot if feeds are temporarily stale
 * so public catalogue browsing stays 100% online ("Zero-Broken-Website" law).
 */
export async function getCurrentRateForStorefront(
  db: CoreDb,
  nowMs: number
): Promise<CurrentMetalRateResponse> {
  const active =
    (await getActiveRateSnapshot(db, nowMs)) ??
    (await getLatestRateSnapshot(db));
  if (!active) {
    throw new AppError(
      503,
      "SERVICE_UNAVAILABLE",
      "Silver bullion rate snapshot is not initialised"
    );
  }
  return mapCurrentMetalRate(active);
}
