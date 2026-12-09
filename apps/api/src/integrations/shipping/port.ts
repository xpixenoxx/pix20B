import type { CarrierTierDto, StealthAwbLabel } from "@silver/api-contracts";

/** Terms strictly forbidden on outer precious-silver parcel labels to prevent theft. */
export const FORBIDDEN_STEALTH_PATTERN =
  /\b(?:silver|925|990|999|sterling|jewellery|jewelry|bullion|hallmark|huid|chandi|haram|necklace|ring|earring|idol)\b/gi;

export function sanitizeStealthText(raw: string, fallback = "Fashion Accessory"): string {
  const cleaned = raw
    .replace(FORBIDDEN_STEALTH_PATTERN, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Asserts that an AWB outer label contains zero precious-metal / silver giveaways. */
export function assertStealthLabel(label: StealthAwbLabel): void {
  const textFields = [
    label.awbNumber,
    label.shipperDisplayName,
    label.contentsDescription,
    label.recipientName,
    label.destinationCity,
    label.destinationPincode,
    label.tamperSealSerial
  ];
  for (const field of textFields) {
    FORBIDDEN_STEALTH_PATTERN.lastIndex = 0;
    if (FORBIDDEN_STEALTH_PATTERN.test(field)) {
      throw new Error("STEALTH_LABEL_VIOLATION");
    }
  }
}

export type ShippingFetchFn = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

let shippingFetchOverride: ShippingFetchFn | null = null;

export function setShippingFetchOverride(fn: ShippingFetchFn | null): void {
  shippingFetchOverride = fn;
}

export interface CarrierManifestInput {
  readonly shipmentId: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly insuredValuePaise: number;
  readonly tamperSealSerial: string;
  readonly weighedPackageGrams: number;
  readonly recipientName: string;
  readonly destinationCity: string;
  readonly destinationPincode: string;
  readonly shipperName?: string;
  readonly contentsNote?: string;
  readonly nowMs: number;
}

export interface CarrierManifestResult {
  readonly awbNumber: string;
  readonly stealthLabel: StealthAwbLabel;
}

export interface ShippingCarrierPort {
  readonly tier: CarrierTierDto;
  createManifest(input: CarrierManifestInput): Promise<CarrierManifestResult>;
}

/** Shared adapter manifest builder that enforces stealth label sanitization and assertion. */
export async function createStealthManifestViaEndpoint(args: {
  readonly tier: CarrierTierDto;
  readonly awbPrefix: string;
  readonly apiUrl: string | undefined;
  readonly apiKey: string | undefined;
  readonly input: CarrierManifestInput;
}): Promise<CarrierManifestResult> {
  const { tier, awbPrefix, apiUrl, apiKey, input } = args;
  const shipperDisplayName = sanitizeStealthText(
    input.shipperName ?? "CH Logistics Hub",
    "CH Logistics Hub"
  );
  const contentsDescription = sanitizeStealthText(
    input.contentsNote ?? "Insured Fashion Accessory",
    "Insured Fashion Accessory"
  );
  const recipientName = sanitizeStealthText(input.recipientName, "Patron");
  const destinationCity = sanitizeStealthText(input.destinationCity, "Metro");

  let awbNumber = `${awbPrefix}${String(input.nowMs).slice(-6)}${input.shipmentId.replace(/[^A-Za-z0-9]/g, "").slice(-6).toUpperCase()}`;

  if (apiUrl && apiKey) {
    const httpFetch = shippingFetchOverride ?? ((u, i) => fetch(u, i));
    const res = await httpFetch(`${apiUrl}/shipments/manifest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        orderNumber: input.orderNumber,
        shipperDisplayName,
        contentsDescription,
        weighedPackageGrams: input.weighedPackageGrams,
        tamperSealSerial: input.tamperSealSerial,
        insuredValueMinor: input.insuredValuePaise,
        destinationPincode: input.destinationPincode
      }),
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      throw new Error(`${tier} manifest failed with HTTP ${String(res.status)}`);
    }
    const body = (await res.json()) as { awbNumber?: string };
    if (body.awbNumber) {
      awbNumber = body.awbNumber;
    }
  }

  const stealthLabel: StealthAwbLabel = {
    awbNumber,
    carrierTier: tier,
    shipperDisplayName,
    contentsDescription,
    recipientName,
    destinationCity,
    destinationPincode: input.destinationPincode,
    weighedPackageGrams: input.weighedPackageGrams,
    tamperSealSerial: input.tamperSealSerial,
    otpDeliveryRequired: true,
    insuredValueMinor: input.insuredValuePaise
  };

  assertStealthLabel(stealthLabel);
  return { awbNumber, stealthLabel };
}
