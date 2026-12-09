import { z } from "zod";

/**
 * Shared evolving jewellery attributes schema so Storefront and Admin stay 1:1 aligned.
 */
export const JewelleryPlatingSchema = z.enum([
  "NONE_RAW_SILVER",
  "RHODIUM",
  "GOLD_VERMEIL_18K",
  "ROSE_GOLD",
  "OXIDISED_ANTIQUE"
]);

export const JewelleryAttributesSchema = z.strictObject({
  plating: JewelleryPlatingSchema.optional(),
  occasion: z.array(z.string().min(1).max(40)).max(10).optional(),
  stoneType: z.string().min(1).max(60).optional(),
  claspType: z.string().min(1).max(60).optional(),
  isAdjustable: z.boolean().optional(),
  ringSizeIndian: z.string().min(1).max(16).optional(),
  chainLengthInches: z.number().positive().max(48).optional()
});

export type JewelleryAttributes = z.infer<typeof JewelleryAttributesSchema>;
