import { describe, expect, it } from "vitest";
import {
  CreateReturnRequestSchema,
  IssueRefundRequestSchema,
  IssueRefundResponseSchema,
  QcDecisionRequestSchema,
  ReceiveQuarantineRequestSchema,
  ReturnItemSchema,
  ReturnListResponseSchema
} from "@silver/api-contracts";

describe("Returns & Refunds Contracts (GATE-12)", () => {
  it("validates strict return request and quarantine QC payloads", () => {
    const createOk = CreateReturnRequestSchema.safeParse({
      orderId: "ord_1",
      orderLineId: "ol_1",
      qty: 1,
      reasonCode: "SIZE_MISMATCH"
    });
    expect(createOk.success).toBe(true);

    const extraCreate = CreateReturnRequestSchema.safeParse({
      orderId: "ord_1",
      orderLineId: "ol_1",
      reasonCode: "DAMAGED",
      hacked: true
    });
    expect(extraCreate.success).toBe(false);

    const qOk = ReceiveQuarantineRequestSchema.safeParse({
      unboxingMediaR2Key: "returns/ret_1/unboxing.jpg",
      inspectedGrossWeightMg: 24500
    });
    expect(qOk.success).toBe(true);

    const qcOk = QcDecisionRequestSchema.safeParse({
      decision: "APPROVE_RESTOCK",
      inspectedGrossWeightMg: 24500
    });
    expect(qcOk.success).toBe(true);
  });

  it("validates return DTOs, refund request and strict WORM credit note response", () => {
    const item = {
      id: "ret_1",
      orderId: "ord_1",
      orderLineId: "ol_1",
      customerId: "cust_1",
      returnChannel: "ONLINE_RVP" as const,
      receivingStoreId: "store_blr_online",
      qty: 1,
      reasonCode: "SIZE_MISMATCH",
      quarantineStatus: "QC_APPROVED_RESTOCKED" as const,
      unboxingMediaR2Key: "returns/ret_1/unbox.jpg",
      inspectedGrossWeightMg: 12000,
      inspectedByStaffId: "staff_owner_01",
      createdAtMs: 1700000000000,
      updatedAtMs: 1700000010000
    };
    expect(ReturnItemSchema.safeParse(item).success).toBe(true);
    expect(
      ReturnListResponseSchema.safeParse({ items: [item], nextCursor: null })
        .success
    ).toBe(true);

    expect(
      IssueRefundRequestSchema.safeParse({
        returnId: "ret_1",
        reason: "Approved QC return"
      }).success
    ).toBe(true);

    const refundResp = IssueRefundResponseSchema.safeParse({
      refund: {
        id: "ref_1",
        orderId: "ord_1",
        returnId: "ret_1",
        creditNoteNumber: "CN26000001",
        amountPaise: 103000,
        refundedTaxPaise: 3000,
        gatewayRefundId: "cf_ref_1",
        status: "PROCESSED",
        archiveVaultR2Key: "credit-notes/fy-2026-27/CN26000001.json",
        processedAtMs: 1700000020000,
        createdAtMs: 1700000015000
      },
      orderPaymentStatus: "REFUNDED",
      orderFulfillmentStatus: "RETURNED"
    });
    expect(refundResp.success).toBe(true);
  });
});
