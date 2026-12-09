import { z } from "zod";
import { createCursorPageResponseSchema } from "../common/pagination";

export const AuditLogQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(24),
  cursor: z.string().min(1).max(512).optional(),
  entityType: z.string().min(1).max(64).optional(),
  entityId: z.string().min(1).max(96).optional()
});

export type AuditLogQuery = z.infer<typeof AuditLogQuerySchema>;

export const AuditLogEntryDtoSchema = z.strictObject({
  seq: z.number().int().positive(),
  id: z.string(),
  fiscalYear: z.string(),
  actorType: z.enum(["STAFF", "SYSTEM", "TERMINAL"]),
  actorId: z.string(),
  action: z.string(),
  entityType: z.string(),
  entityId: z.string(),
  before: z.unknown().nullable(),
  after: z.unknown().nullable(),
  requestId: z.string(),
  prevHash: z.string(),
  entryHash: z.string(),
  createdAt: z.string().datetime()
});

export type AuditLogEntryDto = z.infer<typeof AuditLogEntryDtoSchema>;

export const AuditLogPageResponseSchema =
  createCursorPageResponseSchema(AuditLogEntryDtoSchema);

export type AuditLogPageResponse = z.infer<typeof AuditLogPageResponseSchema>;

export const AuditChainVerifyResponseSchema = z.strictObject({
  valid: z.boolean(),
  checkedRows: z.number().int().nonnegative(),
  headHash: z.string().nullable(),
  tamperedSeq: z.number().int().positive().nullable(),
  tamperedId: z.string().nullable(),
  reason: z.string().nullable()
});

export type AuditChainVerifyResponse = z.infer<
  typeof AuditChainVerifyResponseSchema
>;
