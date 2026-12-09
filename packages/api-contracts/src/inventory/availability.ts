import { z } from "zod";
import {
  SilverPuritySchema,
  WireMoneySchema,
  WireWeightBreakdownSchema
} from "../common/money-weight";

/**
 * ADR 0005 Privacy-Safe Public Availability Contract:
 * NEVER exposes internal warehouse bin codes, exact warehouse counts, reserved/quarantine counts, or supplier cost prices.
 */
export const StockBandSchema = z.enum([
  "OUT_OF_STOCK",
  "LOW_STOCK",
  "IN_STOCK"
]);

export type StockBand = z.infer<typeof StockBandSchema>;

export const PublicTaggedPieceOptionSchema = z.strictObject({
  pieceId: z.string(),
  barcodeTag: z.string(),
  purity: SilverPuritySchema,
  weight: WireWeightBreakdownSchema,
  huidCode: z.string().nullable(),
  indicativePrice: WireMoneySchema
});

export type PublicTaggedPieceOption = z.infer<
  typeof PublicTaggedPieceOptionSchema
>;

export const VariantAvailabilityItemSchema = z.strictObject({
  variantId: z.string(),
  skuCode: z.string(),
  inStock: z.boolean(),
  stockBand: StockBandSchema,
  maxOrderableQty: z.number().int().min(0).max(10),
  indicativePrice: WireMoneySchema,
  availablePieces: z.array(PublicTaggedPieceOptionSchema)
});

export type VariantAvailabilityItem = z.infer<
  typeof VariantAvailabilityItemSchema
>;

export const ProductAvailabilityQuerySchema = z.strictObject({
  productSlug: z.string().min(1).max(160)
});

export type ProductAvailabilityQuery = z.infer<
  typeof ProductAvailabilityQuerySchema
>;

export const ProductAvailabilityResponseSchema = z.strictObject({
  productId: z.string(),
  productSlug: z.string(),
  inventoryMode: z.enum(["TAGGED_PIECE", "SKU_QUANTITY"]),
  rateSnapshot: z.strictObject({
    id: z.string(),
    validUntil: z.string().datetime(),
    silver999PerGram: WireMoneySchema,
    silver990PerGram: WireMoneySchema,
    silver925PerGram: WireMoneySchema
  }),
  variants: z.array(VariantAvailabilityItemSchema)
});

export type ProductAvailabilityResponse = z.infer<
  typeof ProductAvailabilityResponseSchema
>;
