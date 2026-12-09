import { describe, expect, it } from "vitest";
import {
  CreatePosBillRequestSchema,
  OpenPosShiftRequestSchema,
  PosBillResponseSchema
} from "@silver/api-contracts";

describe("GATE-10 Wire Contracts — POS Shifts, Cash Drawer & Billing", () => {
  it("validates OpenPosShiftRequestSchema and CreatePosBillRequestSchema strict rules", () => {
    expect(
      OpenPosShiftRequestSchema.safeParse({ openingFloatPaise: 500_000 })
        .success
    ).toBe(true);
    expect(
      OpenPosShiftRequestSchema.safeParse({ openingFloatPaise: -1 }).success
    ).toBe(false);

    expect(
      CreatePosBillRequestSchema.safeParse({
        items: [{ barcodeTag: "TAG-925-POS-101", quantity: 1 }],
        tenders: [{ method: "POS_CASH", amountPaise: 500_000 }],
        kycPan: "abcde1234f"
      }).success
    ).toBe(true);

    // Reject both barcodeTag & variantId on same item, or neither
    expect(
      CreatePosBillRequestSchema.safeParse({
        items: [{ barcodeTag: "TAG-1", variantId: "var_1", quantity: 1 }],
        tenders: [{ method: "POS_CASH", amountPaise: 500_000 }]
      }).success
    ).toBe(false);
    expect(
      CreatePosBillRequestSchema.safeParse({
        items: [{ quantity: 1 }],
        tenders: [{ method: "POS_CASH", amountPaise: 500_000 }]
      }).success
    ).toBe(false);

    // Reject client-injected totals or malformed PAN
    expect(
      CreatePosBillRequestSchema.safeParse({
        items: [{ barcodeTag: "TAG-1", quantity: 1 }],
        tenders: [],
        grandTotalPaise: 100
      }).success
    ).toBe(false);

    expect(PosBillResponseSchema).toBeDefined();
  });
});
