import { describe, expect, it } from "vitest";
import {
  PricingQuoteRequestSchema,
  PricingQuoteResponseSchema
} from "@silver/api-contracts";

describe("Pricing Wire Contracts (GATE-03)", () => {
  it("enforces strict PricingQuoteRequestSchema and rejects duplicate or client-priced items", () => {
    expect(
      PricingQuoteRequestSchema.safeParse({
        items: [{ variantId: "var_aria_ring_12", quantity: 2 }],
        pincode: "560001",
        couponCode: "FESTIVE925"
      }).success
    ).toBe(true);

    // Rejects injected client price fields via z.strictObject()
    expect(
      PricingQuoteRequestSchema.safeParse({
        items: [
          { variantId: "var_aria_ring_12", quantity: 1, priceMinor: 100 }
        ],
        pincode: "560001"
      }).success
    ).toBe(false);

    // Rejects duplicate variantId entries
    expect(
      PricingQuoteRequestSchema.safeParse({
        items: [
          { variantId: "var_aria_ring_12", quantity: 1 },
          { variantId: "var_aria_ring_12", quantity: 2 }
        ],
        pincode: "560001"
      }).success
    ).toBe(false);
  });

  it("validates PricingQuoteResponseSchema with ordered adjustments[] and compliance flags", () => {
    const validResponse = PricingQuoteResponseSchema.safeParse({
      rateSnapshot: {
        id: "rate_seed_2026_01",
        validUntil: new Date().toISOString(),
        silver999PerGram: { amountMinor: 9800, currency: "INR" },
        silver990PerGram: { amountMinor: 9702, currency: "INR" },
        silver925PerGram: { amountMinor: 9065, currency: "INR" }
      },
      lines: [
        {
          variantId: "var_aria_ring_12",
          title: "Aria Rhodium 925 Silver Ring",
          purity: "925",
          hsnCode: "711311",
          quantity: 1,
          unitWeight: { grossMg: 4800, lessMg: 300, netMg: 4500 },
          ratePerGram: { amountMinor: 9065, currency: "INR" },
          metalBase: { amountMinor: 40793, currency: "INR" },
          makingCharge: { amountMinor: 65000, currency: "INR" },
          stoneCharge: { amountMinor: 15000, currency: "INR" },
          allocatedDiscount: { amountMinor: 0, currency: "INR" },
          taxable: { amountMinor: 120793, currency: "INR" },
          appliedCgstBps: 150,
          appliedSgstBps: 150,
          appliedIgstBps: 0,
          tax: { amountMinor: 3624, currency: "INR" },
          lineTotal: { amountMinor: 124417, currency: "INR" }
        }
      ],
      adjustments: [
        {
          kind: "METAL_BASE",
          label: "Silver metal value",
          amount: { amountMinor: 40793, currency: "INR" }
        },
        {
          kind: "MAKING_CHARGE",
          label: "Making charges",
          amount: { amountMinor: 65000, currency: "INR" }
        },
        {
          kind: "STONE_CHARGE",
          label: "Stone charges",
          amount: { amountMinor: 15000, currency: "INR" }
        },
        {
          kind: "CGST",
          label: "CGST",
          amount: { amountMinor: 1812, currency: "INR" }
        },
        {
          kind: "SGST",
          label: "SGST",
          amount: { amountMinor: 1812, currency: "INR" }
        }
      ],
      promotion: null,
      placeOfSupplyStateCode: "29",
      isInterState: false,
      subtotal: { amountMinor: 120793, currency: "INR" },
      discountTotal: { amountMinor: 0, currency: "INR" },
      shippingFee: { amountMinor: 0, currency: "INR" },
      cgstTotal: { amountMinor: 1812, currency: "INR" },
      sgstTotal: { amountMinor: 1812, currency: "INR" },
      igstTotal: { amountMinor: 0, currency: "INR" },
      grandTotal: { amountMinor: 124417, currency: "INR" },
      compliance: {
        kycPanRequired: false,
        cashTenderAllowed: true,
        maxCashTender: { amountMinor: 19999999, currency: "INR" }
      }
    });

    expect(validResponse.success).toBe(true);
  });
});
