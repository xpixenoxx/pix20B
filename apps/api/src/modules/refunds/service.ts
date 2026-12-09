import type {
  IssueRefundRequest,
  IssueRefundResponse,
  StaffRoleDto
} from "@silver/api-contracts";
import type { WorkerBindings } from "../../bindings";
import { CashfreeAdapter } from "../../integrations/payments/cashfree.adapter";
import { appendAuditLog } from "../../lib/audit-chain";
import { AppError } from "../../lib/errors";
import { executeIdempotent } from "../../lib/idempotency";
import { writeSecurityEvent } from "../../lib/security-events";
import { writeInvoicePacket } from "../invoicing/archive";
import {
  allocateGstDocumentNumber,
  commitGstDocumentNumber
} from "../invoicing/sequence.service";
import { mulDivRound } from "../pricing/engine";
import { mapRefundRowToDto } from "./mapper";
import { findRefundById, findRefundByReturnId } from "./repository";

const MAKER_CHECKER_THRESHOLD_PAISE = 1_000_000; // ₹10,000
const STEP_UP_MAX_AGE_MS = 5 * 60 * 1000;

interface FrozenOrderContext {
  readonly id: string;
  readonly channel: "ONLINE" | "POS";
  readonly store_id: string;
  readonly rate_snapshot_id: string;
  readonly gst_invoice_number: string;
  readonly seller_gstin: string;
  readonly buyer_gstin: string | null;
  readonly kyc_pan_enc: string | null;
  readonly place_of_supply_state_code: string;
  readonly is_inter_state: number;
  readonly grand_total_paise: number;
  readonly payment_status: string;
  readonly fulfillment_status: string;
  readonly store_name: string;
  readonly store_state_code: string;
}

interface FrozenOrderLineContext {
  readonly id: string;
  readonly title_snapshot: string;
  readonly hsn_code: string;
  readonly purity: "925" | "990" | "999";
  readonly quantity: number;
  readonly unit_gross_weight_mg: number;
  readonly unit_less_weight_mg: number;
  readonly unit_net_weight_mg: number;
  readonly applied_rate_per_gram_paise: number;
  readonly metal_base_paise: number;
  readonly making_charge_paise: number;
  readonly stone_charge_paise: number;
  readonly allocated_discount_paise: number;
  readonly taxable_amount_paise: number;
  readonly applied_cgst_bps: number;
  readonly applied_sgst_bps: number;
  readonly applied_igst_bps: number;
  readonly tax_amount_paise: number;
  readonly refunded_qty: number;
  readonly barcode_tag: string | null;
  readonly huid_code: string | null;
}

function deltaProRata(total: number, beforeQty: number, addQty: number, totalQty: number): number {
  return (
    mulDivRound(total, beforeQty + addQty, totalQty) -
    mulDivRound(total, beforeQty, totalQty)
  );
}

