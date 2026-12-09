import { describe, expect, it } from "vitest";
import {
  HealthResponseSchema,
  WireApiErrorSchema,
  WireMoneySchema,
  WireWeightBreakdownSchema
} from "@silver/api-contracts";
import { formatPaiseToRupeeString, fromWireWeight } from "@silver/domain";

describe("System & Common Wire Contracts (GATE-01)", () => {
  it("enforces integer paise money and net = gross - less weight invariants", () => {
    expect(
      WireMoneySchema.safeParse({ amountMinor: 452050, currency: "INR" }).success
    ).toBe(true);
    expect(
      WireMoneySchema.safeParse({ amountMinor: 4520.5, currency: "INR" }).success
    ).toBe(false);
    expect(formatPaiseToRupeeString(452050)).toBe("4520.50");

    const validWeight = { grossMg: 12450, lessMg: 1200, netMg: 11250 };
    expect(WireWeightBreakdownSchema.safeParse(validWeight).success).toBe(true);
    expect(fromWireWeight(validWeight).netMg).toBe(11250);

    expect(
      WireWeightBreakdownSchema.safeParse({
        grossMg: 12450,
        lessMg: 1200,
        netMg: 11000
      }).success
    ).toBe(false);
  });

  it("validates canonical HealthResponse and WireApiError envelopes", () => {
    const health = HealthResponseSchema.safeParse({
      status: "ok",
      service: "silver-jewellery-api",
      version: "v1",
      environment: "test",
      timestamp: new Date().toISOString(),
      requestId: "req_123",
      activeKid: "k2026_01",
      flags: {
        checkoutEnabled: true,
        codGlobalEnabled: true,
        maintenanceMode: false,
        maintenanceBanner: null
      }
    });
    expect(health.success).toBe(true);

    const err = WireApiErrorSchema.safeParse({
      error: {
        code: "INTERNAL_ERROR",
        message: "Unexpected error",
        requestId: "req_123"
      }
    });
    expect(err.success).toBe(true);
  });
});
