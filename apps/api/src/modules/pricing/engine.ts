import type { SilverPurity } from "@silver/domain";

export type MakingChargeModeKind =
  | "PER_GRAM_PAISE"
  | "FLAT_PAISE"
  | "PERCENT_BPS";

export type PromotionKind =
  | "FLAT_PAISE"
  | "PERCENT_BPS"
  | "MAKING_CHARGE_PERCENT_BPS";

export interface EngineLineInput {
  readonly variantId: string;
  readonly title: string;
  readonly purity: SilverPurity;
  readonly hsnCode: string;
  readonly quantity: number;
  readonly grossWeightMg: number;
  readonly lessWeightMg: number;
  readonly netWeightMg: number;
  readonly makingChargeMode: MakingChargeModeKind;
  readonly makingChargeValue: number;
  readonly makingChargeOverridePaise: number | null;
  readonly stoneChargePaise: number;
}

export interface TaxRateBps {
  readonly cgstBps: number;
  readonly sgstBps: number;
  readonly igstBps: number;
}

export interface PromotionInput {
  readonly code: string;
  readonly discountKind: PromotionKind;
  readonly discountValue: number;
  readonly minOrderPaise: number;
  readonly maxDiscountPaise: number | null;
}

export interface EngineInput {
  readonly lines: readonly EngineLineInput[];
  readonly ratePerGramByPurity: Readonly<Record<SilverPurity, number>>;
  readonly taxByHsn: ReadonlyMap<string, TaxRateBps>;
  readonly isInterState: boolean;
  readonly promotion: PromotionInput | null;
  readonly panThresholdPaise: number;
  readonly maxCashTenderPaise: number;
}

export interface EngineLineResult {
  readonly variantId: string;
  readonly quantity: number;
  readonly ratePerGramPaise: number;
  readonly unitMetalBasePaise: number;
  readonly unitMakingChargePaise: number;
  readonly unitStoneChargePaise: number;
  readonly metalBasePaise: number;
  readonly makingChargePaise: number;
  readonly stoneChargePaise: number;
  readonly lineSubtotalPaise: number;
  readonly allocatedDiscountPaise: number;
  readonly taxablePaise: number;
  readonly appliedCgstBps: number;
  readonly appliedSgstBps: number;
  readonly appliedIgstBps: number;
  readonly cgstPaise: number;
  readonly sgstPaise: number;
  readonly igstPaise: number;
  readonly taxPaise: number;
  readonly lineTotalPaise: number;
}

export type EnginePromotionReason = "MIN_ORDER_NOT_MET";

export interface EngineResult {
  readonly lines: readonly EngineLineResult[];
  readonly metalBaseTotalPaise: number;
  readonly makingChargeTotalPaise: number;
  readonly stoneChargeTotalPaise: number;
  readonly subtotalPaise: number;
  readonly discountTotalPaise: number;
  readonly promotionApplied: boolean;
  readonly promotionReason: EnginePromotionReason | null;
  readonly cgstTotalPaise: number;
  readonly sgstTotalPaise: number;
  readonly igstTotalPaise: number;
  readonly grandTotalPaise: number;
  readonly kycPanRequired: boolean;
  readonly cashTenderAllowed: boolean;
}

function assertSafeInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
}

/**
 * round-half-up of (a * b / divisor) using exact BigInt integer math
 * (zero float error and zero 53-bit product overflow even at 10-year scale).
 */
export function mulDivRound(a: number, b: number, divisor: number): number {
  assertSafeInt(a, "mulDivRound.a");
  assertSafeInt(b, "mulDivRound.b");
  if (!Number.isSafeInteger(divisor) || divisor <= 0) {
    throw new RangeError("mulDivRound.divisor must be a positive safe integer");
  }
  const num = BigInt(a) * BigInt(b);
  const den = BigInt(divisor);
  const rounded = Number((2n * num + den) / (2n * den));
  assertSafeInt(rounded, "mulDivRound.result");
  return rounded;
}

