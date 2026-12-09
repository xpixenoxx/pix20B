import { z } from "zod";
import { CurrentMetalRateResponseSchema } from "./rates";

export const AdminIbjaRateLockRequestSchema = z.strictObject({
  silver999PaisePerGram: z.number().int().positive().max(5_000_000),
  silver990PaisePerGram: z.number().int().positive().max(5_000_000).optional(),
  silver925PaisePerGram: z.number().int().positive().max(5_000_000).optional(),
  ttlMinutes: z.number().int().min(5).max(1440).default(240)
});

export type AdminIbjaRateLockRequest = z.infer<
  typeof AdminIbjaRateLockRequestSchema
>;

export const AdminIbjaRateLockResponseSchema = z.strictObject({
  rate: CurrentMetalRateResponseSchema,
  auditEntryHash: z.string()
});

export type AdminIbjaRateLockResponse = z.infer<
  typeof AdminIbjaRateLockResponseSchema
>;

export const CreateTaxScheduleRequestSchema = z
  .strictObject({
    hsnCode: z.string().regex(/^[0-9]{4,8}$/),
    supplyKind: z.enum(["GOODS", "JOB_WORK", "SHIPPING"]),
    cgstBps: z.number().int().min(0).max(5000),
    sgstBps: z.number().int().min(0).max(5000),
    igstBps: z.number().int().min(0).max(5000),
    effectiveFrom: z.string().datetime(),
    effectiveUntil: z.string().datetime().nullable().default(null),
    description: z.string().min(3).max(200)
  })
  .refine((s) => s.igstBps === s.cgstBps + s.sgstBps, {
    message: "igstBps must equal cgstBps + sgstBps",
    path: ["igstBps"]
  });

export type CreateTaxScheduleRequest = z.infer<
  typeof CreateTaxScheduleRequestSchema
>;

export const TaxScheduleDtoSchema = z.strictObject({
  id: z.string(),
  hsnCode: z.string(),
  supplyKind: z.enum(["GOODS", "JOB_WORK", "SHIPPING"]),
  cgstBps: z.number().int(),
  sgstBps: z.number().int(),
  igstBps: z.number().int(),
  effectiveFrom: z.string().datetime(),
  effectiveUntil: z.string().datetime().nullable(),
  description: z.string(),
  auditEntryHash: z.string()
});

export type TaxScheduleDto = z.infer<typeof TaxScheduleDtoSchema>;
