import { z } from "zod";

export const RefundStatusSchema = z.enum(["PENDING", "PROCESSED", "FAILED"]);

export const IssueRefundRequestSchema = z.strictObject({
  returnId: z.string().min(1),
  reason: z.string().trim().max(300).optional()
});

export const RefundRecordSchema = z.strictObject({
  id: z.string(),
  orderId: z.string(),
  returnId: z.string().nullable(),
  creditNoteNumber: z.string(),
  amountPaise: z.number().int().positive().safe(),
  refundedTaxPaise: z.number().int().nonnegative(),
  gatewayRefundId: z.string().nullable(),
  status: RefundStatusSchema,
  archiveVaultR2Key: z.string(),
  processedAtMs: z.number().int().nullable(),
  createdAtMs: z.number().int()
});

export const IssueRefundResponseSchema = z.strictObject({
  refund: RefundRecordSchema,
  orderPaymentStatus: z.string(),
  orderFulfillmentStatus: z.string()
});

export type IssueRefundRequest = z.infer<typeof IssueRefundRequestSchema>;
export type RefundRecord = z.infer<typeof RefundRecordSchema>;
export type IssueRefundResponse = z.infer<typeof IssueRefundResponseSchema>;