/**
 * Distributes `total` across `weights` proportionally using the largest-remainder method,
 * guaranteeing sum(result) === total exactly (no lost or invented paise).
 */
export function allocateProportionally(
  total: number,
  weights: readonly number[]
): number[] {
  assertSafeInt(total, "allocate.total");
  const weightSum = weights.reduce((acc, w) => acc + BigInt(w), 0n);
  if (weightSum === 0n || total === 0) {
    return weights.map(() => 0);
  }
  const totalBig = BigInt(total);
  const base = weights.map((w) => (totalBig * BigInt(w)) / weightSum);
  const remainders = weights.map((w, index) => ({
    index,
    rem: (totalBig * BigInt(w)) % weightSum
  }));
  let leftover = totalBig - base.reduce((acc, v) => acc + v, 0n);
  remainders.sort((x, y) =>
    x.rem === y.rem ? x.index - y.index : x.rem > y.rem ? -1 : 1
  );
  const result = base.map((v) => Number(v));
  for (const entry of remainders) {
    if (leftover <= 0n) {
      break;
    }
    result[entry.index] = (result[entry.index] ?? 0) + 1;
    leftover -= 1n;
  }
  return result;
}

function computeMakingCharge(
  line: EngineLineInput,
  unitMetalBasePaise: number
): number {
  if (line.makingChargeOverridePaise !== null) {
    return line.makingChargeOverridePaise;
  }
  switch (line.makingChargeMode) {
    case "PER_GRAM_PAISE":
      return mulDivRound(line.netWeightMg, line.makingChargeValue, 1000);
    case "FLAT_PAISE":
      return line.makingChargeValue;
    case "PERCENT_BPS":
      return mulDivRound(unitMetalBasePaise, line.makingChargeValue, 10_000);
  }
}

