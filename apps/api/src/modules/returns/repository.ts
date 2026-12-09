import type { ReturnRow } from "./mapper";

export async function findReturnById(
  db: D1Database,
  returnId: string
): Promise<ReturnRow | null> {
  return db
    .prepare(
      `SELECT id, order_id, order_line_id, customer_id, return_channel, receiving_store_id,
              quantity, reason_code, unboxing_media_r2_key, inspected_gross_weight_mg,
              quarantine_status, inspected_by_staff_id, created_at_ms, updated_at_ms
       FROM returns WHERE id = ? LIMIT 1`
    )
    .bind(returnId)
    .first<ReturnRow>();
}

export async function listReturnsByCustomerKeyset(args: {
  readonly db: D1Database;
  readonly customerId: string;
  readonly afterId: string | null;
  readonly limit: number;
}): Promise<readonly ReturnRow[]> {
  const fetchLimit = args.limit + 1;
  const res = args.afterId
    ? await args.db
        .prepare(
          `SELECT id, order_id, order_line_id, customer_id, return_channel, receiving_store_id,
                  quantity, reason_code, unboxing_media_r2_key, inspected_gross_weight_mg,
                  quarantine_status, inspected_by_staff_id, created_at_ms, updated_at_ms
           FROM returns WHERE customer_id = ? AND id < ? ORDER BY id DESC LIMIT ?`
        )
        .bind(args.customerId, args.afterId, fetchLimit)
        .all<ReturnRow>()
    : await args.db
        .prepare(
          `SELECT id, order_id, order_line_id, customer_id, return_channel, receiving_store_id,
                  quantity, reason_code, unboxing_media_r2_key, inspected_gross_weight_mg,
                  quarantine_status, inspected_by_staff_id, created_at_ms, updated_at_ms
           FROM returns WHERE customer_id = ? ORDER BY id DESC LIMIT ?`
        )
        .bind(args.customerId, fetchLimit)
        .all<ReturnRow>();
  return res.results;
}
