import { and, asc, eq } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import { cmsContentBlocks, type CmsSectionType } from "../../db/schema-core";

export type CmsBlockRow = typeof cmsContentBlocks.$inferSelect;

export async function listPublishedCmsBlocks(
  db: CoreDb,
  sectionType?: CmsSectionType
): Promise<CmsBlockRow[]> {
  const conditions = [eq(cmsContentBlocks.isPublished, 1)];
  if (sectionType) {
    conditions.push(eq(cmsContentBlocks.sectionType, sectionType));
  }
  return db
    .select()
    .from(cmsContentBlocks)
    .where(and(...conditions))
    .orderBy(asc(cmsContentBlocks.id))
    .limit(50);
}

export async function findPublishedCmsBlockBySlug(
  db: CoreDb,
  slug: string
): Promise<CmsBlockRow | undefined> {
  const rows = await db
    .select()
    .from(cmsContentBlocks)
    .where(
      and(
        eq(cmsContentBlocks.slug, slug),
        eq(cmsContentBlocks.isPublished, 1)
      )
    )
    .limit(1);
  return rows[0];
}
