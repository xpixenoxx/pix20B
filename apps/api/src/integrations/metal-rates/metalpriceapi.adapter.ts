import { z } from "zod";
import {
  RateFeedError,
  type FetchFn,
  type MetalRateFeedPort,
  type RateTick
} from "./port";

const MetalpriceResponseSchema = z.object({
  success: z.literal(true),
  base: z.string(),
  rates: z.object({ INR: z.number().positive().finite() })
});

const REQUEST_TIMEOUT_MS = 4000;

const defaultFetch: FetchFn = (input, init) => fetch(input, init);

/**
 * Primary feed: MetalpriceAPI (https://metalpriceapi.com). With base=XAG the returned
 * rates.INR is the price of 1 troy ounce of silver in INR (float rupees) which we convert
 * to integer paise exactly once at this boundary.
 */
export class MetalpriceApiAdapter implements MetalRateFeedPort {
  public readonly source = "METALPRICE_API" as const;
  private readonly apiKey: string;
  private readonly fetchFn: FetchFn;
  private readonly baseUrl: string;

  constructor(
    apiKey: string,
    fetchFn: FetchFn = defaultFetch,
    baseUrl = "https://api.metalpriceapi.com"
  ) {
    this.apiKey = apiKey;
    this.fetchFn = fetchFn;
    this.baseUrl = baseUrl;
  }

  async fetchTick(nowMs: number): Promise<RateTick> {
    const url = `${this.baseUrl}/v1/latest?api_key=${encodeURIComponent(this.apiKey)}&base=XAG&currencies=INR`;
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch {
      throw new RateFeedError(this.source, "UPSTREAM_TIMEOUT", "MetalpriceAPI request failed or timed out");
    }
    if (!response.ok) {
      throw new RateFeedError(
        this.source,
        "UPSTREAM_TIMEOUT",
        `MetalpriceAPI responded with HTTP ${String(response.status)}`
      );
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new RateFeedError(this.source, "SCHEMA_INVALID", "MetalpriceAPI returned non-JSON body");
    }
    const parsed = MetalpriceResponseSchema.safeParse(json);
    if (!parsed.success || parsed.data.base !== "XAG") {
      throw new RateFeedError(this.source, "SCHEMA_INVALID", "MetalpriceAPI response failed schema validation");
    }
    return {
      source: this.source,
      spotXagInrPaisePerTroyOz: Math.round(parsed.data.rates.INR * 100),
      fetchedAtMs: nowMs
    };
  }
}
