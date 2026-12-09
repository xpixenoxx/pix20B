import { describe, expect, it } from "vitest";
import {
  ManifestShipmentRequestSchema,
  RecordDispatchProofRequestSchema,
  StealthAwbLabelSchema
} from "@silver/api-contracts";

describe("GATE-11 Wire Contracts — Insured Silver Shipments & Stealth AWB", () => {
  it("enforces z.strictObject() on dispatch proof & manifest payloads", () => {
    expect(
      RecordDispatchProofRequestSchema.safeParse({
        tamperSealSerial: "SEAL-925-001",
        weighedPackageGrams: 185,
        packingMediaR2Key: "dispatch/pack-001.webp"
      }).success
    ).toBe(true);

    expect(
      RecordDispatchProofRequestSchema.safeParse({
        tamperSealSerial: "SEAL-925-001",
        weighedPackageGrams: 0,
        packingMediaR2Key: "dispatch/pack-001.webp"
      }).success
    ).toBe(false);

    expect(
      ManifestShipmentRequestSchema.safeParse({
        tamperSealSerial: "SEAL-925-001",
        extraTamperField: true
      }).success
    ).toBe(false);

    expect(
      StealthAwbLabelSchema.safeParse({
        awbNumber: "BVC123456",
        carrierTier: "BVC_ESHIP",
        shipperDisplayName: "CH Logistics Hub",
        contentsDescription: "Insured Fashion Accessory",
        recipientName: "Priya Sharma",
        destinationCity: "Bengaluru",
        destinationPincode: "560001",
        weighedPackageGrams: 185,
        tamperSealSerial: "SEAL-001",
        otpDeliveryRequired: true,
        insuredValueMinor: 535000
      }).success
    ).toBe(true);
  });
});
