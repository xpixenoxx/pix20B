import { z } from "zod";
import {
  RateFeedError,
  type FetchFn,
  type MetalRateFeedPort,
  type RateTick
} from "./port";

const SpotSchema = z.object({
  symbol: z.literal("XAG"),
  price: z.number().positive().finite()
});

const FxSchema = z.object({
  result: z.literal("success"),
  rates: z.object({ INR: z.number().positive().finite() })
});

const REQUEST_TIMEOUT_MS = 4000;

const defaultFetch: FetchFn = (input, init) => fetch(input, init);

/**
 * Independent secondary feed (no API key): gold-api.com XAG spot in USD/oz,
 * converted with open.er-api.com USD->INR. Used for divergence cross-checks and as a
 * failover when the primary feed is unavailable.
 */
export class SecondarySpotAdapter implements MetalRateFeedPort {
  public readonly source = "SECONDARY_SPOT" as const;
  private readonly fetchFn: FetchFn;

  constructor(fetchFn: FetchFn = defaultFetch) {
    this.fetchFn = fetchFn;
  }

  private async getJson(url: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch {
      throw new RateFeedError(this.source, "UPSTREAM_TIMEOUT", "Secondary feed request failed or timed out");
    }
    if (!response.ok) {
      throw new RateFeedError(
        this.source,
        "UPSTREAM_TIMEOUT",
        `Secondary feed responded with HTTP ${String(response.status)}`
      );
    }
    try {
      return await response.json();
    } catch {
      throw new RateFeedError(this.source, "SCHEMA_INVALID", "Secondary feed returned non-JSON body");
    }
  }

  async fetchTick(nowMs: number): Promise<RateTick> {
    const [spotRaw, fxRaw] = await Promise.all([
      this.getJson("https://api.gold-api.com/price/XAG"),
      this.getJson("https://open.er-api.com/v6/latest/USD")
    ]);
    const spot = SpotSchema.safeParse(spotRaw);
    const fx = FxSchema.safeParse(fxRaw);
    if (!spot.success || !fx.success) {
      throw new RateFeedError(this.source, "SCHEMA_INVALID", "Secondary feed response failed schema validation");
    }
    return {
      source: this.source,
      spotXagInrPaisePerTroyOz: Math.round(spot.data.price * fx.data.rates.INR * 100),
      fetchedAtMs: nowMs
    };
  }
}
