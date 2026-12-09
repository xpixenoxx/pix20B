import type { WorkerBindings } from "../../bindings";
import {
  createStealthManifestViaEndpoint,
  type CarrierManifestInput,
  type CarrierManifestResult,
  type ShippingCarrierPort
} from "./port";

/** Tier 1B (>= ₹15,000 heavy silver sets/idols): Sequel247 vaulted custody. */
export class Sequel247Adapter implements ShippingCarrierPort {
  public readonly tier = "SEQUEL247" as const;

  constructor(
    private readonly env: Pick<
      WorkerBindings,
      "SEQUEL_API_URL" | "SEQUEL_API_KEY"
    >
  ) {}

  public createManifest(
    input: CarrierManifestInput
  ): Promise<CarrierManifestResult> {
    return createStealthManifestViaEndpoint({
      tier: this.tier,
      awbPrefix: "SEQ",
      apiUrl: this.env.SEQUEL_API_URL,
      apiKey: this.env.SEQUEL_API_KEY,
      input
    });
  }
}
