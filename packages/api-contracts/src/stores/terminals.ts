import { z } from "zod";

export const StoreAddressSchema = z.strictObject({
  line1: z.string().min(1).max(160),
  line2: z.string().max(160).optional(),
  city: z.string().min(1).max(80),
  state: z.string().min(1).max(80)
});

export type StoreAddress = z.infer<typeof StoreAddressSchema>;

export const StoreDtoSchema = z.strictObject({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  gstin: z.string(),
  stateCode: z.string(),
  pincode: z.string(),
  address: StoreAddressSchema,
  isOnlineWarehouse: z.boolean(),
  isPosEnabled: z.boolean(),
  isActive: z.boolean()
});

export type StoreDto = z.infer<typeof StoreDtoSchema>;

export const StoreListResponseSchema = z.strictObject({
  items: z.array(StoreDtoSchema)
});

export type StoreListResponse = z.infer<typeof StoreListResponseSchema>;

export const CreateStoreRequestSchema = z.strictObject({
  code: z
    .string()
    .min(3)
    .max(32)
    .regex(/^[A-Z0-9-]+$/),
  name: z.string().min(2).max(120),
  gstin: z
    .string()
    .regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/),
  stateCode: z.string().regex(/^[0-9]{2}$/),
  pincode: z.string().regex(/^[1-9][0-9]{5}$/),
  address: StoreAddressSchema,
  isOnlineWarehouse: z.boolean().default(false),
  isPosEnabled: z.boolean().default(true)
});

export type CreateStoreRequest = z.infer<typeof CreateStoreRequestSchema>;

export const CreateTerminalPairingRequestSchema = z.strictObject({
  terminalCode: z
    .string()
    .min(3)
    .max(32)
    .regex(/^[A-Z0-9-]+$/)
});

export type CreateTerminalPairingRequest = z.infer<
  typeof CreateTerminalPairingRequestSchema
>;

export const CreateTerminalPairingResponseSchema = z.strictObject({
  terminalId: z.string(),
  storeId: z.string(),
  terminalCode: z.string(),
  pairingCode: z.string(),
  pairingExpiresAt: z.string().datetime()
});

export type CreateTerminalPairingResponse = z.infer<
  typeof CreateTerminalPairingResponseSchema
>;

export const PairPosTerminalRequestSchema = z.strictObject({
  storeId: z.string().min(1).max(96),
  terminalCode: z
    .string()
    .min(3)
    .max(32)
    .regex(/^[A-Z0-9-]+$/),
  pairingCode: z.string().min(6).max(32),
  hardwareFingerprint: z.string().min(16).max(256)
});

export type PairPosTerminalRequest = z.infer<
  typeof PairPosTerminalRequestSchema
>;

export const PairPosTerminalResponseSchema = z.strictObject({
  terminalId: z.string(),
  storeId: z.string(),
  terminalCode: z.string(),
  terminalToken: z.string().min(1),
  expiresInSeconds: z.number().int().positive()
});

export type PairPosTerminalResponse = z.infer<
  typeof PairPosTerminalResponseSchema
>;

export const PosTerminalIdentityResponseSchema = z.strictObject({
  terminalId: z.string(),
  storeId: z.string(),
  terminalCode: z.string(),
  status: z.enum(["PENDING_PAIRING", "ACTIVE", "RETIRED"])
});

export type PosTerminalIdentityResponse = z.infer<
  typeof PosTerminalIdentityResponseSchema
>;
