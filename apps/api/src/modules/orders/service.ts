import type {
  OrderDetailResponse,
  OrderListQuery,
  OrderPageResponse
} from "@silver/api-contracts";
import type { WorkerBindings } from "../../bindings";
import type { CoreDb } from "../../db/core-client";
import { loadKeyring } from "../../lib/crypto-keyring";
import { decodeKeysetCursor, encodeKeysetCursor } from "../../lib/cursor";
import { AppError } from "../../lib/errors";
import {
  CanonicalInvoicePacketSchema,
  verifyArchivedObject,
  type CanonicalInvoicePacket
} from "../invoicing/archive";
import { mapOrderDetail, mapOrderSummary } from "./mapper";
import {
  countOrderItemsForOrders,
  findOrderByIdForCustomer,
  listOrderLinesByOrderId,
  listOrdersPageForCustomer,
  listPaymentsByOrderId
} from "./repository";

export async function listCustomerOrders(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly customerId: string;
  readonly query: OrderListQuery;
}): Promise<OrderPageResponse> {
  const keyring = await loadKeyring(args.env.KEYRING_JSON);
  const cursorScope = `orders:${args.customerId}`;
  const cursor = args.query.cursor
    ? await decodeKeysetCursor(keyring, cursorScope, args.query.cursor)
    : null;

  const rows = await listOrdersPageForCustomer({
    db: args.db,
    customerId: args.customerId,
    limitPlusOne: args.query.limit + 1,
    cursor
  });

  const hasMore = rows.length > args.query.limit;
  const slice = hasMore ? rows.slice(0, args.query.limit) : rows;
  const itemCounts = await countOrderItemsForOrders(
    args.db,
    slice.map((r) => r.id)
  );

  const items = slice.map((row) =>
    mapOrderSummary(row, itemCounts.get(row.id) ?? 0)
  );

  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? await encodeKeysetCursor(keyring, cursorScope, {
          sortMs: last.createdAtMs,
          id: last.id
        })
      : null;

  return { items, nextCursor, hasMore };
}

export async function getCustomerOrderDetail(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly customerId: string;
  readonly orderId: string;
}): Promise<OrderDetailResponse> {
  const order = await findOrderByIdForCustomer(
    args.db,
    args.orderId,
    args.customerId
  );
  if (!order) {
    throw new AppError(404, "NOT_FOUND", "Order not found");
  }

  const [keyring, lines, payments] = await Promise.all([
    loadKeyring(args.env.KEYRING_JSON),
    listOrderLinesByOrderId(args.db, order.id),
    listPaymentsByOrderId(args.db, order.id)
  ]);

  return mapOrderDetail({ keyring, order, lines, payments });
}

export async function getCustomerOrderInvoicePacket(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly customerId: string;
  readonly orderId: string;
}): Promise<CanonicalInvoicePacket> {
  const order = await findOrderByIdForCustomer(
    args.db,
    args.orderId,
    args.customerId
  );
  if (!order) {
    throw new AppError(404, "NOT_FOUND", "Order not found");
  }

  const verification = await verifyArchivedObject(
    args.env,
    order.archiveVaultR2Key
  );
  if (!verification.exists || !verification.valid) {
    throw new AppError(
      500,
      "INTERNAL_ERROR",
      "Archived invoice integrity check failed"
    );
  }

  const object = await args.env.ARCHIVE_VAULT.get(order.archiveVaultR2Key);
  if (!object) {
    throw new AppError(404, "NOT_FOUND", "Archived invoice packet not found");
  }

  return CanonicalInvoicePacketSchema.parse(JSON.parse(await object.text()));
}
