import { describe, expect, it } from "vitest";
import {
  CreateTaxScheduleRequestSchema,
  RegisterTaggedPieceRequestSchema,
  RequestMediaUploadUrlSchema
} from "@silver/api-contracts";

describe("Admin Back-Office Write & R2 Media Contracts (GATE-06)", () => {
  it("blocks executable/HTML extensions and oversized payloads in RequestMediaUploadUrlSchema", () => {
    expect(
      RequestMediaUploadUrlSchema.safeParse({
        purpose: "PRODUCT_MEDIA",
        mimeType: "image/webp",
        fileName: "necklace.webp",
        contentLengthBytes: 500_000
      }).success
    ).toBe(true);

    expect(
      RequestMediaUploadUrlSchema.safeParse({
        purpose: "PRODUCT_MEDIA",
        mimeType: "image/webp",
        fileName: "payload.exe",
        contentLengthBytes: 50_000
      }).success
    ).toBe(false);

    expect(
      RequestMediaUploadUrlSchema.safeParse({
        purpose: "PRODUCT_MEDIA",
        mimeType: "image/webp",
        fileName: "huge.webp",
        contentLengthBytes: 15 * 1024 * 1024
      }).success
    ).toBe(false);
  });

  it("enforces weight net = gross - less and GST igst = cgst + sgst invariants on Admin write schemas", () => {
    expect(
      CreateTaxScheduleRequestSchema.safeParse({
        hsnCode: "711311",
        supplyKind: "GOODS",
        cgstBps: 150,
        sgstBps: 150,
        igstBps: 400,
        effectiveFrom: new Date().toISOString(),
        effectiveUntil: null,
        description: "Mismatched IGST"
      }).success
    ).toBe(false);

    expect(
      RegisterTaggedPieceRequestSchema.safeParse({
        barcodeTag: "TAG-925-000900",
        variantId: "var_1",
        storeId: "store_1",
        purity: "925",
        weight: { grossMg: 10000, lessMg: 500, netMg: 9000 },
        supplierCostPaise: 80000
      }).success
    ).toBe(false);
  });
});
