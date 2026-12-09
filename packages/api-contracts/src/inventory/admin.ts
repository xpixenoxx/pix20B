import { z } from "zod";
import {
  SilverPuritySchema,
  WireWeightBreakdownSchema
} from "../common/money-weight";

export const SetInventoryBalanceRequestSchema = z.strictObject({
  variantId: z.string().min(1).max(96),
  storeId: z.string().min(1).max(96),
  availableQty: z.number().int().min(0).max(100_000)
});

export type SetInventoryBalanceRequest = z.infer<
  typeof SetInventoryBalanceRequestSchema
>;

export const InventoryBalanceDtoSchema = z.strictObject({
  id: z.string(),
  variantId: z.string(),
  storeId: z.string(),
  availableQty: z.number().int().nonnegative(),
  reservedQty: z.number().int().nonnegative(),
  quarantineQty: z.number().int().nonnegative(),
  auditEntryHash: z.string()
});

export type InventoryBalanceDto = z.infer<typeof InventoryBalanceDtoSchema>;

export const HallmarkRecordInputSchema = z.strictObject({
  huidCode: z
    .string()
    .min(6)
    .max(16)
    .regex(/^[A-Z0-9]+$/),
  bisAssayCentreName: z.string().min(3).max(160),
  bisLicenceNo: z.string().min(4).max(64),
  certifiedPurity: SilverPuritySchema,
  certificateR2Key: z
    .string()
    .min(3)
    .max(256)
    .regex(/^[a-z0-9/_.-]+$/i)
    .nullable()
    .default(null),
  hallmarkedAt: z.string().datetime()
});

export type HallmarkRecordInput = z.infer<typeof HallmarkRecordInputSchema>;

export const RegisterTaggedPieceRequestSchema = z.strictObject({
  barcodeTag: z
    .string()
    .min(4)
    .max(64)
    .regex(/^[A-Z0-9-]+$/),
  variantId: z.string().min(1).max(96),
  storeId: z.string().min(1).max(96),
  purity: SilverPuritySchema,
  weight: WireWeightBreakdownSchema,
  supplierCostPaise: z.number().int().nonnegative(),
  warehouseBinCode: z.string().min(1).max(64).nullable().default(null),
  hallmark: HallmarkRecordInputSchema.optional()
});

export type RegisterTaggedPieceRequest = z.infer<
  typeof RegisterTaggedPieceRequestSchema
>;

export const AdminTaggedPieceDtoSchema = z.strictObject({
  pieceId: z.string(),
  barcodeTag: z.string(),
  productId: z.string(),
  variantId: z.string(),
  storeId: z.string(),
  purity: SilverPuritySchema,
  weight: WireWeightBreakdownSchema,
  status: z.enum([
    "available",
    "reserved",
    "sold",
    "returned_quarantine",
    "written_off"
  ]),
  huidCode: z.string().nullable(),
  auditEntryHash: z.string()
});

export type AdminTaggedPieceDto = z.infer<typeof AdminTaggedPieceDtoSchema>;
