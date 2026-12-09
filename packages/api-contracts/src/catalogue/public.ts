import { z } from "zod";
import {
  SilverPuritySchema,
  WireMoneySchema,
  WireWeightBreakdownSchema
} from "../common/money-weight";
import { createCursorPageResponseSchema } from "../common/pagination";
import { JewelleryAttributesSchema } from "./attributes";

export const CategorySummarySchema = z.strictObject({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  parentId: z.string().nullable(),
  returnWindowDays: z.number().int().min(0),
  isReturnable: z.boolean(),
  sortOrder: z.number().int()
});

export type CategorySummary = z.infer<typeof CategorySummarySchema>;

export const CategoryListResponseSchema = z.strictObject({
  items: z.array(CategorySummarySchema)
});

export type CategoryListResponse = z.infer<typeof CategoryListResponseSchema>;

export const CollectionSummarySchema = z.strictObject({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  heroMediaR2Key: z.string().nullable(),
  heroBlurDataUrl: z.string().nullable(),
  sortOrder: z.number().int()
});

export type CollectionSummary = z.infer<typeof CollectionSummarySchema>;

export const CollectionListResponseSchema = z.strictObject({
  items: z.array(CollectionSummarySchema)
});

export type CollectionListResponse = z.infer<
  typeof CollectionListResponseSchema
>;

export const CatalogueProductListQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(24),
  cursor: z.string().min(1).max(512).optional(),
  categoryId: z.string().min(1).max(96).optional(),
  collectionId: z.string().min(1).max(96).optional(),
  purity: SilverPuritySchema.optional()
});

export type CatalogueProductListQuery = z.infer<
  typeof CatalogueProductListQuerySchema
>;

export const ProductCardSchema = z.strictObject({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  subtitle: z.string().nullable(),
  categoryId: z.string(),
  primaryCollectionId: z.string().nullable(),
  purity: SilverPuritySchema,
  netWeightMg: z.number().int().positive(),
  inStock: z.boolean(),
  thumbnailR2Key: z.string().nullable(),
  indicativePrice: WireMoneySchema,
  rateSnapshotId: z.string(),
  publishedAt: z.string().datetime()
});

export type ProductCard = z.infer<typeof ProductCardSchema>;

export const ProductCardPageResponseSchema =
  createCursorPageResponseSchema(ProductCardSchema);

export type ProductCardPageResponse = z.infer<
  typeof ProductCardPageResponseSchema
>;

export const ProductMediaItemSchema = z.strictObject({
  id: z.string(),
  variantId: z.string().nullable(),
  r2Key400w: z.string(),
  r2Key800w: z.string(),
  r2Key1800w: z.string(),
  mimeType: z.enum(["image/webp", "image/avif", "image/jpeg", "video/mp4"]),
  altText: z.string(),
  blurDataUrl: z.string(),
  widthPx: z.number().int().positive(),
  heightPx: z.number().int().positive(),
  sortOrder: z.number().int()
});

export type ProductMediaItem = z.infer<typeof ProductMediaItemSchema>;

export const ProductVariantPublicSchema = z.strictObject({
  id: z.string(),
  skuCode: z.string(),
  title: z.string(),
  sizeLabel: z.string().nullable(),
  weight: WireWeightBreakdownSchema,
  sortOrder: z.number().int()
});

export type ProductVariantPublic = z.infer<typeof ProductVariantPublicSchema>;

export const ProductDetailResponseSchema = z.strictObject({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  subtitle: z.string().nullable(),
  description: z.string(),
  hsnCode: z.string(),
  purity: SilverPuritySchema,
  inventoryMode: z.enum(["TAGGED_PIECE", "SKU_QUANTITY"]),
  referenceWeight: WireWeightBreakdownSchema,
  attributes: JewelleryAttributesSchema,
  category: z.strictObject({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    isReturnable: z.boolean(),
    returnWindowDays: z.number().int().min(0)
  }),
  variants: z.array(ProductVariantPublicSchema),
  media: z.array(ProductMediaItemSchema),
  publishedAt: z.string().datetime().nullable()
});

export type ProductDetailResponse = z.infer<typeof ProductDetailResponseSchema>;
