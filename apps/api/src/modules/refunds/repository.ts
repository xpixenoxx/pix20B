import type { RefundRow } from "./mapper";

export async function findRefundById(
  db: D1Database,
  refundId: string
): Promise<RefundRow | null> {
  return db
    .prepare(
      `SELECT id, order_id, return_id, credit_note_number, amount_paise, refunded_tax_paise,
              gateway_refund_id, status, archive_vault_r2_key, approved_by_staff_id,
              created_at_ms, updated_at_ms
       FROM refunds WHERE id = ? LIMIT 1`
    )
    .bind(refundId)
    .first<RefundRow>();
}

export async function findRefundByReturnId(
  db: D1Database,
  orderId: string,
  returnId: string
): Promise<RefundRow | null> {
  return db
    .prepare(
      `SELECT id, order_id, return_id, credit_note_number, amount_paise, refunded_tax_paise,
              gateway_refund_id, status, archive_vault_r2_key, approved_by_staff_id,
              created_at_ms, updated_at_ms
       FROM refunds WHERE order_id = ? AND return_id = ? LIMIT 1`
    )
    .bind(orderId, returnId)
    .first<RefundRow>();
}
