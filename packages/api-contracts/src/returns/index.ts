import { z } from "zod";

export const ReturnChannelSchema = z.enum(["ONLINE_RVP", "IN_STORE_DROP"]);

export const ReturnStatusSchema = z.enum([
  "REQUESTED",
  "IN_TRANSIT",
  "RETURNED_QUARANTINE",
  "QC_APPROVED_RESTOCKED",
  "QC_REJECTED"
]);

export const QcDecisionSchema = z.enum(["APPROVE_RESTOCK", "REJECT"]);

export const CreateReturnRequestSchema = z.strictObject({
  orderId: z.string().min(1),
  orderLineId: z.string().min(1),
  qty: z.number().int().positive().default(1),
  reasonCode: z.string().trim().min(2).max(120),
  returnChannel: ReturnChannelSchema.optional(),
  receivingStoreId: z.string().min(1).optional()
});

export const ReceiveQuarantineRequestSchema = z.strictObject({
  unboxingMediaR2Key: z.string().min(1).max(300),
  receivingStoreId: z.string().min(1).optional(),
  inspectedGrossWeightMg: z.number().int().positive().optional()
});

export const QcDecisionRequestSchema = z.strictObject({
  decision: QcDecisionSchema,
  inspectedGrossWeightMg: z.number().int().positive().optional()
});

export const ReturnItemSchema = z.strictObject({
  id: z.string(),
  orderId: z.string(),
  orderLineId: z.string(),
  customerId: z.string().nullable(),
  returnChannel: ReturnChannelSchema,
  receivingStoreId: z.string(),
  qty: z.number().int().positive(),
  reasonCode: z.string(),
  quarantineStatus: ReturnStatusSchema,
  unboxingMediaR2Key: z.string().nullable(),
  inspectedGrossWeightMg: z.number().int().nullable(),
  inspectedByStaffId: z.string().nullable(),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int()
});

export const ReturnListResponseSchema = z.strictObject({
  items: z.array(ReturnItemSchema),
  nextCursor: z.string().nullable()
});

export type CreateReturnRequest = z.infer<typeof CreateReturnRequestSchema>;
export type ReceiveQuarantineRequest = z.infer<typeof ReceiveQuarantineRequestSchema>;
export type QcDecisionRequest = z.infer<typeof QcDecisionRequestSchema>;
export type ReturnItem = z.infer<typeof ReturnItemSchema>;
export type ReturnListResponse = z.infer<typeof ReturnListResponseSchema>;
