export type SilverPurity = "925" | "990" | "999";

export interface WireWeightBreakdown {
  readonly grossMg: number;
  readonly lessMg: number;
  readonly netMg: number;
}

export interface WeightBreakdown {
  readonly grossMg: number;
  readonly lessMg: number;
  readonly netMg: number;
}

export function assertValidWeightBreakdown(weight: WireWeightBreakdown): void {
  if (
    !Number.isSafeInteger(weight.grossMg) ||
    !Number.isSafeInteger(weight.lessMg) ||
    !Number.isSafeInteger(weight.netMg)
  ) {
    throw new RangeError("All weight values must be safe integers in milligrams (mg)");
  }
  if (weight.grossMg <= 0 || weight.lessMg < 0 || weight.netMg <= 0) {
    throw new RangeError("grossMg and netMg must be > 0 and lessMg must be >= 0");
  }
  if (weight.netMg !== weight.grossMg - weight.lessMg) {
    throw new RangeError(
      `Weight invariant violated: netMg (${String(weight.netMg)}) !== grossMg (${String(weight.grossMg)}) - lessMg (${String(weight.lessMg)})`
    );
  }
}

export function fromWireWeight(wire: WireWeightBreakdown): WeightBreakdown {
  assertValidWeightBreakdown(wire);
  return {
    grossMg: wire.grossMg,
    lessMg: wire.lessMg,
    netMg: wire.netMg
  };
}

export function toWireWeight(weight: WeightBreakdown): WireWeightBreakdown {
  assertValidWeightBreakdown(weight);
  return {
    grossMg: weight.grossMg,
    lessMg: weight.lessMg,
    netMg: weight.netMg
  };
}
