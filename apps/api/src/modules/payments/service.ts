import type { CashfreeWebhookAckResponse } from "@silver/api-contracts";
import type { WorkerBindings } from "../../bindings";
import type { CoreDb } from "../../db/core-client";
import {
  CashfreeAdapter,
  WebhookVerificationError
} from "../../integrations/payments/cashfree.adapter";
import { appendAuditLog, sha256Hex } from "../../lib/audit-chain";
import { AppError } from "../../lib/errors";
import { writeSecurityEvent } from "../../lib/security-events";
import { findCheckoutSessionByCfOrderId } from "../checkout/repository";
import {
  finalizeCheckoutOrder,
  markCheckoutSessionFailed
} from "../checkout/service";

export async function handleCashfreeWebhook(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly rawBody: string;
  readonly timestampHeader: string | undefined;
  readonly signatureHeader: string | undefined;
  readonly requestId: string;
  readonly rawIp: string | null;
  readonly execCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly nowMs?: number;
}): Promise<CashfreeWebhookAckResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const adapter = new CashfreeAdapter(args.env);

  let verified;
  try {
    verified = await adapter.verifyWebhook({
      rawBody: args.rawBody,
      timestampHeader: args.timestampHeader,
      signatureHeader: args.signatureHeader,
      nowMs
    });
  } catch (err) {
    if (err instanceof WebhookVerificationError) {
      await writeSecurityEvent(args.env.DB_OPS_AUDIT, {
        eventKind:
          err.reason === "REPLAY_REJECTED"
            ? "WEBHOOK_REPLAY_REJECTED"
            : "WEBHOOK_HMAC_INVALID",
        severity: "HIGH",
        rawIp: args.rawIp,
        route: "/v1/payments/webhooks/cashfree",
        requestId: args.requestId,
        nowMs,
        details: { reason: err.reason }
      });
      throw new AppError(
        err.statusCode,
        err.statusCode === 400 ? "VALIDATION_ERROR" : "UNAUTHORIZED",
        err.message
      );
    }
    throw err;
  }

  const payloadSha256 = await sha256Hex(args.rawBody);

  // Race-safe event deduplication via PRIMARY KEY (cf_event_id) in DB_OPS_AUDIT
  const insertRes = await args.env.DB_OPS_AUDIT.prepare(
    `INSERT INTO payment_webhook_events (
      cf_event_id, event_type, cf_order_id, signature_verified,
      payload_sha256, processed_status, received_at_ms
    ) VALUES (?, ?, ?, 1, ?, 'PROCESSED', ?)
    ON CONFLICT(cf_event_id) DO NOTHING`
  )
    .bind(
      verified.cfEventId,
      verified.eventType,
      verified.cfOrderId,
      payloadSha256,
      nowMs
    )
    .run();

  const session = await findCheckoutSessionByCfOrderId(
    args.db,
    verified.cfOrderId
  );

  if (insertRes.meta.changes === 0) {
    const lateQueued =
      session?.status === "CANCELLED" &&
      session.cfPaymentSessionId?.startsWith("ref_late_") === true;
    return {
      received: true,
      duplicate: true,
      orderId: session?.confirmedOrderId ?? null,
      lateCaptureRefundQueued: lateQueued,
      refundId: lateQueued ? session?.cfPaymentSessionId ?? null : null
    };
  }

  if (verified.eventType === "REFUND_STATUS_WEBHOOK") {
    const refundOrderId = await handleRefundStatusWebhook({
      env: args.env,
      cfEventId: verified.cfEventId,
      refundId: verified.refundId,
      cfRefundId: verified.cfRefundId,
      cfOrderId: verified.cfOrderId,
      refundStatus: verified.refundStatus,
      requestId: args.requestId,
      nowMs
    });
    return {
      received: true,
      duplicate: false,
      orderId: refundOrderId ?? session?.confirmedOrderId ?? null,
      lateCaptureRefundQueued: false,
      refundId: verified.refundId ?? verified.cfRefundId ?? null
    };
  }

  if (!session) {
    return {
      received: true,
      duplicate: false,
      orderId: null,
      lateCaptureRefundQueued: false,
      refundId: null
    };
  }

  if (verified.eventType === "PAYMENT_SUCCESS_WEBHOOK") {
    try {
      const outcome = await finalizeCheckoutOrder({
        env: args.env,
        db: args.db,
        session,
        isCod: false,
        capturedAmountPaise:
          verified.paymentAmountPaise ?? session.quotedGrandTotalPaise,
        cfPaymentId: verified.cfPaymentId,
        requestId: args.requestId,
        execCtx: args.execCtx,
        nowMs
      });

      if (outcome.outcome === "LATE_CAPTURE_REFUND_QUEUED") {
        return {
          received: true,
          duplicate: false,
          orderId: null,
          lateCaptureRefundQueued: true,
          refundId: outcome.refundId
        };
      }

      return {
        received: true,
        duplicate: false,
        orderId: outcome.orderId,
        lateCaptureRefundQueued: false,
        refundId: null
      };
    } catch (err) {
      await args.env.DB_OPS_AUDIT.prepare(
        "UPDATE payment_webhook_events SET processed_status = 'FAILED' WHERE cf_event_id = ?"
      )
        .bind(verified.cfEventId)
        .run();
      throw err;
    }
  }

  if (
    verified.eventType === "PAYMENT_FAILED_WEBHOOK" ||
    verified.eventType === "PAYMENT_USER_DROPPED_WEBHOOK"
  ) {
    await markCheckoutSessionFailed({
      env: args.env,
      cfOrderId: verified.cfOrderId,
      nowMs
    });
  }

  return {
    received: true,
    duplicate: false,
    orderId: session.confirmedOrderId ?? null,
    lateCaptureRefundQueued: false,
    refundId: null
  };
}

