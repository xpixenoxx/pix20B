import { z } from "zod";
import {
  SilverPuritySchema,
  WireWeightBreakdownSchema
} from "../common/money-weight";
import { PricingQuoteResponseSchema } from "../pricing/quote";

export const CartAddItemRequestSchema = z.strictObject({
  variantId: z.string().min(1).max(96),
  pieceId: z.string().min(1).max(96).optional(),
  quantity: z.number().int().min(1).max(50).default(1),
  engravingText: z.string().trim().max(60).optional(),
  giftWrap: z.boolean().default(false)
});

export type CartAddItemRequest = z.infer<typeof CartAddItemRequestSchema>;

export const CartUpdateItemRequestSchema = z.strictObject({
  quantity: z.number().int().min(1).max(50).optional(),
  engravingText: z.string().trim().max(60).nullable().optional(),
  giftWrap: z.boolean().optional()
});

export type CartUpdateItemRequest = z.infer<typeof CartUpdateItemRequestSchema>;

export const CartUpdateMetaRequestSchema = z.strictObject({
  pincode: z
    .string()
    .regex(/^[1-9][0-9]{5}$/, "Invalid 6-digit Indian PIN code")
    .nullable()
    .optional(),
  couponCode: z.string().trim().min(2).max(40).nullable().optional()
});

export type CartUpdateMetaRequest = z.infer<typeof CartUpdateMetaRequestSchema>;

export const CartLineItemSchema = z.strictObject({
  id: z.string(),
  productId: z.string(),
  productSlug: z.string(),
  productTitle: z.string(),
  variantId: z.string(),
  variantTitle: z.string(),
  skuCode: z.string(),
  purity: SilverPuritySchema,
  inventoryMode: z.enum(["TAGGED_PIECE", "SKU_QUANTITY"]),
  pieceId: z.string().nullable(),
  barcodeTag: z.string().nullable(),
  quantity: z.number().int().min(1).max(50),
  engravingText: z.string().nullable(),
  giftWrap: z.boolean(),
  unitWeight: WireWeightBreakdownSchema
});

export type CartLineItemDto = z.infer<typeof CartLineItemSchema>;

export const CartViewResponseSchema = z.strictObject({
  id: z.string().nullable(),
  ownerKind: z.enum(["GUEST", "CUSTOMER"]),
  guestCartToken: z.string().nullable(),
  status: z.enum(["ACTIVE", "MERGED", "CONVERTED"]),
  rateSnapshotId: z.string().nullable(),
  rateSnapshotExpired: z.boolean(),
  couponCode: z.string().nullable(),
  pincode: z.string().nullable(),
  items: z.array(CartLineItemSchema),
  totalQuantity: z.number().int().nonnegative(),
  quote: PricingQuoteResponseSchema.nullable(),
  updatedAt: z.string().datetime()
});

export type CartViewResponse = z.infer<typeof CartViewResponseSchema>;
