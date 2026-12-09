import type {
  CurrentMetalRateResponse,
  PriceAdjustment,
  PricingQuoteResponse,
  QuoteLine
} from "@silver/api-contracts";
import type { EngineLineResult, EngineResult } from "./engine";
import type { RateSnapshotRow } from "./repository";

export function toMoney(amountMinor: number) {
  return { amountMinor, currency: "INR" as const };
}

export interface MappedLineMeta {
  readonly title: string;
  readonly purity: "925" | "990" | "999";
  readonly hsnCode: string;
  readonly grossWeightMg: number;
  readonly lessWeightMg: number;
  readonly netWeightMg: number;
}

export function mapQuoteLine(
  line: EngineLineResult,
  meta: MappedLineMeta
): QuoteLine {
  return {
    variantId: line.variantId,
    title: meta.title,
    purity: meta.purity,
    hsnCode: meta.hsnCode,
    quantity: line.quantity,
    unitWeight: {
      grossMg: meta.grossWeightMg,
      lessMg: meta.lessWeightMg,
      netMg: meta.netWeightMg
    },
    ratePerGram: toMoney(line.ratePerGramPaise),
    metalBase: toMoney(line.metalBasePaise),
    makingCharge: toMoney(line.makingChargePaise),
    stoneCharge: toMoney(line.stoneChargePaise),
    allocatedDiscount: toMoney(line.allocatedDiscountPaise),
    taxable: toMoney(line.taxablePaise),
    appliedCgstBps: line.appliedCgstBps,
    appliedSgstBps: line.appliedSgstBps,
    appliedIgstBps: line.appliedIgstBps,
    tax: toMoney(line.taxPaise),
    lineTotal: toMoney(line.lineTotalPaise)
  };
}

export function buildAdjustments(
  result: EngineResult,
  isInterState: boolean,
  promoCode: string | null
): PriceAdjustment[] {
  const adjustments: PriceAdjustment[] = [
    {
      kind: "METAL_BASE",
      label: "Silver metal value",
      amount: toMoney(result.metalBaseTotalPaise)
    },
    {
      kind: "MAKING_CHARGE",
      label: "Making charges",
      amount: toMoney(result.makingChargeTotalPaise)
    }
  ];
  if (result.stoneChargeTotalPaise > 0) {
    adjustments.push({
      kind: "STONE_CHARGE",
      label: "Stone charges",
      amount: toMoney(result.stoneChargeTotalPaise)
    });
  }
  if (result.discountTotalPaise > 0) {
    adjustments.push({
      kind: "PROMO_DISCOUNT",
      label: promoCode ? `Promo discount (${promoCode})` : "Promo discount",
      amount: toMoney(-result.discountTotalPaise)
    });
  }
  if (isInterState) {
    adjustments.push({
      kind: "IGST",
      label: "IGST",
      amount: toMoney(result.igstTotalPaise)
    });
  } else {
    adjustments.push(
      { kind: "CGST", label: "CGST", amount: toMoney(result.cgstTotalPaise) },
      { kind: "SGST", label: "SGST", amount: toMoney(result.sgstTotalPaise) }
    );
  }
  return adjustments;
}

export function mapRateSnapshot(
  snapshot: RateSnapshotRow
): PricingQuoteResponse["rateSnapshot"] {
  return {
    id: snapshot.id,
    validUntil: new Date(snapshot.validUntilMs).toISOString(),
    silver999PerGram: toMoney(snapshot.silver999PaisePerGram),
    silver990PerGram: toMoney(snapshot.silver990PaisePerGram),
    silver925PerGram: toMoney(snapshot.silver925PaisePerGram)
  };
}

export function mapCurrentMetalRate(
  snapshot: RateSnapshotRow
): CurrentMetalRateResponse {
  return {
    snapshotId: snapshot.id,
    source: snapshot.source,
    isManualLock: snapshot.isManualLock === 1,
    effectiveFrom: new Date(snapshot.effectiveFromMs).toISOString(),
    validUntil: new Date(snapshot.validUntilMs).toISOString(),
    silver999PerGram: toMoney(snapshot.silver999PaisePerGram),
    silver990PerGram: toMoney(snapshot.silver990PaisePerGram),
    silver925PerGram: toMoney(snapshot.silver925PaisePerGram)
  };
}
