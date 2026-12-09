import { z } from "zod";
import { WireMoneySchema } from "../common/money-weight";
import { CarrierTierSchema } from "./serviceability";

export const ShipmentStatusSchema = z.enum([
  "PENDING_PACKING",
  "READY_FOR_MANIFEST",
  "MANIFESTED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "RTO_IN_TRANSIT",
  "RTO_DELIVERED"
]);
export type ShipmentStatusDto = z.infer<typeof ShipmentStatusSchema>;

export const CreateShipmentRequestSchema = z.strictObject({
  orderId: z.string().min(1).max(96)
});
export type CreateShipmentRequest = z.infer<typeof CreateShipmentRequestSchema>;

export const RecordDispatchProofRequestSchema = z.strictObject({
  tamperSealSerial: z.string().trim().min(4).max(64),
  weighedPackageGrams: z.number().int().positive().max(50_000),
  packingMediaR2Key: z.string().trim().min(5).max(256)
});
export type RecordDispatchProofRequest = z.infer<
  typeof RecordDispatchProofRequestSchema
>;

export const ManifestShipmentRequestSchema = z.strictObject({
  tamperSealSerial: z.string().trim().min(4).max(64).optional(),
  weighedPackageGrams: z.number().int().positive().max(50_000).optional(),
  packingMediaR2Key: z.string().trim().min(5).max(256).optional()
});
export type ManifestShipmentRequest = z.infer<
  typeof ManifestShipmentRequestSchema
>;

export const StealthAwbLabelSchema = z.strictObject({
  awbNumber: z.string(),
  carrierTier: CarrierTierSchema,
  shipperDisplayName: z.string(),
  contentsDescription: z.string(),
  recipientName: z.string(),
  destinationCity: z.string(),
  destinationPincode: z.string(),
  weighedPackageGrams: z.number().int().positive(),
  tamperSealSerial: z.string(),
  otpDeliveryRequired: z.boolean(),
  insuredValueMinor: z.number().int().nonnegative()
});
export type StealthAwbLabel = z.infer<typeof StealthAwbLabelSchema>;

export const ShipmentDtoSchema = z.strictObject({
  id: z.string(),
  orderId: z.string(),
  carrierTier: CarrierTierSchema,
  awbNumber: z.string().nullable(),
  insuredValue: WireMoneySchema,
  tamperSealSerial: z.string().nullable(),
  weighedPackageGrams: z.number().int().nullable(),
  packingMediaR2Key: z.string().nullable(),
  stealthLabelVerified: z.boolean(),
  otpDeliveryRequired: z.boolean(),
  status: ShipmentStatusSchema,
  manifestedAt: z.string().datetime().nullable(),
  deliveredAt: z.string().datetime().nullable(),
  stealthLabel: StealthAwbLabelSchema.nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type ShipmentDto = z.infer<typeof ShipmentDtoSchema>;

export const TrackingWebhookAckSchema = z.strictObject({
  received: z.literal(true),
  shipmentId: z.string(),
  status: ShipmentStatusSchema
});
export type TrackingWebhookAck = z.infer<typeof TrackingWebhookAckSchema>;
