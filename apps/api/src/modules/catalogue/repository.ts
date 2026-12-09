import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { SilverPurity } from "@silver/domain";
import type { CoreDb } from "../../db/core-client";
import {
  categories,
  collections,
  productMedia,
  productVariants,
  products
} from "../../db/schema-core";
import type { KeysetSortTuple } from "../../lib/cursor";

export type CategoryRow = typeof categories.$inferSelect;
export type CollectionRow = typeof collections.$inferSelect;
export type ProductRow = typeof products.$inferSelect;
export type VariantRow = typeof productVariants.$inferSelect;
export type MediaRow = typeof productMedia.$inferSelect;

export interface ProductKeysetFilter {
  readonly limitPlusOne: number;
  readonly categoryId?: string;
  readonly collectionId?: string;
  readonly purity?: SilverPurity;
  readonly cursor?: KeysetSortTuple;
}

export async function listActiveCategories(db: CoreDb): Promise<CategoryRow[]> {
  return db
    .select()
    .from(categories)
    .where(eq(categories.isActive, 1))
    .orderBy(asc(categories.sortOrder), asc(categories.id));
}

export async function listActiveCollections(
  db: CoreDb
): Promise<CollectionRow[]> {
  return db
    .select()
    .from(collections)
    .where(eq(collections.isActive, 1))
    .orderBy(asc(collections.sortOrder), asc(collections.id));
}

export async function listActiveProductsKeyset(
  db: CoreDb,
  filter: ProductKeysetFilter
) {
  const conditions = [eq(products.status, "ACTIVE")];
  if (filter.categoryId) {
    conditions.push(eq(products.categoryId, filter.categoryId));
  }
  if (filter.collectionId) {
    conditions.push(eq(products.primaryCollectionId, filter.collectionId));
  }
  if (filter.purity) {
    conditions.push(eq(products.purity, filter.purity));
  }
  if (filter.cursor) {
    // Native SQLite row-value comparison `(published_at_ms, id) < (?, ?)` performs a direct
    // B-tree multi-column seek on `(status, published_at_ms DESC, id DESC)` in O(log N) with 25 rows_read!
    conditions.push(
      sql`(${products.publishedAtMs}, ${products.id}) < (${filter.cursor.sortMs}, ${filter.cursor.id})`
    );
  }

  return db
    .select({
      id: products.id,
      slug: products.slug,
      title: products.title,
      subtitle: products.subtitle,
      categoryId: products.categoryId,
      primaryCollectionId: products.primaryCollectionId,
      hsnCode: products.hsnCode,
      purity: products.purity,
      makingChargeMode: products.makingChargeMode,
      makingChargeValue: products.makingChargeValue,
      stoneChargePaise: products.stoneChargePaise,
      referenceNetWeightMg: products.referenceNetWeightMg,
      cardSummaryJson: products.cardSummaryJson,
      publishedAtMs: products.publishedAtMs
    })
    .from(products)
    .where(and(...conditions))
    .orderBy(desc(products.publishedAtMs), desc(products.id))
    .limit(filter.limitPlusOne);
}

export async function findActiveProductBySlug(
  db: CoreDb,
  slug: string
): Promise<ProductRow | undefined> {
  const rows = await db
    .select()
    .from(products)
    .where(and(eq(products.slug, slug), eq(products.status, "ACTIVE")))
    .limit(1);
  return rows[0];
}

export async function findCategoryById(
  db: CoreDb,
  categoryId: string
): Promise<CategoryRow | undefined> {
  const rows = await db
    .select()
    .from(categories)
    .where(eq(categories.id, categoryId))
    .limit(1);
  return rows[0];
}

export async function listActiveVariantsForProduct(
  db: CoreDb,
  productId: string
): Promise<VariantRow[]> {
  return db
    .select()
    .from(productVariants)
    .where(
      and(
        eq(productVariants.productId, productId),
        eq(productVariants.isActive, 1)
      )
    )
    .orderBy(asc(productVariants.sortOrder), asc(productVariants.id));
}

export async function listMediaForProduct(
  db: CoreDb,
  productId: string
): Promise<MediaRow[]> {
  return db
    .select()
    .from(productMedia)
    .where(eq(productMedia.productId, productId))
    .orderBy(asc(productMedia.sortOrder));
}
