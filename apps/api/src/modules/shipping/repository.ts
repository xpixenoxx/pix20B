import { and, eq, isNotNull } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import {
  orderLines,
  orders,
  serviceablePincodes,
  shipments
} from "../../db/schema-core";

export type ServiceablePincodeRow = typeof serviceablePincodes.$inferSelect;
export type ShipmentRow = typeof shipments.$inferSelect;
export type OrderForShipmentRow = typeof orders.$inferSelect;

/**
 * Single primary-key lookup (`SEARCH serviceable_pincodes USING INDEX sqlite_autoindex_serviceable_pincodes_1`).
 * Guarantees `meta.rows_read <= 1` and `< 2ms` local D1 latency with zero external courier HTTP dependency.
 */
export async function findServiceablePincode(
  db: CoreDb,
  pincode: string
): Promise<ServiceablePincodeRow | undefined> {
  const [row] = await db
    .select()
    .from(serviceablePincodes)
    .where(eq(serviceablePincodes.pincode, pincode))
    .limit(1);
  return row;
}

export async function findShipmentById(
  db: CoreDb,
  shipmentId: string
): Promise<ShipmentRow | undefined> {
  const [row] = await db
    .select()
    .from(shipments)
    .where(eq(shipments.id, shipmentId))
    .limit(1);
  return row;
}

export async function findShipmentByOrderId(
  db: CoreDb,
  orderId: string
): Promise<ShipmentRow | undefined> {
  const [row] = await db
    .select()
    .from(shipments)
    .where(eq(shipments.orderId, orderId))
    .limit(1);
  return row;
}

export async function findShipmentByAwb(
  db: CoreDb,
  awbNumber: string
): Promise<ShipmentRow | undefined> {
  const [row] = await db
    .select()
    .from(shipments)
    .where(eq(shipments.awbNumber, awbNumber))
    .limit(1);
  return row;
}

/**
 * SQL-Level Anti-IDOR (`Standard B4`):
 * Fetches shipment ONLY when parent order belongs to authenticated `customer_id`.
 */
export async function findShipmentForCustomerOrder(
  db: CoreDb,
  orderId: string,
  customerId: string
): Promise<ShipmentRow | undefined> {
  const [row] = await db
    .select({
      id: shipments.id,
      orderId: shipments.orderId,
      carrierTier: shipments.carrierTier,
      awbNumber: shipments.awbNumber,
      insuredValuePaise: shipments.insuredValuePaise,
      tamperSealSerial: shipments.tamperSealSerial,
      weighedPackageGrams: shipments.weighedPackageGrams,
      packingMediaR2Key: shipments.packingMediaR2Key,
      stealthLabelVerified: shipments.stealthLabelVerified,
      otpDeliveryRequired: shipments.otpDeliveryRequired,
      status: shipments.status,
      manifestedAtMs: shipments.manifestedAtMs,
      deliveredAtMs: shipments.deliveredAtMs,
      createdAtMs: shipments.createdAtMs,
      updatedAtMs: shipments.updatedAtMs
    })
    .from(shipments)
    .innerJoin(orders, eq(shipments.orderId, orders.id))
    .where(and(eq(orders.id, orderId), eq(orders.customerId, customerId)))
    .limit(1);
  return row;
}

export async function findOrderForShipmentCreation(
  db: CoreDb,
  orderId: string
): Promise<OrderForShipmentRow | undefined> {
  const [row] = await db
    .select()
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  return row;
}

export async function orderHasHallmarkedPiece(
  db: CoreDb,
  orderId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: orderLines.id })
    .from(orderLines)
    .where(and(eq(orderLines.orderId, orderId), isNotNull(orderLines.huidCode)))
    .limit(1);
  return row !== undefined;
}