export function computeQuote(input: EngineInput): EngineResult {
  if (input.lines.length === 0) {
    throw new RangeError("computeQuote requires at least one line");
  }

  const priced = input.lines.map((line) => {
    if (line.netWeightMg !== line.grossWeightMg - line.lessWeightMg) {
      throw new RangeError(`Weight invariant broken for ${line.variantId}`);
    }
    assertSafeInt(line.quantity, "quantity");
    const ratePerGramPaise = input.ratePerGramByPurity[line.purity];
    const unitMetalBasePaise = mulDivRound(
      line.netWeightMg,
      ratePerGramPaise,
      1000
    );
    const unitMakingChargePaise = computeMakingCharge(line, unitMetalBasePaise);
    const unitStoneChargePaise = line.stoneChargePaise;
    const unitTotal =
      unitMetalBasePaise + unitMakingChargePaise + unitStoneChargePaise;
    return {
      line,
      ratePerGramPaise,
      unitMetalBasePaise,
      unitMakingChargePaise,
      unitStoneChargePaise,
      metalBasePaise: unitMetalBasePaise * line.quantity,
      makingChargePaise: unitMakingChargePaise * line.quantity,
      stoneChargePaise: unitStoneChargePaise * line.quantity,
      lineSubtotalPaise: unitTotal * line.quantity
    };
  });

  const metalBaseTotalPaise = priced.reduce((a, p) => a + p.metalBasePaise, 0);
  const makingChargeTotalPaise = priced.reduce(
    (a, p) => a + p.makingChargePaise,
    0
  );
  const stoneChargeTotalPaise = priced.reduce(
    (a, p) => a + p.stoneChargePaise,
    0
  );
  const subtotalPaise = priced.reduce((a, p) => a + p.lineSubtotalPaise, 0);

  // Promotion
  let discountTotalPaise = 0;
  let promotionApplied = false;
  let promotionReason: EnginePromotionReason | null = null;
  let weights: number[] = priced.map(() => 0);

  if (input.promotion) {
    const promo = input.promotion;
    if (subtotalPaise < promo.minOrderPaise) {
      promotionReason = "MIN_ORDER_NOT_MET";
    } else {
      let raw: number;
      let discountBase: number;
      switch (promo.discountKind) {
        case "FLAT_PAISE":
          raw = promo.discountValue;
          discountBase = subtotalPaise;
          weights = priced.map((p) => p.lineSubtotalPaise);
          break;
        case "PERCENT_BPS":
          raw = mulDivRound(subtotalPaise, promo.discountValue, 10_000);
          discountBase = subtotalPaise;
          weights = priced.map((p) => p.lineSubtotalPaise);
          break;
        case "MAKING_CHARGE_PERCENT_BPS":
          raw = mulDivRound(
            makingChargeTotalPaise,
            promo.discountValue,
            10_000
          );
          discountBase = makingChargeTotalPaise;
          weights = priced.map((p) => p.makingChargePaise);
          break;
      }
      let capped = Math.min(raw, discountBase);
      if (promo.maxDiscountPaise !== null) {
        capped = Math.min(capped, promo.maxDiscountPaise);
      }
      discountTotalPaise = capped;
      promotionApplied = capped > 0;
    }
  }

  const allocations = allocateProportionally(discountTotalPaise, weights);

  const lines: EngineLineResult[] = priced.map((p, index) => {
    const allocatedDiscountPaise = allocations[index] ?? 0;
    const taxablePaise = p.lineSubtotalPaise - allocatedDiscountPaise;
    const rate = input.taxByHsn.get(p.line.hsnCode);
    if (!rate) {
      throw new RangeError(`No GST schedule resolved for HSN ${p.line.hsnCode}`);
    }
    const appliedCgstBps = input.isInterState ? 0 : rate.cgstBps;
    const appliedSgstBps = input.isInterState ? 0 : rate.sgstBps;
    const appliedIgstBps = input.isInterState ? rate.igstBps : 0;
    const cgstPaise = mulDivRound(taxablePaise, appliedCgstBps, 10_000);
    const sgstPaise = mulDivRound(taxablePaise, appliedSgstBps, 10_000);
    const igstPaise = mulDivRound(taxablePaise, appliedIgstBps, 10_000);
    const taxPaise = cgstPaise + sgstPaise + igstPaise;
    return {
      variantId: p.line.variantId,
      quantity: p.line.quantity,
      ratePerGramPaise: p.ratePerGramPaise,
      unitMetalBasePaise: p.unitMetalBasePaise,
      unitMakingChargePaise: p.unitMakingChargePaise,
      unitStoneChargePaise: p.unitStoneChargePaise,
      metalBasePaise: p.metalBasePaise,
      makingChargePaise: p.makingChargePaise,
      stoneChargePaise: p.stoneChargePaise,
      lineSubtotalPaise: p.lineSubtotalPaise,
      allocatedDiscountPaise,
      taxablePaise,
      appliedCgstBps,
      appliedSgstBps,
      appliedIgstBps,
      cgstPaise,
      sgstPaise,
      igstPaise,
      taxPaise,
      lineTotalPaise: taxablePaise + taxPaise
    };
  });

  const cgstTotalPaise = lines.reduce((a, l) => a + l.cgstPaise, 0);
  const sgstTotalPaise = lines.reduce((a, l) => a + l.sgstPaise, 0);
  const igstTotalPaise = lines.reduce((a, l) => a + l.igstPaise, 0);
  const grandTotalPaise = lines.reduce((a, l) => a + l.lineTotalPaise, 0);

  return {
    lines,
    metalBaseTotalPaise,
    makingChargeTotalPaise,
    stoneChargeTotalPaise,
    subtotalPaise,
    discountTotalPaise,
    promotionApplied,
    promotionReason,
    cgstTotalPaise,
    sgstTotalPaise,
    igstTotalPaise,
    grandTotalPaise,
    kycPanRequired: grandTotalPaise >= input.panThresholdPaise,
    cashTenderAllowed: grandTotalPaise <= input.maxCashTenderPaise
  };
}
