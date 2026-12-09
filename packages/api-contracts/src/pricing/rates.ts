import { z } from "zod";
import { WireMoneySchema } from "../common/money-weight";

export const CurrentMetalRateResponseSchema = z.strictObject({
  snapshotId: z.string().min(1),
  source: z.enum([
    "METALPRICE_API",
    "SECONDARY_SPOT",
    "ADMIN_IBJA_LOCK",
    "SEED"
  ]),
  isManualLock: z.boolean(),
  effectiveFrom: z.string().datetime(),
  validUntil: z.string().datetime(),
  silver999PerGram: WireMoneySchema,
  silver990PerGram: WireMoneySchema,
  silver925PerGram: WireMoneySchema
});

export type CurrentMetalRateResponse = z.infer<
  typeof CurrentMetalRateResponseSchema
>;
