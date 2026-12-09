import { and, asc, eq, inArray } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import {
  hallmarkRecords,
  inventoryBalances,
  pieces,
  productVariants,
  products,
  stores
} from "../../db/schema-core";

export async function findActiveProductHeaderBySlug(
  db: CoreDb,
  slug: string
) {
  const rows = await db
    .select({
      id: products.id,
      slug: products.slug,
      hsnCode: products.hsnCode,
      purity: products.purity,
      inventoryMode: products.inventoryMode,
      makingChargeMode: products.makingChargeMode,
      makingChargeValue: products.makingChargeValue,
      stoneChargePaise: products.stoneChargePaise
    })
    .from(products)
    .where(and(eq(products.slug, slug), eq(products.status, "ACTIVE")))
    .limit(1);
  return rows[0];
}

export async function listActiveVariantsPublicPricingFields(
  db: CoreDb,
  productId: string
) {
  return db
    .select({
      id: productVariants.id,
      skuCode: productVariants.skuCode,
      grossWeightMg: productVariants.grossWeightMg,
      lessWeightMg: productVariants.lessWeightMg,
      netWeightMg: productVariants.netWeightMg,
      makingChargeOverridePaise: productVariants.makingChargeOverridePaise,
      stoneChargePaise: productVariants.stoneChargePaise,
      sortOrder: productVariants.sortOrder
    })
    .from(productVariants)
    .where(
      and(
        eq(productVariants.productId, productId),
        eq(productVariants.isActive, 1)
      )
    )
    .orderBy(asc(productVariants.sortOrder), asc(productVariants.id));
}

/**
 * ADR 0005 Privacy-Safe Query:
 * Sums online warehouse `available_qty` ONLY (never selects `reserved_qty`, `quarantine_qty`, or internal store bins).
 */
export async function listOnlineBalancesForVariants(
  db: CoreDb,
  variantIds: readonly string[]
) {
  if (variantIds.length === 0) {
    return [];
  }
  return db
    .select({
      variantId: inventoryBalances.variantId,
      availableQty: inventoryBalances.availableQty
    })
    .from(inventoryBalances)
    .innerJoin(stores, eq(inventoryBalances.storeId, stores.id))
    .where(
      and(
        inArray(inventoryBalances.variantId, [...variantIds]),
        eq(stores.isOnlineWarehouse, 1),
        eq(stores.isActive, 1)
      )
    );
}

/**
 * ADR 0005 Privacy-Safe Tagged Pieces Query:
 * Explicitly selects ONLY public piece fields (`id`, `barcode_tag`, `purity`, weights, `huid_code`).
 * `supplier_cost_paise` and `warehouse_bin_code` are NEVER even read from SQLite!
 */
export async function listAvailableOnlinePiecesForVariants(
  db: CoreDb,
  variantIds: readonly string[]
) {
  if (variantIds.length === 0) {
    return [];
  }
  return db
    .select({
      id: pieces.id,
      variantId: pieces.variantId,
      barcodeTag: pieces.barcodeTag,
      purity: pieces.purity,
      grossWeightMg: pieces.grossWeightMg,
      lessWeightMg: pieces.lessWeightMg,
      netWeightMg: pieces.netWeightMg,
      huidCode: hallmarkRecords.huidCode
    })
    .from(pieces)
    .innerJoin(stores, eq(pieces.storeId, stores.id))
    .leftJoin(hallmarkRecords, eq(hallmarkRecords.pieceId, pieces.id))
    .where(
      and(
        inArray(pieces.variantId, [...variantIds]),
        eq(pieces.status, "available"),
        eq(stores.isOnlineWarehouse, 1),
        eq(stores.isActive, 1)
      )
    )
    .orderBy(asc(pieces.id))
    .limit(20);
}
