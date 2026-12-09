import { z } from "zod";
import {
  SilverPuritySchema,
  WireWeightBreakdownSchema
} from "../common/money-weight";
import { JewelleryAttributesSchema } from "./attributes";
import { ProductDetailResponseSchema } from "./public";

export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_VIDEO_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

export const AllowedUploadMimeSchema = z.enum([
  "image/webp",
  "image/avif",
  "image/jpeg",
  "video/mp4"
]);

export type AllowedUploadMime = z.infer<typeof AllowedUploadMimeSchema>;

export const MediaUploadPurposeSchema = z.enum([
  "PRODUCT_MEDIA",
  "COLLECTION_HERO",
  "HALLMARK_CERT",
  "DISPATCH_PROOF",
  "RETURN_UNBOXING"
]);

export type MediaUploadPurpose = z.infer<typeof MediaUploadPurposeSchema>;

export const RequestMediaUploadUrlSchema = z
  .strictObject({
    purpose: MediaUploadPurposeSchema,
    mimeType: AllowedUploadMimeSchema,
    /** Original filename is checked ONLY to reject dangerous extensions (.exe/.html/.js/.svg); server generates UUID R2 paths. */
    fileName: z
      .string()
      .min(1)
      .max(180)
      .regex(
        /\.(webp|avif|jpg|jpeg|mp4)$/i,
        "Only .webp, .avif, .jpg/.jpeg, and .mp4 filenames are permitted"
      ),
    contentLengthBytes: z
      .number()
      .int()
      .positive()
      .max(MAX_VIDEO_UPLOAD_BYTES, "Upload exceeds 25 MB maximum size")
  })
  .superRefine((val, ctx) => {
    if (
      val.mimeType !== "video/mp4" &&
      val.contentLengthBytes > MAX_IMAGE_UPLOAD_BYTES
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contentLengthBytes"],
        message: "Image uploads cannot exceed 10 MB"
      });
    }
    if (val.purpose === "PRODUCT_MEDIA" && val.mimeType === "video/mp4") {
      // Single-stream video uses single asset upload; multi-size 400w/800w/1800w variants apply to images
    }
  });

export type RequestMediaUploadUrl = z.infer<typeof RequestMediaUploadUrlSchema>;

export const PresignedPutTargetSchema = z.strictObject({
  r2Key: z.string().min(1),
  uploadUrl: z.string().url(),
  requiredHeaders: z.record(z.string(), z.string()),
  expiresAt: z.string().datetime()
});

export type PresignedPutTarget = z.infer<typeof PresignedPutTargetSchema>;

export const MediaUploadUrlResponseSchema = z.strictObject({
  assetId: z.string(),
  purpose: MediaUploadPurposeSchema,
  mimeType: AllowedUploadMimeSchema,
  maxBytes: z.number().int().positive(),
  primary: PresignedPutTargetSchema,
  variants: z
    .strictObject({
      w400: PresignedPutTargetSchema,
      w800: PresignedPutTargetSchema,
      w1800: PresignedPutTargetSchema
    })
    .nullable()
});

export type MediaUploadUrlResponse = z.infer<
  typeof MediaUploadUrlResponseSchema
>;

export const MakingChargeModeSchema = z.enum([
  "PER_GRAM_PAISE",
  "FLAT_PAISE",
  "PERCENT_BPS"
]);

export const ProductStatusSchema = z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]);

export const CreateAdminVariantInputSchema = z.strictObject({
  skuCode: z
    .string()
    .min(3)
    .max(64)
    .regex(/^[A-Z0-9-]+$/),
  title: z.string().min(1).max(120),
  sizeLabel: z.string().min(1).max(40).nullable().default(null),
  weight: WireWeightBreakdownSchema,
  makingChargeOverridePaise: z.number().int().nonnegative().nullable().default(null),
  stoneChargePaise: z.number().int().nonnegative().default(0),
  sortOrder: z.number().int().nonnegative().default(0)
});

export type CreateAdminVariantInput = z.infer<
  typeof CreateAdminVariantInputSchema
>;

export const AttachProductMediaRequestSchema = z.strictObject({
  variantId: z.string().min(1).max(96).nullable().default(null),
  r2Key400w: z.string().min(3).max(256).regex(/^[a-z0-9/_.-]+$/i),
  r2Key800w: z.string().min(3).max(256).regex(/^[a-z0-9/_.-]+$/i),
  r2Key1800w: z.string().min(3).max(256).regex(/^[a-z0-9/_.-]+$/i),
  mimeType: AllowedUploadMimeSchema,
  altText: z.string().min(2).max(200),
  blurDataUrl: z.string().min(10).max(4096),
  widthPx: z.number().int().min(64).max(8000),
  heightPx: z.number().int().min(64).max(8000),
  sortOrder: z.number().int().nonnegative().default(0)
});

export type AttachProductMediaRequest = z.infer<
  typeof AttachProductMediaRequestSchema
>;

export const CreateAdminProductRequestSchema = z.strictObject({
  slug: z
    .string()
    .min(3)
    .max(160)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  title: z.string().min(2).max(160),
  subtitle: z.string().min(1).max(200).nullable().default(null),
  description: z.string().min(4).max(4000),
  categoryId: z.string().min(1).max(96),
  primaryCollectionId: z.string().min(1).max(96).nullable().default(null),
  hsnCode: z.string().regex(/^[0-9]{4,8}$/).default("711311"),
  purity: SilverPuritySchema,
  inventoryMode: z.enum(["TAGGED_PIECE", "SKU_QUANTITY"]),
  makingChargeMode: MakingChargeModeSchema,
  makingChargeValue: z.number().int().nonnegative(),
  stoneChargePaise: z.number().int().nonnegative().default(0),
  referenceWeight: WireWeightBreakdownSchema,
  attributes: JewelleryAttributesSchema.default({}),
  status: ProductStatusSchema.default("ACTIVE"),
  variants: z.array(CreateAdminVariantInputSchema).min(1).max(30),
  media: z.array(AttachProductMediaRequestSchema).max(16).default([])
});

export type CreateAdminProductRequest = z.infer<
  typeof CreateAdminProductRequestSchema
>;

export const UpdateAdminProductRequestSchema = z.strictObject({
  title: z.string().min(2).max(160).optional(),
  subtitle: z.string().min(1).max(200).nullable().optional(),
  description: z.string().min(4).max(4000).optional(),
  makingChargeMode: MakingChargeModeSchema.optional(),
  makingChargeValue: z.number().int().nonnegative().optional(),
  stoneChargePaise: z.number().int().nonnegative().optional(),
  attributes: JewelleryAttributesSchema.optional(),
  status: ProductStatusSchema.optional()
});

export type UpdateAdminProductRequest = z.infer<
  typeof UpdateAdminProductRequestSchema
>;

export const AdminProductMutationResponseSchema = z.strictObject({
  product: ProductDetailResponseSchema,
  auditEntryHash: z.string()
});

export type AdminProductMutationResponse = z.infer<
  typeof AdminProductMutationResponseSchema
>;
