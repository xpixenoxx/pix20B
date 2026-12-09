import { and, desc, eq } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import {
  cashDrawerMovements,
  hallmarkRecords,
  inventoryBalances,
  pieces,
  posShifts,
  productVariants,
  products,
  staffUsers,
  stores
} from "../../db/schema-core";

export type PosShiftRow = typeof posShifts.$inferSelect;
export type PosCashMovementRow = typeof cashDrawerMovements.$inferSelect;
export type PosStoreRow = typeof stores.$inferSelect;

export async function findOpenShiftForTerminal(
  db: CoreDb,
  terminalId: string
): Promise<PosShiftRow | undefined> {
  const [row] = await db
    .select()
    .from(posShifts)
    .where(
      and(eq(posShifts.terminalId, terminalId), eq(posShifts.status, "OPEN"))
    )
    .orderBy(desc(posShifts.openedAtMs))
    .limit(1);
  return row;
}

export async function findShiftByIdForTerminal(
  db: CoreDb,
  shiftId: string,
  terminalId: string
): Promise<PosShiftRow | undefined> {
  const [row] = await db
    .select()
    .from(posShifts)
    .where(and(eq(posShifts.id, shiftId), eq(posShifts.terminalId, terminalId)))
    .limit(1);
  return row;
}

export async function findCashMovementById(
  db: CoreDb,
  movementId: string
): Promise<PosCashMovementRow | undefined> {
  const [row] = await db
    .select()
    .from(cashDrawerMovements)
    .where(eq(cashDrawerMovements.id, movementId))
    .limit(1);
  return row;
}

export async function findStoreById(
  db: CoreDb,
  storeId: string
): Promise<PosStoreRow | undefined> {
  const [row] = await db
    .select()
    .from(stores)
    .where(eq(stores.id, storeId))
    .limit(1);
  return row;
}

export async function findStaffNameById(
  db: CoreDb,
  staffId: string
): Promise<string | null> {
  const [row] = await db
    .select({ fullName: staffUsers.fullName })
    .from(staffUsers)
    .where(eq(staffUsers.id, staffId))
    .limit(1);
  return row?.fullName ?? null;
}

export async function findPieceByBarcodeTag(db: CoreDb, barcodeTag: string) {
  const [row] = await db
    .select({
      pieceId: pieces.id,
      barcodeTag: pieces.barcodeTag,
      productId: pieces.productId,
      variantId: pieces.variantId,
      storeId: pieces.storeId,
      purity: pieces.purity,
      grossWeightMg: pieces.grossWeightMg,
      lessWeightMg: pieces.lessWeightMg,
      netWeightMg: pieces.netWeightMg,
      status: pieces.status,
      productTitle: products.title,
      hsnCode: products.hsnCode,
      inventoryMode: products.inventoryMode,
      makingChargeMode: products.makingChargeMode,
      makingChargeValue: products.makingChargeValue,
      productStatus: products.status,
      variantTitle: productVariants.title,
      skuCode: productVariants.skuCode,
      makingChargeOverridePaise: productVariants.makingChargeOverridePaise,
      stoneChargePaise: productVariants.stoneChargePaise,
      variantActive: productVariants.isActive,
      huidCode: hallmarkRecords.huidCode
    })
    .from(pieces)
    .innerJoin(products, eq(pieces.productId, products.id))
    .innerJoin(productVariants, eq(pieces.variantId, productVariants.id))
    .leftJoin(hallmarkRecords, eq(hallmarkRecords.pieceId, pieces.id))
    .where(eq(pieces.barcodeTag, barcodeTag))
    .limit(1);
  return row;
}

export async function findVariantBySkuCode(db: CoreDb, skuCode: string) {
  const [row] = await db
    .select({
      variantId: productVariants.id,
      productId: products.id,
      productTitle: products.title,
      variantTitle: productVariants.title,
      skuCode: productVariants.skuCode,
      purity: products.purity,
      hsnCode: products.hsnCode,
      inventoryMode: products.inventoryMode,
      makingChargeMode: products.makingChargeMode,
      makingChargeValue: products.makingChargeValue,
      makingChargeOverridePaise: productVariants.makingChargeOverridePaise,
      stoneChargePaise: productVariants.stoneChargePaise,
      grossWeightMg: productVariants.grossWeightMg,
      lessWeightMg: productVariants.lessWeightMg,
      netWeightMg: productVariants.netWeightMg,
      productStatus: products.status,
      variantActive: productVariants.isActive
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(eq(productVariants.skuCode, skuCode))
    .limit(1);
  return row;
}

export async function findVariantWithProductById(
  db: CoreDb,
  variantId: string
) {
  const [row] = await db
    .select({
      variantId: productVariants.id,
      productId: products.id,
      productTitle: products.title,
      variantTitle: productVariants.title,
      skuCode: productVariants.skuCode,
      purity: products.purity,
      hsnCode: products.hsnCode,
      inventoryMode: products.inventoryMode,
      makingChargeMode: products.makingChargeMode,
      makingChargeValue: products.makingChargeValue,
      makingChargeOverridePaise: productVariants.makingChargeOverridePaise,
      stoneChargePaise: productVariants.stoneChargePaise,
      grossWeightMg: productVariants.grossWeightMg,
      lessWeightMg: productVariants.lessWeightMg,
      netWeightMg: productVariants.netWeightMg,
      productStatus: products.status,
      variantActive: productVariants.isActive
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(eq(productVariants.id, variantId))
    .limit(1);
  return row;
}

export async function findStoreInventoryBalance(
  db: CoreDb,
  variantId: string,
  storeId: string
) {
  const [row] = await db
    .select({
      id: inventoryBalances.id,
      availableQty: inventoryBalances.availableQty,
      reservedQty: inventoryBalances.reservedQty
    })
    .from(inventoryBalances)
    .where(
      and(
        eq(inventoryBalances.variantId, variantId),
        eq(inventoryBalances.storeId, storeId)
      )
    )
    .limit(1);
  return row;
}
