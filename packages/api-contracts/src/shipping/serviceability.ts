import { z } from "zod";
import { WireMoneySchema } from "../common/money-weight";

export const CarrierTierSchema = z.enum([
  "BVC_ESHIP",
  "SEQUEL247",
  "BLUEDART_DIRECT"
]);

export type CarrierTierDto = z.infer<typeof CarrierTierSchema>;

export const CodBlockedReasonSchema = z.enum([
  "NOT_SERVICEABLE",
  "COD_GLOBALLY_DISABLED",
  "HIGH_RTO_PINCODE",
  "PINCODE_COD_DISABLED",
  "ORDER_VALUE_EXCEEDS_COD_LIMIT"
]);

export type CodBlockedReason = z.infer<typeof CodBlockedReasonSchema>;

export const ShippingServiceabilityQuerySchema = z.strictObject({
  pincode: z.string().regex(/^[1-9][0-9]{5}$/, "Invalid 6-digit Indian PIN code"),
  cartValueMinor: z.coerce
    .number()
    .int()
    .min(0)
    .max(1_000_000_000)
    .default(0),
  containsHallmarkedPiece: z.enum(["true", "false"]).optional()
});

export type ShippingServiceabilityQuery = z.infer<
  typeof ShippingServiceabilityQuerySchema
>;

export const ShippingServiceabilityResponseSchema = z.strictObject({
  pincode: z.string().regex(/^[1-9][0-9]{5}$/),
  serviceable: z.boolean(),
  city: z.string().nullable(),
  district: z.string().nullable(),
  stateCode: z.string().nullable(),
  stateName: z.string().nullable(),
  etaMinDays: z.number().int().positive().nullable(),
  etaMaxDays: z.number().int().positive().nullable(),
  recommendedCarrierTier: CarrierTierSchema.nullable(),
  codAvailable: z.boolean(),
  codBlockedReason: CodBlockedReasonSchema.nullable(),
  maxCodOrder: WireMoneySchema,
  insuredTransit: z.boolean(),
  otpDeliveryRequired: z.boolean(),
  tamperEvidentBagRequired: z.boolean()
});

export type ShippingServiceabilityResponse = z.infer<
  typeof ShippingServiceabilityResponseSchema
>;
