import type { WorkerBindings } from "../../bindings";
import {
  createStealthManifestViaEndpoint,
  type CarrierManifestInput,
  type CarrierManifestResult,
  type ShippingCarrierPort
} from "./port";

/** Tier 2 (< ₹4,000 unhallmarked silver): Blue Dart Direct Insured Express. */
export class BlueDartDirectAdapter implements ShippingCarrierPort {
  public readonly tier = "BLUEDART_DIRECT" as const;

  constructor(
    private readonly env: Pick<
      WorkerBindings,
      "BLUEDART_API_URL" | "BLUEDART_API_KEY"
    >
  ) {}

  public createManifest(
    input: CarrierManifestInput
  ): Promise<CarrierManifestResult> {
    return createStealthManifestViaEndpoint({
      tier: this.tier,
      awbPrefix: "BD",
      apiUrl: this.env.BLUEDART_API_URL,
      apiKey: this.env.BLUEDART_API_KEY,
      input
    });
  }
}
