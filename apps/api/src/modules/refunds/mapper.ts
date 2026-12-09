import type { RefundRecord } from "@silver/api-contracts";

export interface RefundRow {
  readonly id: string;
  readonly order_id: string;
  readonly return_id: string | null;
  readonly credit_note_number: string;
  readonly amount_paise: number;
  readonly refunded_tax_paise: number;
  readonly gateway_refund_id: string | null;
  readonly status: "PENDING" | "PROCESSED" | "FAILED";
  readonly archive_vault_r2_key: string;
  readonly approved_by_staff_id: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export function mapRefundRowToDto(row: RefundRow): RefundRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    returnId: row.return_id,
    creditNoteNumber: row.credit_note_number,
    amountPaise: row.amount_paise,
    refundedTaxPaise: row.refunded_tax_paise,
    gatewayRefundId: row.gateway_refund_id,
    status: row.status,
    archiveVaultR2Key: row.archive_vault_r2_key,
    processedAtMs: row.status === "PROCESSED" ? row.updated_at_ms : null,
    createdAtMs: row.created_at_ms
  };
}
