import { and, asc, desc, eq } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import {
  checkoutSessions,
  hallmarkRecords,
  orders,
  stores
} from "../../db/schema-core";

export type CheckoutSessionRow = typeof checkoutSessions.$inferSelect;
export type StoreRow = typeof stores.$inferSelect;

export async function findCheckoutSessionByIdForCustomer(
  db: CoreDb,
  sessionId: string,
  customerId: string
): Promise<CheckoutSessionRow | undefined> {
  const [row] = await db
    .select()
    .from(checkoutSessions)
    .where(
      and(
        eq(checkoutSessions.id, sessionId),
        eq(checkoutSessions.customerId, customerId)
      )
    )
    .limit(1);
  return row;
}

export async function findCheckoutSessionByCfOrderId(
  db: CoreDb,
  cfOrderId: string
): Promise<CheckoutSessionRow | undefined> {
  const [row] = await db
    .select()
    .from(checkoutSessions)
    .where(eq(checkoutSessions.cfOrderId, cfOrderId))
    .limit(1);
  return row;
}

export async function findDefaultOnlineWarehouseStore(
  db: CoreDb
): Promise<StoreRow | undefined> {
  const [row] = await db
    .select()
    .from(stores)
    .where(and(eq(stores.isOnlineWarehouse, 1), eq(stores.isActive, 1)))
    .orderBy(asc(stores.id))
    .limit(1);
  return row;
}

export async function findHallmarkByPieceId(db: CoreDb, pieceId: string) {
  const [row] = await db
    .select()
    .from(hallmarkRecords)
    .where(eq(hallmarkRecords.pieceId, pieceId))
    .limit(1);
  return row;
}

export async function findOrderSummaryFieldsById(db: CoreDb, orderId: string) {
  const [row] = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      gstInvoiceNumber: orders.gstInvoiceNumber,
      archiveVaultR2Key: orders.archiveVaultR2Key,
      paymentStatus: orders.paymentStatus
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  return row;
}

/**
 * Queries up to 25 stale `AWAITING_PAYMENT` sessions whose Cashfree session or reservation
 * is approaching/past expiry so the 5-minute cron reconciler can confirm via S2S or release locks.
 */
export async function listAwaitingCheckoutSessionsBatch(
  db: CoreDb,
  limit = 25
): Promise<CheckoutSessionRow[]> {
  return db
    .select()
    .from(checkoutSessions)
    .where(eq(checkoutSessions.status, "AWAITING_PAYMENT"))
    .orderBy(desc(checkoutSessions.createdAtMs))
    .limit(Math.max(1, Math.min(25, Math.trunc(limit))));
}
