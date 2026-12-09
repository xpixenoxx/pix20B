import type {
  CreateReturnRequest,
  QcDecisionRequest,
  ReceiveQuarantineRequest,
  ReturnItem,
  ReturnListResponse
} from "@silver/api-contracts";
import type { WorkerBindings } from "../../bindings";
import { appendAuditLog } from "../../lib/audit-chain";
import { loadKeyring } from "../../lib/crypto-keyring";
import { decodeKeysetCursor, encodeKeysetCursor } from "../../lib/cursor";
import { AppError } from "../../lib/errors";
import { mapReturnRowToDto, type ReturnRow } from "./mapper";
import { findReturnById, listReturnsByCustomerKeyset } from "./repository";

const DAY_MS = 86_400_000;

interface OrderLineReturnContext {
  readonly id: string;
  readonly order_id: string;
  readonly variant_id: string;
  readonly piece_id: string | null;
  readonly quantity: number;
  readonly refunded_qty: number;
  readonly is_returnable: number;
  readonly return_window_days: number;
}

export async function requestReturn(args: {
  readonly env: WorkerBindings;
  readonly actorType: "CUSTOMER" | "STAFF";
  readonly actorId: string;
  readonly input: CreateReturnRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<ReturnItem> {
  const nowMs = args.nowMs ?? Date.now();
  const orderSql =
    args.actorType === "CUSTOMER"
      ? "SELECT id, channel, customer_id, store_id, fulfillment_status, updated_at_ms FROM orders WHERE id = ? AND customer_id = ? LIMIT 1"
      : "SELECT id, channel, customer_id, store_id, fulfillment_status, updated_at_ms FROM orders WHERE id = ? LIMIT 1";
  const orderStmt =
    args.actorType === "CUSTOMER"
      ? args.env.DB_CORE.prepare(orderSql).bind(args.input.orderId, args.actorId)
      : args.env.DB_CORE.prepare(orderSql).bind(args.input.orderId);

  const order = await orderStmt.first<{
    id: string;
    channel: "ONLINE" | "POS";
    customer_id: string | null;
    store_id: string;
    fulfillment_status: string;
    updated_at_ms: number;
  }>();
  if (!order) {
    throw new AppError(404, "NOT_FOUND", "Order not found");
  }
  if (
    order.fulfillment_status !== "DELIVERED" &&
    order.fulfillment_status !== "POS_HANDOVER"
  ) {
    throw new AppError(
      409,
      "CONFLICT",
      "Only delivered or handed-over orders can be returned"
    );
  }

  const line = await args.env.DB_CORE.prepare(
    `SELECT ol.id, ol.order_id, ol.variant_id, ol.piece_id, ol.quantity, ol.refunded_qty,
            c.is_returnable, c.return_window_days
     FROM order_lines ol
     JOIN products p ON p.id = ol.product_id
     JOIN categories c ON c.id = p.category_id
     WHERE ol.id = ? AND ol.order_id = ?
     LIMIT 1`
  )
    .bind(args.input.orderLineId, order.id)
    .first<OrderLineReturnContext>();
  if (!line) {
    throw new AppError(404, "NOT_FOUND", "Order line not found");
  }
  if (line.is_returnable === 0 || line.return_window_days <= 0) {
    throw new AppError(
      422,
      "VALIDATION_ERROR",
      "Items in this category are non-returnable"
    );
  }

  const shipment = await args.env.DB_CORE.prepare(
    "SELECT delivered_at_ms FROM shipments WHERE order_id = ? ORDER BY created_at_ms DESC LIMIT 1"
  )
    .bind(order.id)
    .first<{ delivered_at_ms: number | null }>();
  const deliveredAtMs = shipment?.delivered_at_ms ?? order.updated_at_ms;
  if (nowMs > deliveredAtMs + line.return_window_days * DAY_MS) {
    throw new AppError(422, "VALIDATION_ERROR", "Return window has expired");
  }

  const claimed = await args.env.DB_CORE.prepare(
    `SELECT COALESCE(SUM(quantity), 0) AS qty_claimed
     FROM returns WHERE order_id = ? AND order_line_id = ? AND quarantine_status != 'QC_REJECTED'`
  )
    .bind(order.id, line.id)
    .first<{ qty_claimed: number }>();
  const remaining =
    line.quantity - Math.max(line.refunded_qty, claimed?.qty_claimed ?? 0);
  if (args.input.qty > remaining) {
    throw new AppError(
      409,
      "CONFLICT",
      "Requested return quantity exceeds remaining returnable units"
    );
  }

  const receivingStoreId = args.input.receivingStoreId ?? order.store_id;
  const returnChannel =
    args.input.returnChannel ??
    (order.channel === "ONLINE" ? "ONLINE_RVP" : "IN_STORE_DROP");
  const returnId = `ret_${crypto.randomUUID().replaceAll("-", "")}`;

  await args.env.DB_CORE.prepare(
    `INSERT INTO returns (
      id, order_id, order_line_id, customer_id, return_channel, receiving_store_id,
      quantity, reason_code, unboxing_media_r2_key, inspected_gross_weight_mg,
      quarantine_status, inspected_by_staff_id, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'REQUESTED', NULL, ?, ?)`
  )
    .bind(
      returnId,
      order.id,
      line.id,
      order.customer_id,
      returnChannel,
      receivingStoreId,
      args.input.qty,
      args.input.reasonCode,
      nowMs,
      nowMs
    )
    .run();

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: args.actorType === "CUSTOMER" ? "SYSTEM" : "STAFF",
    actorId: args.actorId,
    action: "return.requested",
    entityType: "return",
    entityId: returnId,
    after: {
      orderId: order.id,
      orderLineId: line.id,
      qty: args.input.qty,
      reasonCode: args.input.reasonCode,
      returnChannel
    },
    requestId: args.requestId,
    nowMs
  });

  const created = await findReturnById(args.env.DB_CORE, returnId);
  return mapReturnRowToDto(created!);
}

