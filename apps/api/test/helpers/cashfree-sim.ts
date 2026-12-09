import type { PaymentFetchFn } from "../../src/integrations/payments/cashfree.adapter";

const encoder = new TextEncoder();

export interface SimOrderRecord {
  readonly orderId: string;
  readonly amountRupees: number;
  readonly expiryIso: string;
  readonly paymentSessionId: string;
  status: "ACTIVE" | "PAID" | "EXPIRED";
  cfPaymentId: string | null;
}

export interface SimRefundRecord {
  readonly cfOrderId: string;
  readonly refundId: string;
  readonly refundAmountRupees: number;
  readonly refundNote: string;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/**
 * Real-WebCrypto Cashfree PG v2025-01-01 in-memory simulator for `workerd` integration tests.
 * Exercises full HTTP requests, JSON serialization, rupee formatting, and HMAC-SHA256 webhook signing.
 */
export function createCashfreeSim(webhookSecret: string) {
  const orders = new Map<string, SimOrderRecord>();
  const refunds: SimRefundRecord[] = [];
  let seq = 1;

  const fetchHandler: PaymentFetchFn = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const pathname = new URL(url).pathname;

    // POST /pg/orders
    if (method === "POST" && pathname === "/pg/orders") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        order_id: string;
        order_amount: number;
        order_expiry_time: string;
      };
      const record: SimOrderRecord = {
        orderId: body.order_id,
        amountRupees: body.order_amount,
        expiryIso: body.order_expiry_time,
        paymentSessionId: `session_cf_${body.order_id}_${String(seq++)}`,
        status: "ACTIVE",
        cfPaymentId: null
      };
      orders.set(body.order_id, record);
      return Response.json(
        {
          cf_order_id: seq,
          order_id: record.orderId,
          payment_session_id: record.paymentSessionId,
          order_status: record.status
        },
        { status: 200 }
      );
    }

    // GET /pg/orders/:id/payments
    const paymentsMatch = /^\/pg\/orders\/([^/]+)\/payments$/.exec(pathname);
    if (method === "GET" && paymentsMatch?.[1]) {
      const orderId = decodeURIComponent(paymentsMatch[1]);
      const rec = orders.get(orderId);
      if (!rec) {
        return Response.json({ message: "Order not found" }, { status: 404 });
      }
      if (rec.status !== "PAID") {
        return Response.json([], { status: 200 });
      }
      return Response.json(
        [
          {
            cf_payment_id: rec.cfPaymentId ?? `cfpay_${orderId}`,
            payment_status: "SUCCESS",
            payment_amount: rec.amountRupees
          }
        ],
        { status: 200 }
      );
    }

    // POST /pg/orders/:id/refunds
    const refundMatch = /^\/pg\/orders\/([^/]+)\/refunds$/.exec(pathname);
    if (method === "POST" && refundMatch?.[1]) {
      const orderId = decodeURIComponent(refundMatch[1]);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        refund_id: string;
        refund_amount: number;
        refund_note: string;
      };
      const refundRec: SimRefundRecord = {
        cfOrderId: orderId,
        refundId: body.refund_id,
        refundAmountRupees: body.refund_amount,
        refundNote: body.refund_note
      };
      refunds.push(refundRec);
      return Response.json(
        {
          cf_refund_id: 9000 + refunds.length,
          refund_id: refundRec.refundId,
          refund_status: "PENDING"
        },
        { status: 200 }
      );
    }

    // GET /pg/orders/:id
    const orderMatch = /^\/pg\/orders\/([^/]+)$/.exec(pathname);
    if (method === "GET" && orderMatch?.[1]) {
      const orderId = decodeURIComponent(orderMatch[1]);
      const rec = orders.get(orderId);
      if (!rec) {
        return Response.json({ message: "Order not found" }, { status: 404 });
      }
      return Response.json(
        {
          order_id: rec.orderId,
          order_status: rec.status
        },
        { status: 200 }
      );
    }

    return Response.json({ message: "Not found" }, { status: 404 });
  };

  async function signWebhook(rawBody: string, timestampMs: number) {
    const timestampHeader = String(timestampMs);
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(webhookSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const sig = await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(`${timestampHeader}${rawBody}`)
    );
    return {
      timestampHeader,
      signatureHeader: uint8ToBase64(new Uint8Array(sig))
    };
  }

  function markPaid(cfOrderId: string, cfPaymentId = `cfpay_${cfOrderId}`): void {
    const rec = orders.get(cfOrderId);
    if (!rec) {
      throw new Error(`Sim order ${cfOrderId} not found`);
    }
    rec.status = "PAID";
    rec.cfPaymentId = cfPaymentId;
  }

  return {
    fetchHandler,
    orders,
    refunds,
    signWebhook,
    markPaid
  };
}