export async function issueRefundForReturn(args: {
  readonly env: WorkerBindings;
  readonly staffId: string;
  readonly staffRole: StaffRoleDto;
  readonly idempotencyKey: string;
  readonly input: IssueRefundRequest;
  readonly requestId: string;
  readonly rawIp: string | null;
  readonly nowMs?: number;
}): Promise<IssueRefundResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const res = await executeIdempotent<IssueRefundResponse>({
    opsD1: args.env.DB_OPS_AUDIT,
    actorScope: `staff:${args.staffId}`,
    idempotencyKey: args.idempotencyKey,
    route: "/v1/admin/refunds",
    requestPayload: args.input,
    nowMs,
    handler: async () => {
      const ret = await args.env.DB_CORE.prepare(
        "SELECT id, order_id, order_line_id, quantity, quarantine_status FROM returns WHERE id = ? LIMIT 1"
      )
        .bind(args.input.returnId)
        .first<{
          id: string;
          order_id: string;
          order_line_id: string;
          quantity: number;
          quarantine_status: string;
        }>();
      if (!ret) {
        throw new AppError(404, "NOT_FOUND", "Return record not found");
      }
      if (
        ret.quarantine_status !== "RETURNED_QUARANTINE" &&
        ret.quarantine_status !== "QC_APPROVED_RESTOCKED"
      ) {
        throw new AppError(
          409,
          "CONFLICT",
          `Return must be received into quarantine before refunding (current: ${ret.quarantine_status})`
        );
      }

      const existingRefund = await findRefundByReturnId(
        args.env.DB_CORE,
        ret.order_id,
        ret.id
      );
      if (existingRefund) {
        throw new AppError(409, "CONFLICT", "Refund already issued for this return");
      }

      const order = await args.env.DB_CORE.prepare(
        `SELECT o.id, o.channel, o.store_id, o.rate_snapshot_id, o.gst_invoice_number,
                o.seller_gstin, o.buyer_gstin, o.kyc_pan_enc, o.place_of_supply_state_code,
                o.is_inter_state, o.grand_total_paise, o.payment_status, o.fulfillment_status,
                s.name AS store_name, s.state_code AS store_state_code
         FROM orders o
         JOIN stores s ON s.id = o.store_id
         WHERE o.id = ? LIMIT 1`
      )
        .bind(ret.order_id)
        .first<FrozenOrderContext>();
      if (!order) {
        throw new AppError(404, "NOT_FOUND", "Order not found");
      }

      const line = await args.env.DB_CORE.prepare(
        `SELECT id, title_snapshot, hsn_code, purity, quantity,
                unit_gross_weight_mg, unit_less_weight_mg, unit_net_weight_mg,
                applied_rate_per_gram_paise, metal_base_paise, making_charge_paise,
                stone_charge_paise, allocated_discount_paise, taxable_amount_paise,
                applied_cgst_bps, applied_sgst_bps, applied_igst_bps, tax_amount_paise,
                refunded_qty, barcode_tag, huid_code
         FROM order_lines WHERE id = ? AND order_id = ? LIMIT 1`
      )
        .bind(ret.order_line_id, order.id)
        .first<FrozenOrderLineContext>();
      if (!line) {
        throw new AppError(404, "NOT_FOUND", "Order line not found");
      }
      if (line.refunded_qty + ret.quantity > line.quantity) {
        throw new AppError(
          409,
          "CONFLICT",
          "Refund quantity exceeds remaining unrefunded units on order line"
        );
      }

      // Standard D1: compute strictly from frozen order_line values (never live GST/rates)
      const q = line.quantity;
      const r = line.refunded_qty;
      const k = ret.quantity;
      const refundTaxable = deltaProRata(line.taxable_amount_paise, r, k, q);
      const refundTax = deltaProRata(line.tax_amount_paise, r, k, q);
      const refundAmount = refundTaxable + refundTax;
      if (refundAmount <= 0) {
        throw new AppError(422, "VALIDATION_ERROR", "Computed refund amount must be positive");
      }

      if (refundAmount > MAKER_CHECKER_THRESHOLD_PAISE) {
        const staffRow = await args.env.DB_CORE.prepare(
          "SELECT last_step_up_auth_ms FROM staff_users WHERE id = ? LIMIT 1"
        )
          .bind(args.staffId)
          .first<{ last_step_up_auth_ms: number | null }>();
        const freshStepUp =
          staffRow?.last_step_up_auth_ms !== null &&
          staffRow?.last_step_up_auth_ms !== undefined &&
          nowMs - staffRow.last_step_up_auth_ms <= STEP_UP_MAX_AGE_MS;
        if (args.staffRole !== "OWNER" && !freshStepUp) {
          await writeSecurityEvent(args.env.DB_OPS_AUDIT, {
            eventKind: "STEP_UP_REQUIRED",
            severity: "HIGH",
            actorId: args.staffId,
            rawIp: args.rawIp,
            route: "/v1/admin/refunds",
            requestId: args.requestId,
            nowMs,
            details: { refundAmountPaise: refundAmount }
          });
          throw new AppError(
            403,
            "FORBIDDEN",
            "Refunds above Rs 10,000 require OWNER role or fresh <5m step-up authentication"
          );
        }
      }

      const refundMetalBase = deltaProRata(line.metal_base_paise, r, k, q);
      const refundMaking = deltaProRata(line.making_charge_paise, r, k, q);
      const refundStone = deltaProRata(line.stone_charge_paise, r, k, q);
      const refundDiscount = deltaProRata(line.allocated_discount_paise, r, k, q);
      const igstPaise = order.is_inter_state === 1 ? refundTax : 0;
      const cgstPaise =
        order.is_inter_state === 1 ? 0 : Math.floor(refundTax / 2);
      const sgstPaise =
        order.is_inter_state === 1 ? 0 : refundTax - cgstPaise;

      const payment = await args.env.DB_CORE.prepare(
        "SELECT method, gateway_order_id FROM payment_transactions WHERE order_id = ? AND status = 'CAPTURED' LIMIT 1"
      )
        .bind(order.id)
        .first<{ method: string; gateway_order_id: string | null }>();

      const refundId = `ref_${crypto.randomUUID().replaceAll("-", "")}`;
      let gatewayRefundId: string | null = null;
      let refundStatus: "PENDING" | "PROCESSED" = "PROCESSED";

      if (order.channel === "ONLINE" && payment?.gateway_order_id) {
        const gwRes = await new CashfreeAdapter(args.env).createRefund({
          cfOrderId: payment.gateway_order_id,
          refundId,
          refundAmountPaise: refundAmount,
          refundNote: args.input.reason ?? `Return ${ret.id}`
        });
        gatewayRefundId = gwRes.cfRefundId;
        refundStatus =
          gwRes.refundStatus.toUpperCase() === "SUCCESS"
            ? "PROCESSED"
            : "PENDING";
      }

      const seqAlloc = await allocateGstDocumentNumber(args.env, {
        kind: "CREDIT_NOTE",
        gstin: order.seller_gstin,
        idempotencyRef: ret.id,
        nowMs
      });

      const archiveRes = await writeInvoicePacket(args.env, {
        schemaVersion: 1,
        documentType: "CREDIT_NOTE",
        documentNumber: seqAlloc.documentNumber,
        fiscalYear: seqAlloc.fiscalYear,
        issuedAtMs: nowMs,
        originalInvoiceNumber: order.gst_invoice_number,
        seller: {
          legalName: order.store_name,
          gstin: order.seller_gstin,
          stateCode: order.store_state_code
        },
        buyer: {
          gstin: order.buyer_gstin,
          stateCode: order.place_of_supply_state_code,
          panEncRef: order.kyc_pan_enc
        },
        rateSnapshotId: order.rate_snapshot_id,
        isInterState: order.is_inter_state === 1,
        lines: [
          {
            title: line.title_snapshot,
            hsnCode: line.hsn_code,
            purity: line.purity,
            quantity: k,
            grossMg: line.unit_gross_weight_mg,
            lessMg: line.unit_less_weight_mg,
            netMg: line.unit_net_weight_mg,
            ratePerGramPaise: line.applied_rate_per_gram_paise,
            metalBasePaise: refundMetalBase,
            makingChargePaise: refundMaking,
            stoneChargePaise: refundStone,
            discountPaise: refundDiscount,
            taxablePaise: refundTaxable,
            cgstBps: line.applied_cgst_bps,
            sgstBps: line.applied_sgst_bps,
            igstBps: line.applied_igst_bps,
            taxPaise: refundTax,
            lineTotalPaise: refundAmount,
            barcodeTags: line.barcode_tag ? [line.barcode_tag] : [],
            huidCodes: line.huid_code ? [line.huid_code] : []
          }
        ],
        totals: {
          subtotalPaise: refundTaxable + refundDiscount,
          discountPaise: refundDiscount,
          cgstPaise,
          sgstPaise,
          igstPaise,
          grandTotalPaise: refundAmount
        },
        payment: {
          method: payment?.method ?? (order.channel === "POS" ? "POS_CASH" : "CASHFREE_ONLINE"),
          gatewayReference: gatewayRefundId
        }
      });

      const rem = await args.env.DB_CORE.prepare(
        "SELECT COALESCE(SUM(quantity - refunded_qty), 0) AS rem_qty FROM order_lines WHERE order_id = ?"
      )
        .bind(order.id)
        .first<{ rem_qty: number }>();
      const allReturned = (rem?.rem_qty ?? k) - k <= 0;
      const nextFulfillmentStatus = allReturned
        ? "RETURNED"
        : order.fulfillment_status;
      const nextPaymentStatus =
        refundStatus === "PROCESSED"
          ? allReturned
            ? "REFUNDED"
            : "PARTIALLY_REFUNDED"
          : order.payment_status;

      await args.env.DB_CORE.batch([
        args.env.DB_CORE.prepare(
          `INSERT INTO refunds (
             id, order_id, return_id, credit_note_number, amount_paise, refunded_tax_paise,
             gateway_refund_id, status, archive_vault_r2_key, approved_by_staff_id,
             created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          refundId,
          order.id,
          ret.id,
          seqAlloc.documentNumber,
          refundAmount,
          refundTax,
          gatewayRefundId,
          refundStatus,
          archiveRes.r2Key,
          args.staffId,
          nowMs,
          nowMs
        ),
        args.env.DB_CORE.prepare(
          "UPDATE order_lines SET refunded_qty = refunded_qty + ? WHERE id = ? AND refunded_qty + ? <= quantity"
        ).bind(k, line.id, k),
        args.env.DB_CORE.prepare(
          "UPDATE orders SET payment_status = ?, fulfillment_status = ?, updated_at_ms = ? WHERE id = ?"
        ).bind(nextPaymentStatus, nextFulfillmentStatus, nowMs, order.id)
      ]);

      await commitGstDocumentNumber(args.env, {
        kind: "CREDIT_NOTE",
        gstin: order.seller_gstin,
        fiscalYear: seqAlloc.fiscalYear,
        sequence: seqAlloc.sequence,
        orderRef: order.id
      });

      await appendAuditLog(args.env.DB_OPS_AUDIT, {
        actorType: "STAFF",
        actorId: args.staffId,
        action: "refund.issued",
        entityType: "refund",
        entityId: refundId,
        after: {
          orderId: order.id,
          returnId: ret.id,
          creditNoteNumber: seqAlloc.documentNumber,
          amountPaise: refundAmount,
          refundedTaxPaise: refundTax,
          status: refundStatus,
          archiveVaultR2Key: archiveRes.r2Key
        },
        requestId: args.requestId,
        nowMs
      });

      const saved = await findRefundById(args.env.DB_CORE, refundId);
      return {
        status: 201,
        body: {
          refund: mapRefundRowToDto(saved!),
          orderPaymentStatus: nextPaymentStatus,
          orderFulfillmentStatus: nextFulfillmentStatus
        }
      };
    }
  });
  return res.body;
}
