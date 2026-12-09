import { z } from "zod";

export const StaffRoleSchema = z.enum([
  "OWNER",
  "ADMIN",
  "CATALOGUE_MANAGER",
  "STORE_MANAGER",
  "CASHIER",
  "DISPATCH_STAFF",
  "AUDITOR"
]);

export type StaffRoleDto = z.infer<typeof StaffRoleSchema>;

export const StaffProfileSchema = z.strictObject({
  id: z.string(),
  email: z.string().email(),
  fullName: z.string(),
  role: StaffRoleSchema,
  assignedStoreId: z.string().nullable(),
  stepUpValidUntil: z.string().datetime().nullable()
});

export type StaffProfile = z.infer<typeof StaffProfileSchema>;

export const StaffLoginRequestSchema = z.strictObject({
  email: z.string().email().max(160),
  password: z.string().min(8).max(128)
});

export type StaffLoginRequest = z.infer<typeof StaffLoginRequestSchema>;

export const StaffAuthSessionResponseSchema = z.strictObject({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresInSeconds: z.number().int().positive(),
  staff: StaffProfileSchema
});

export type StaffAuthSessionResponse = z.infer<
  typeof StaffAuthSessionResponseSchema
>;

export const StaffRefreshRequestSchema = z.strictObject({
  refreshToken: z.string().min(16).max(256).optional()
});

export type StaffRefreshRequest = z.infer<typeof StaffRefreshRequestSchema>;

export const StaffStepUpRequestSchema = z.strictObject({
  password: z.string().min(8).max(128)
});

export type StaffStepUpRequest = z.infer<typeof StaffStepUpRequestSchema>;

export const StaffStepUpResponseSchema = z.strictObject({
  stepUpVerified: z.literal(true),
  validUntil: z.string().datetime()
});

export type StaffStepUpResponse = z.infer<typeof StaffStepUpResponseSchema>;