export async function listCustomerReturns(args: {
  readonly env: WorkerBindings;
  readonly customerId: string;
  readonly cursor: string | undefined;
  readonly limit: number;
}): Promise<ReturnListResponse> {
  const keyring = await loadKeyring(args.env.KEYRING_JSON);
  const scope = `returns:${args.customerId}`;
  const decoded = args.cursor
    ? await decodeKeysetCursor(keyring, scope, args.cursor)
    : null;
  const rows = await listReturnsByCustomerKeyset({
    db: args.env.DB_CORE,
    customerId: args.customerId,
    afterId: decoded?.id ?? null,
    limit: args.limit
  });
  const hasMore = rows.length > args.limit;
  const sliced = hasMore ? rows.slice(0, args.limit) : rows;
  const last = sliced.at(-1);
  return {
    items: sliced.map(mapReturnRowToDto),
    nextCursor:
      hasMore && last
        ? await encodeKeysetCursor(keyring, scope, {
            sortMs: last.created_at_ms,
            id: last.id
          })
        : null
  };
}

export async function receiveReturnIntoQuarantine(args: {
  readonly env: WorkerBindings;
  readonly staffId: string;
  readonly returnId: string;
  readonly input: ReceiveQuarantineRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<ReturnItem> {
  const nowMs = args.nowMs ?? Date.now();
  const proofHead = await args.env.MEDIA_BUCKET.head(
    args.input.unboxingMediaR2Key
  );
  if (!proofHead) {
    throw new AppError(
      422,
      "DISPATCH_PROOF_REQUIRED",
      "Mandatory unboxing photo/video must exist in MEDIA_BUCKET before quarantine intake"
    );
  }

  const row = await findReturnById(args.env.DB_CORE, args.returnId);
  if (!row) {
    throw new AppError(404, "NOT_FOUND", "Return record not found");
  }
  if (
    row.quarantine_status !== "REQUESTED" &&
    row.quarantine_status !== "IN_TRANSIT"
  ) {
    throw new AppError(
      409,
      "CONFLICT",
      `Return cannot enter quarantine from state ${row.quarantine_status}`
    );
  }

  const line = await args.env.DB_CORE.prepare(
    "SELECT variant_id, piece_id FROM order_lines WHERE id = ? LIMIT 1"
  )
    .bind(row.order_line_id)
    .first<{ variant_id: string; piece_id: string | null }>();
  if (!line) {
    throw new AppError(404, "NOT_FOUND", "Order line not found");
  }

  const targetStoreId = args.input.receivingStoreId ?? row.receiving_store_id;
  const balId = `inv_${crypto.randomUUID().replaceAll("-", "")}`;
  const stmts = [
    args.env.DB_CORE.prepare(
      `UPDATE returns
       SET quarantine_status = 'RETURNED_QUARANTINE',
           unboxing_media_r2_key = ?,
           receiving_store_id = ?,
           inspected_gross_weight_mg = ?,
           inspected_by_staff_id = ?,
           updated_at_ms = ?
       WHERE id = ? AND quarantine_status IN ('REQUESTED', 'IN_TRANSIT')`
    ).bind(
      args.input.unboxingMediaR2Key,
      targetStoreId,
      args.input.inspectedGrossWeightMg ?? null,
      args.staffId,
      nowMs,
      row.id
    ),
    args.env.DB_CORE.prepare(
      `INSERT INTO inventory_balances (
         id, variant_id, store_id, available_qty, reserved_qty, quarantine_qty, updated_at_ms
       ) VALUES (?, ?, ?, 0, 0, ?, ?)
       ON CONFLICT(variant_id, store_id) DO UPDATE SET
         quarantine_qty = inventory_balances.quarantine_qty + excluded.quarantine_qty,
         updated_at_ms = excluded.updated_at_ms`
    ).bind(balId, line.variant_id, targetStoreId, row.quantity, nowMs)
  ];
  if (line.piece_id) {
    stmts.push(
      args.env.DB_CORE.prepare(
        "UPDATE pieces SET status = 'returned_quarantine', store_id = ?, updated_at_ms = ? WHERE id = ?"
      ).bind(targetStoreId, nowMs, line.piece_id)
    );
  }
  await args.env.DB_CORE.batch(stmts);

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staffId,
    action: "return.received_quarantine",
    entityType: "return",
    entityId: row.id,
    before: { quarantineStatus: row.quarantine_status },
    after: {
      quarantineStatus: "RETURNED_QUARANTINE",
      receivingStoreId: targetStoreId,
      unboxingMediaR2Key: args.input.unboxingMediaR2Key
    },
    requestId: args.requestId,
    nowMs
  });

  const updated = await findReturnById(args.env.DB_CORE, row.id);
  return mapReturnRowToDto(updated!);
}

