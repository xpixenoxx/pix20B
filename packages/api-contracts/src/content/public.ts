import { z } from "zod";

export const CmsSectionTypeSchema = z.enum([
  "HERO_BANNER",
  "PURITY_GUIDE",
  "POLICY_PAGE",
  "ANNOUNCEMENT_BAR",
  "EDITORIAL_STORY"
]);

export const CmsBlocksQuerySchema = z.strictObject({
  sectionType: CmsSectionTypeSchema.optional()
});

export type CmsBlocksQuery = z.infer<typeof CmsBlocksQuerySchema>;

export const CmsContentBlockDtoSchema = z.strictObject({
  id: z.string(),
  slug: z.string(),
  sectionType: CmsSectionTypeSchema,
  title: z.string(),
  payload: z.record(z.string(), z.unknown()),
  updatedAt: z.string().datetime()
});

export type CmsContentBlockDto = z.infer<typeof CmsContentBlockDtoSchema>;

export const CmsContentBlockListResponseSchema = z.strictObject({
  items: z.array(CmsContentBlockDtoSchema)
});

export type CmsContentBlockListResponse = z.infer<
  typeof CmsContentBlockListResponseSchema
>;
