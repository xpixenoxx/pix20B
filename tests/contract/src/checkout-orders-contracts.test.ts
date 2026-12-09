import { describe, expect, it } from "vitest";
import {
  CashfreeWebhookAckResponseSchema,
  OrderDetailResponseSchema,
  UpdateCheckoutSessionRequestSchema
} from "@silver/api-contracts";

describe("GATE-09 Wire Contracts — Checkout Sessions, Cashfree & Orders", () => {
  it("enforces z.strictObject() anti-tampering and valid partial updates on UpdateCheckoutSessionRequestSchema", () => {
    expect(
      UpdateCheckoutSessionRequestSchema.safeParse({
        giftNote: "Happy Anniversary",
        couponCode: "FESTIVE925"
      }).success
    ).toBe(true);

    expect(
      UpdateCheckoutSessionRequestSchema.safeParse({
        deliveryOption: "INSURED_EXPRESS",
        kycPan: "abcde1234f",
        billingGstin: "29aabcc9250r1z5"
      }).success
    ).toBe(true);

    // Reject client-supplied prices / unknown keys (Standard B5)
    expect(
      UpdateCheckoutSessionRequestSchema.safeParse({
        giftNote: "Tamper",
        quotedGrandTotalPaise: 100
      }).success
    ).toBe(false);

    // Reject malformed PAN or GSTIN
    expect(
      UpdateCheckoutSessionRequestSchema.safeParse({ kycPan: "INVALIDPAN" })
        .success
    ).toBe(false);
    expect(
      UpdateCheckoutSessionRequestSchema.safeParse({
        billingGstin: "BAD_GSTIN"
      }).success
    ).toBe(false);
  });

  it("validates CashfreeWebhookAckResponseSchema and OrderDetailResponseSchema shapes", () => {
    const ack = CashfreeWebhookAckResponseSchema.parse({
      received: true,
      duplicate: false,
      orderId: "ord_123",
      lateCaptureRefundQueued: false,
      refundId: null
    });
    expect(ack.received).toBe(true);

    const detail = OrderDetailResponseSchema.parse({
      id: "ord_123",
      orderNumber: "ORD-INV29-26-000001",
      channel: "ONLINE",
      gstInvoiceNumber: "INV29/26/000001",
      fiscalYear: "2026-27",
      sellerGstin: "29AABCC9250R1Z5",
      buyerGstin: null,
      maskedKycPan: "ABCDE****F",
      placeOfSupplyStateCode: "27",
      isInterState: true,
      subtotal: { amountMinor: 100_000, currency: "INR" },
      discountTotal: { amountMinor: 0, currency: "INR" },
      shippingFee: { amountMinor: 0, currency: "INR" },
      cgstTotal: { amountMinor: 0, currency: "INR" },
      sgstTotal: { amountMinor: 0, currency: "INR" },
      igstTotal: { amountMinor: 3_000, currency: "INR" },
      grandTotal: { amountMinor: 103_000, currency: "INR" },
      paymentStatus: "PAID",
      fulfillmentStatus: "CONFIRMED",
      archiveVaultR2Key: "invoices/fy-2026-27/INV29-26-000001.json",
      archiveSha256: "a".repeat(64),
      adjustments: [],
      shippingAddress: null,
      lines: [],
      payments: [],
      purityCertificateKeys: [],
      createdAt: "2026-12-09T10:00:00.000Z"
    });
    expect(detail.maskedKycPan).toBe("ABCDE****F");
  });
});
