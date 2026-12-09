import type { ReturnItem } from "@silver/api-contracts";

export interface ReturnRow {
  readonly id: string;
  readonly order_id: string;
  readonly order_line_id: string;
  readonly customer_id: string | null;
  readonly return_channel: "ONLINE_RVP" | "IN_STORE_DROP";
  readonly receiving_store_id: string;
  readonly quantity: number;
  readonly reason_code: string;
  readonly unboxing_media_r2_key: string | null;
  readonly inspected_gross_weight_mg: number | null;
  readonly quarantine_status:
    | "REQUESTED"
    | "IN_TRANSIT"
    | "RETURNED_QUARANTINE"
    | "QC_APPROVED_RESTOCKED"
    | "QC_REJECTED";
  readonly inspected_by_staff_id: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export function mapReturnRowToDto(row: ReturnRow): ReturnItem {
  return {
    id: row.id,
    orderId: row.order_id,
    orderLineId: row.order_line_id,
    customerId: row.customer_id,
    returnChannel: row.return_channel,
    receivingStoreId: row.receiving_store_id,
    qty: row.quantity,
    reasonCode: row.reason_code,
    quarantineStatus: row.quarantine_status,
    unboxingMediaR2Key: row.unboxing_media_r2_key,
    inspectedGrossWeightMg: row.inspected_gross_weight_mg,
    inspectedByStaffId: row.inspected_by_staff_id,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms
  };
}
