import { describe, expect, it } from "vitest";
import {
  AuditChainVerifyResponseSchema,
  CreateStoreRequestSchema,
  PairPosTerminalRequestSchema,
  StaffLoginRequestSchema
} from "@silver/api-contracts";

describe("Staff Auth, Stores/POS Pairing & Audit Wire Contracts (GATE-05)", () => {
  it("enforces strict z.strictObject() validation on staff login, store creation, and POS terminal pairing", () => {
    expect(
      StaffLoginRequestSchema.safeParse({
        email: "owner@silverstore.in",
        password: "OwnerSilver#2026!"
      }).success
    ).toBe(true);

    // Rejects injected role escalation attempt via z.strictObject()
    expect(
      StaffLoginRequestSchema.safeParse({
        email: "cashier@silverstore.in",
        password: "CashierSilver#2026!",
        role: "OWNER"
      }).success
    ).toBe(false);

    expect(
      CreateStoreRequestSchema.safeParse({
        code: "BLR-KOR-01",
        name: "Koramangala Boutique",
        gstin: "29AABCC9250R1Z5",
        stateCode: "29",
        pincode: "560034",
        address: {
          line1: "80 Feet Road, Koramangala",
          city: "Bengaluru",
          state: "Karnataka"
        }
      }).success
    ).toBe(true);

    expect(
      PairPosTerminalRequestSchema.safeParse({
        storeId: "store_blr_flagship",
        terminalCode: "TERM-01",
        pairingCode: "A9K3M7P2",
        hardwareFingerprint: "usb-hid-pos-terminal-blr-001"
      }).success
    ).toBe(true);

    expect(
      AuditChainVerifyResponseSchema.safeParse({
        valid: false,
        checkedRows: 1,
        headHash: "abc",
        tamperedSeq: 2,
        tamperedId: "aud_2",
        reason: "TAMPER_DETECTED at row #2: entry_hash SHA-256 mismatch"
      }).success
    ).toBe(true);
  });
});