export async function decideReturnQc(args: {
  readonly env: WorkerBindings;
  readonly staffId: string;
  readonly returnId: string;
  readonly input: QcDecisionRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<ReturnItem> {
  const nowMs = args.nowMs ?? Date.now();
  const row = await findReturnById(args.env.DB_CORE, args.returnId);
  if (!row) {
    throw new AppError(404, "NOT_FOUND", "Return record not found");
  }
  if (row.quarantine_status !== "RETURNED_QUARANTINE") {
    throw new AppError(
      409,
      "CONFLICT",
      "Return must be in RETURNED_QUARANTINE state for QC decision"
    );
  }

  const line = await args.env.DB_CORE.prepare(
    "SELECT variant_id, piece_id FROM order_lines WHERE id = ? LIMIT 1"
  )
    .bind(row.order_line_id)
    .first<{ variant_id: string; piece_id: string | null }>();
  if (!line) {
    throw new AppError(404, "NOT_FOUND", "Order line not found");
  }

  const nextStatus: ReturnRow["quarantine_status"] =
    args.input.decision === "APPROVE_RESTOCK"
      ? "QC_APPROVED_RESTOCKED"
      : "QC_REJECTED";

  if (args.input.decision === "APPROVE_RESTOCK") {
    const stmts = [
      args.env.DB_CORE.prepare(
        `UPDATE returns
         SET quarantine_status = 'QC_APPROVED_RESTOCKED',
             inspected_gross_weight_mg = COALESCE(?, inspected_gross_weight_mg),
             inspected_by_staff_id = ?,
             updated_at_ms = ?
         WHERE id = ? AND quarantine_status = 'RETURNED_QUARANTINE'`
      ).bind(
        args.input.inspectedGrossWeightMg ?? null,
        args.staffId,
        nowMs,
        row.id
      ),
      args.env.DB_CORE.prepare(
        `UPDATE inventory_balances
         SET quarantine_qty = quarantine_qty - ?,
             available_qty = available_qty + ?,
             updated_at_ms = ?
         WHERE variant_id = ? AND store_id = ?`
      ).bind(
        row.quantity,
        row.quantity,
        nowMs,
        line.variant_id,
        row.receiving_store_id
      )
    ];
    if (line.piece_id) {
      stmts.push(
        args.env.DB_CORE.prepare(
          "UPDATE pieces SET status = 'available', updated_at_ms = ? WHERE id = ?"
        ).bind(nowMs, line.piece_id)
      );
    }
    await args.env.DB_CORE.batch(stmts);
  } else {
    await args.env.DB_CORE.prepare(
      `UPDATE returns
       SET quarantine_status = 'QC_REJECTED',
           inspected_gross_weight_mg = COALESCE(?, inspected_gross_weight_mg),
           inspected_by_staff_id = ?,
           updated_at_ms = ?
       WHERE id = ? AND quarantine_status = 'RETURNED_QUARANTINE'`
    )
      .bind(
        args.input.inspectedGrossWeightMg ?? null,
        args.staffId,
        nowMs,
        row.id
      )
      .run();
  }

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staffId,
    action: "return.qc_decided",
    entityType: "return",
    entityId: row.id,
    before: { quarantineStatus: row.quarantine_status },
    after: {
      quarantineStatus: nextStatus,
      decision: args.input.decision
    },
    requestId: args.requestId,
    nowMs
  });

  const updated = await findReturnById(args.env.DB_CORE, row.id);
  return mapReturnRowToDto(updated!);
}
