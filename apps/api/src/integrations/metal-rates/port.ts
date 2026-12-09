export type RateFeedSource = "METALPRICE_API" | "SECONDARY_SPOT";

export interface RateTick {
  readonly source: RateFeedSource;
  /** INR paise per 1 troy ounce of pure silver (XAG). */
  readonly spotXagInrPaisePerTroyOz: number;
  readonly fetchedAtMs: number;
}

export type RateFeedErrorKind = "UPSTREAM_TIMEOUT" | "SCHEMA_INVALID";

export class RateFeedError extends Error {
  public readonly kind: RateFeedErrorKind;
  public readonly source: RateFeedSource;

  constructor(source: RateFeedSource, kind: RateFeedErrorKind, message: string) {
    super(message);
    this.name = "RateFeedError";
    this.source = source;
    this.kind = kind;
  }
}

export interface MetalRateFeedPort {
  readonly source: RateFeedSource;
  fetchTick(nowMs: number): Promise<RateTick>;
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** Troy ounce = 31.1034768 g, expressed as the integer ratio 311034768 / 10_000_000. */
const TROY_OZ_NUMERATOR = 311_034_768n;
const TROY_OZ_DENOMINATOR = 10_000_000n;
const BPS_SCALE = 10_000n;

export interface SilverRates {
  readonly silver999PaisePerGram: number;
  readonly silver990PaisePerGram: number;
  readonly silver925PaisePerGram: number;
}

function roundDivBigInt(numerator: bigint, denominator: bigint): number {
  return Number((2n * numerator + denominator) / (2n * denominator));
}

/**
 * Converts global XAG/INR spot (paise per troy oz) into Indian per-gram integer paise rates,
 * applying India import duty and local bullion spread (basis points) in one exact rational step
 * (zero intermediate rounding drift and zero 53-bit overflow).
 */
export function computeSilverRates(
  spotXagInrPaisePerTroyOz: number,
  dutyBps: number,
  spreadBps: number
): SilverRates {
  if (
    !Number.isSafeInteger(spotXagInrPaisePerTroyOz) ||
    spotXagInrPaisePerTroyOz < 0
  ) {
    throw new RangeError(
      "spot must be a non-negative safe integer (paise per troy oz)"
    );
  }
  const p999 = roundDivBigInt(
    BigInt(spotXagInrPaisePerTroyOz) *
      TROY_OZ_DENOMINATOR *
      (BPS_SCALE + BigInt(dutyBps)) *
      (BPS_SCALE + BigInt(spreadBps)),
    TROY_OZ_NUMERATOR * BPS_SCALE * BPS_SCALE
  );
  const p999Big = BigInt(p999);
  return {
    silver999PaisePerGram: p999,
    silver990PaisePerGram: roundDivBigInt(p999Big * 990n, 1000n),
    silver925PaisePerGram: roundDivBigInt(p999Big * 925n, 1000n)
  };
}

export interface CircuitBreakerConfig {
  readonly indiaDutyBps: number;
  readonly localBullionSpreadBps: number;
  readonly minCostFloor999PaisePerGram: number;
  readonly maxStepChangeBps: number;
  readonly maxFeedDivergenceBps: number;
}

export type BreakerViolationKind =
  | "BELOW_COST_FLOOR"
  | "MAX_STEP_EXCEEDED"
  | "FEED_DIVERGENCE";

export interface BreakerViolation {
  readonly kind: BreakerViolationKind;
  readonly observed999PaisePerGram: number;
  readonly reference999PaisePerGram: number | null;
  readonly deviationBps: number | null;
}

export interface BreakerDecision {
  readonly approved: boolean;
  readonly rates: SilverRates;
  readonly violations: readonly BreakerViolation[];
}

function deviationBps(observed: number, reference: number): number {
  if (reference <= 0) {
    return 10_000;
  }
  return roundDivBigInt(
    BigInt(Math.abs(observed - reference)) * 10_000n,
    BigInt(reference)
  );
}

/**
 * 3-switch circuit breaker. A tick is only auto-published if ALL switches pass:
 * 1. Price is not below the configured minimum cost floor (999, paise/gram).
 * 2. Single-tick move vs the last published rate does not exceed max_step_change_bps.
 * 3. Primary and secondary feeds do not diverge by more than max_feed_divergence_bps.
 */
export function evaluateRateTick(args: {
  readonly primarySpotPaisePerOz: number;
  readonly secondarySpotPaisePerOz: number | null;
  readonly last999PaisePerGram: number | null;
  readonly config: CircuitBreakerConfig;
}): BreakerDecision {
  const { config } = args;
  const rates = computeSilverRates(
    args.primarySpotPaisePerOz,
    config.indiaDutyBps,
    config.localBullionSpreadBps
  );
  const observed = rates.silver999PaisePerGram;
  const violations: BreakerViolation[] = [];

  if (observed < config.minCostFloor999PaisePerGram) {
    violations.push({
      kind: "BELOW_COST_FLOOR",
      observed999PaisePerGram: observed,
      reference999PaisePerGram: config.minCostFloor999PaisePerGram,
      deviationBps: null
    });
  }

  if (args.last999PaisePerGram !== null) {
    const stepBps = deviationBps(observed, args.last999PaisePerGram);
    if (stepBps > config.maxStepChangeBps) {
      violations.push({
        kind: "MAX_STEP_EXCEEDED",
        observed999PaisePerGram: observed,
        reference999PaisePerGram: args.last999PaisePerGram,
        deviationBps: stepBps
      });
    }
  }

  if (args.secondarySpotPaisePerOz !== null) {
    const secondary999 = computeSilverRates(
      args.secondarySpotPaisePerOz,
      config.indiaDutyBps,
      config.localBullionSpreadBps
    ).silver999PaisePerGram;
    const divBps = deviationBps(observed, secondary999);
    if (divBps > config.maxFeedDivergenceBps) {
      violations.push({
        kind: "FEED_DIVERGENCE",
        observed999PaisePerGram: observed,
        reference999PaisePerGram: secondary999,
        deviationBps: divBps
      });
    }
  }

  return { approved: violations.length === 0, rates, violations };
}
