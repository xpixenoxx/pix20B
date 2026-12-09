import { z } from "zod";

export const WireErrorCodeSchema = z.enum([
  "VALIDATION_ERROR",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "ACTOR_MISMATCH",
  "ORIGIN_NOT_ALLOWED",
  "SESSION_COMPROMISED",
  "NOT_FOUND",
  "CONFLICT",
  "RATE_SNAPSHOT_EXPIRED",
  "PIECE_UNAVAILABLE",
  "SHIFT_CLOSED",
  "PAYLOAD_TOO_LARGE",
  "UNPROCESSABLE_ENTITY",
  "CASH_LIMIT_EXCEEDED",
  "KYC_PAN_REQUIRED",
  "DISPATCH_PROOF_REQUIRED",
  "TOO_MANY_ATTEMPTS",
  "SERVICE_UNAVAILABLE",
  "INTERNAL_ERROR"
]);

export type WireErrorCode = z.infer<typeof WireErrorCodeSchema>;

export const WireValidationIssueSchema = z.strictObject({
  path: z.string(),
  message: z.string()
});

export type WireValidationIssue = z.infer<typeof WireValidationIssueSchema>;

export const WireApiErrorDetailSchema = z.strictObject({
  code: WireErrorCodeSchema,
  message: z.string().min(1),
  requestId: z.string().min(1),
  issues: z.array(WireValidationIssueSchema).optional()
});

export const WireApiErrorSchema = z.strictObject({
  error: WireApiErrorDetailSchema
});

export type WireApiError = z.infer<typeof WireApiErrorSchema>;
