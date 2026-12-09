import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import {
  orderLines,
  orders,
  paymentTransactions
} from "../../db/schema-core";
import type { KeysetSortTuple } from "../../lib/cursor";

export type OrderRow = typeof orders.$inferSelect;
export type OrderLineRow = typeof orderLines.$inferSelect;
export type PaymentTransactionRow = typeof paymentTransactions.$inferSelect;

/**
 * SQL-Level Anti-IDOR (`Standard B4`):
 * Fetches an order by `id` ONLY when `customer_id = ?` matches the authenticated customer.
 */
export async function findOrderByIdForCustomer(
  db: CoreDb,
  orderId: string,
  customerId: string
): Promise<OrderRow | undefined> {
  const [row] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.customerId, customerId)))
    .limit(1);
  return row;
}

export async function listOrderLinesByOrderId(
  db: CoreDb,
  orderId: string
): Promise<OrderLineRow[]> {
  return db
    .select()
    .from(orderLines)
    .where(eq(orderLines.orderId, orderId))
    .orderBy(asc(orderLines.createdAtMs), asc(orderLines.id));
}

export async function listPaymentsByOrderId(
  db: CoreDb,
  orderId: string
): Promise<PaymentTransactionRow[]> {
  return db
    .select()
    .from(paymentTransactions)
    .where(eq(paymentTransactions.orderId, orderId))
    .orderBy(asc(paymentTransactions.createdAtMs));
}

/**
 * Keyset-paginated customer order list (`idx_orders_customer_keyset (customer_id, created_at_ms DESC, id DESC)`).
 * Uses native SQLite row-value tuple comparison `(created_at_ms, id) < (?, ?)`.
 */
export async function listOrdersPageForCustomer(args: {
  readonly db: CoreDb;
  readonly customerId: string;
  readonly limitPlusOne: number;
  readonly cursor: KeysetSortTuple | null;
}): Promise<OrderRow[]> {
  const seekCondition = args.cursor
    ? sql`(${orders.createdAtMs}, ${orders.id}) < (${args.cursor.sortMs}, ${args.cursor.id})`
    : undefined;

  return args.db
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.customerId, args.customerId),
        ...(seekCondition ? [seekCondition] : [])
      )
    )
    .orderBy(desc(orders.createdAtMs), desc(orders.id))
    .limit(args.limitPlusOne);
}

export async function countOrderItemsForOrders(
  db: CoreDb,
  orderIds: readonly string[]
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (orderIds.length === 0) {
    return map;
  }
  const rows = await db
    .select({
      orderId: orderLines.orderId,
      quantity: orderLines.quantity
    })
    .from(orderLines)
    .where(inArray(orderLines.orderId, [...orderIds]));

  for (const r of rows) {
    map.set(r.orderId, (map.get(r.orderId) ?? 0) + r.quantity);
  }
  return map;
}