async function handleRefundStatusWebhook(args: {
  readonly env: WorkerBindings;
  readonly cfEventId: string;
  readonly refundId: string | null;
  readonly cfRefundId: string | null;
  readonly cfOrderId: string;
  readonly refundStatus: string | null;
  readonly requestId: string;
  readonly nowMs: number;
}): Promise<string | null> {
  const row = args.refundId
    ? await args.env.DB_CORE.prepare(
        "SELECT id, order_id, amount_paise, status FROM refunds WHERE id = ? LIMIT 1"
      )
        .bind(args.refundId)
        .first<{
          id: string;
          order_id: string;
          amount_paise: number;
          status: string;
        }>()
    : args.cfRefundId
      ? await args.env.DB_CORE.prepare(
          "SELECT id, order_id, amount_paise, status FROM refunds WHERE gateway_refund_id = ? LIMIT 1"
        )
          .bind(args.cfRefundId)
          .first<{
            id: string;
            order_id: string;
            amount_paise: number;
            status: string;
          }>()
      : null;

  if (!row) {
    return null;
  }

  const normalized = (args.refundStatus ?? "").toUpperCase();
  const nextStatus =
    normalized === "SUCCESS"
      ? "PROCESSED"
      : normalized === "FAILED" || normalized === "CANCELLED"
        ? "FAILED"
        : "PENDING";

  if (nextStatus === "PENDING") {
    return row.order_id;
  }

  await args.env.DB_CORE.prepare(
    "UPDATE refunds SET status = ?, gateway_refund_id = COALESCE(gateway_refund_id, ?), updated_at_ms = ? WHERE id = ?"
  )
    .bind(nextStatus, args.cfRefundId, args.nowMs, row.id)
    .run();

  if (nextStatus === "PROCESSED") {
    const orderRow = await args.env.DB_CORE.prepare(
      "SELECT grand_total_paise, payment_status FROM orders WHERE id = ? LIMIT 1"
    )
      .bind(row.order_id)
      .first<{ grand_total_paise: number; payment_status: string }>();

    const sumRow = await args.env.DB_CORE.prepare(
      "SELECT COALESCE(SUM(amount_paise), 0) AS total_refunded FROM refunds WHERE order_id = ? AND status = 'PROCESSED'"
    )
      .bind(row.order_id)
      .first<{ total_refunded: number }>();

    if (orderRow && sumRow) {
      const fullyRefunded = sumRow.total_refunded >= orderRow.grand_total_paise;
      await args.env.DB_CORE.prepare(
        "UPDATE orders SET payment_status = ?, updated_at_ms = ? WHERE id = ?"
      )
        .bind(
          fullyRefunded ? "REFUNDED" : "PARTIALLY_REFUNDED",
          args.nowMs,
          row.order_id
        )
        .run();
    }
  }

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "SYSTEM",
    actorId: "cashfree_webhook",
    action: "refund.webhook_status",
    entityType: "refund",
    entityId: row.id,
    before: { status: row.status },
    after: {
      status: nextStatus,
      cfEventId: args.cfEventId,
      cfRefundId: args.cfRefundId
    },
    requestId: args.requestId,
    nowMs: args.nowMs
  });

  return row.order_id;
}
