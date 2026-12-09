import { and, desc, eq, gt, inArray, isNull, lte, or } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import {
  complianceConfig,
  metalRateSnapshots,
  productVariants,
  products,
  promotions,
  serviceablePincodes,
  taxRateSchedules
} from "../../db/schema-core";

export type ComplianceConfigRow = typeof complianceConfig.$inferSelect;
export type RateSnapshotRow = typeof metalRateSnapshots.$inferSelect;
export type PincodeRow = typeof serviceablePincodes.$inferSelect;
export type PromotionRow = typeof promotions.$inferSelect;
export type TaxScheduleRow = typeof taxRateSchedules.$inferSelect;

export async function getComplianceConfig(
  db: CoreDb
): Promise<ComplianceConfigRow | undefined> {
  const rows = await db
    .select()
    .from(complianceConfig)
    .where(eq(complianceConfig.id, "india_default"))
    .limit(1);
  return rows[0];
}

/** Latest snapshot that is valid at `nowMs` (effective_from <= now < valid_until). */
export async function getActiveRateSnapshot(
  db: CoreDb,
  nowMs: number
): Promise<RateSnapshotRow | undefined> {
  const rows = await db
    .select()
    .from(metalRateSnapshots)
    .where(
      and(
        lte(metalRateSnapshots.effectiveFromMs, nowMs),
        gt(metalRateSnapshots.validUntilMs, nowMs)
      )
    )
    .orderBy(desc(metalRateSnapshots.effectiveFromMs), desc(metalRateSnapshots.id))
    .limit(1);
  return rows[0];
}

export async function getRateSnapshotById(
  db: CoreDb,
  id: string
): Promise<RateSnapshotRow | undefined> {
  const rows = await db
    .select()
    .from(metalRateSnapshots)
    .where(eq(metalRateSnapshots.id, id))
    .limit(1);
  return rows[0];
}

/** Most recently published snapshot regardless of validity (used by circuit breaker). */
export async function getLatestRateSnapshot(
  db: CoreDb
): Promise<RateSnapshotRow | undefined> {
  const rows = await db
    .select()
    .from(metalRateSnapshots)
    .orderBy(desc(metalRateSnapshots.effectiveFromMs), desc(metalRateSnapshots.id))
    .limit(1);
  return rows[0];
}

export async function getPincode(
  db: CoreDb,
  pincode: string
): Promise<PincodeRow | undefined> {
  const rows = await db
    .select()
    .from(serviceablePincodes)
    .where(eq(serviceablePincodes.pincode, pincode))
    .limit(1);
  return rows[0];
}

export async function getActiveVariantsWithProducts(
  db: CoreDb,
  variantIds: readonly string[]
) {
  return db
    .select({
      variantId: productVariants.id,
      variantTitle: productVariants.title,
      productTitle: products.title,
      purity: products.purity,
      hsnCode: products.hsnCode,
      makingChargeMode: products.makingChargeMode,
      makingChargeValue: products.makingChargeValue,
      makingChargeOverridePaise: productVariants.makingChargeOverridePaise,
      stoneChargePaise: productVariants.stoneChargePaise,
      grossWeightMg: productVariants.grossWeightMg,
      lessWeightMg: productVariants.lessWeightMg,
      netWeightMg: productVariants.netWeightMg
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(
      and(
        inArray(productVariants.id, [...variantIds]),
        eq(productVariants.isActive, 1),
        eq(products.status, "ACTIVE")
      )
    );
}

/** Effective-dated GST lookup: latest schedule in force at `nowMs`. */
export async function getTaxSchedule(
  db: CoreDb,
  hsnCode: string,
  nowMs: number
): Promise<TaxScheduleRow | undefined> {
  const rows = await db
    .select()
    .from(taxRateSchedules)
    .where(
      and(
        eq(taxRateSchedules.hsnCode, hsnCode),
        eq(taxRateSchedules.supplyKind, "GOODS"),
        lte(taxRateSchedules.effectiveFromMs, nowMs),
        or(
          isNull(taxRateSchedules.effectiveUntilMs),
          gt(taxRateSchedules.effectiveUntilMs, nowMs)
        )
      )
    )
    .orderBy(desc(taxRateSchedules.effectiveFromMs))
    .limit(1);
  return rows[0];
}

export async function getPromotionByCode(
  db: CoreDb,
  code: string
): Promise<PromotionRow | undefined> {
  const rows = await db
    .select()
    .from(promotions)
    .where(eq(promotions.code, code))
    .limit(1);
  return rows[0];
}
