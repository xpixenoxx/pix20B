import { z } from "zod";

export const SystemFlagsViewSchema = z.strictObject({
  checkoutEnabled: z.boolean(),
  codGlobalEnabled: z.boolean(),
  maintenanceMode: z.boolean(),
  maintenanceBanner: z.string().nullable()
});

export type SystemFlagsView = z.infer<typeof SystemFlagsViewSchema>;

export const HealthResponseSchema = z.strictObject({
  status: z.enum(["ok", "degraded", "maintenance"]),
  service: z.literal("silver-jewellery-api"),
  version: z.literal("v1"),
  environment: z.enum(["development", "test", "staging", "production"]),
  timestamp: z.string().datetime(),
  requestId: z.string().min(1),
  activeKid: z.string().min(1),
  flags: SystemFlagsViewSchema
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;
