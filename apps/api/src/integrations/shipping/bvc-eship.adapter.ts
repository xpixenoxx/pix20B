import type { WorkerBindings } from "../../bindings";
import {
  createStealthManifestViaEndpoint,
  type CarrierManifestInput,
  type CarrierManifestResult,
  type ShippingCarrierPort
} from "./port";

/** Tier 1A (>= ₹4,000 or hallmarked precious silver): BVC eSHIP. */
export class BvcEshipAdapter implements ShippingCarrierPort {
  public readonly tier = "BVC_ESHIP" as const;

  constructor(
    private readonly env: Pick<WorkerBindings, "BVC_API_URL" | "BVC_API_KEY">
  ) {}

  public createManifest(
    input: CarrierManifestInput
  ): Promise<CarrierManifestResult> {
    return createStealthManifestViaEndpoint({
      tier: this.tier,
      awbPrefix: "BVC",
      apiUrl: this.env.BVC_API_URL,
      apiKey: this.env.BVC_API_KEY,
      input
    });
  }
}
