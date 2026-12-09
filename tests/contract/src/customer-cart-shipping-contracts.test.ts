import { describe, expect, it } from "vitest";
import {
  CartAddItemRequestSchema,
  CustomerAddressCreateRequestSchema,
  CustomerOtpSendRequestSchema,
  CustomerOtpVerifyRequestSchema,
  CustomerUpdateProfileRequestSchema,
  ShippingServiceabilityQuerySchema,
  normalizeIndianPhone
} from "@silver/api-contracts";

describe("GATE-08 Wire Contracts — Customers, Cart & Shipping Serviceability", () => {
  it("normalizes 10-digit and +91 Indian mobile numbers and rejects invalid phones/PANs", () => {
    expect(normalizeIndianPhone("9876543210")).toBe("+919876543210");
    expect(normalizeIndianPhone("+919876543210")).toBe("+919876543210");

    expect(
      CustomerOtpSendRequestSchema.safeParse({ phone: "9876543210" }).success
    ).toBe(true);
    expect(
      CustomerOtpSendRequestSchema.safeParse({ phone: "1234567890" }).success
    ).toBe(false);

    expect(
      CustomerUpdateProfileRequestSchema.safeParse({ pan: "ABCDE1234F" })
        .success
    ).toBe(true);
    expect(
      CustomerUpdateProfileRequestSchema.safeParse({ pan: "BADPAN123" }).success
    ).toBe(false);
  });

  it("enforces z.strictObject() anti-tampering on cart, OTP verify, address, and serviceability schemas", () => {
    // Reject injected priceMinor / negative or excessive quantities (Standard B5)
    expect(
      CartAddItemRequestSchema.safeParse({
        variantId: "var_aria_ring_12",
        quantity: 2,
        priceMinor: 100
      }).success
    ).toBe(false);
    expect(
      CartAddItemRequestSchema.safeParse({
        variantId: "var_aria_ring_12",
        quantity: -1
      }).success
    ).toBe(false);
    expect(
      CartAddItemRequestSchema.safeParse({
        variantId: "var_aria_ring_12",
        quantity: 9999
      }).success
    ).toBe(false);

    expect(
      CustomerOtpVerifyRequestSchema.safeParse({
        phone: "+919876543210",
        challengeId: "otp_123",
        otpCode: "123456",
        isAdmin: true
      }).success
    ).toBe(false);

    expect(
      CustomerAddressCreateRequestSchema.safeParse({
        label: "Home",
        recipientName: "Priya Sharma",
        recipientPhone: "9876543210",
        line1: "42 Indiranagar 100ft Road",
        pincode: "560038"
      }).success
    ).toBe(true);

    const svc = ShippingServiceabilityQuerySchema.parse({
      pincode: "560001",
      cartValueMinor: "150000"
    });
    expect(svc.cartValueMinor).toBe(150_000);
  });
});
