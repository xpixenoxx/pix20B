import type { WorkerBindings } from "../../bindings";
import { AppError } from "../../lib/errors";
import {
  formatPaiseToRupeesString,
  parseRupeesToPaise,
  type CashfreeWebhookEventKind,
  type CreateGatewayOrderInput,
  type CreateGatewayOrderResult,
  type CreateGatewayRefundInput,
  type CreateGatewayRefundResult,
  type GatewayOrderStatusResult,
  type PaymentGatewayPort,
  type VerifiedCashfreeWebhook,
  type VerifyWebhookInput
} from "./port";

const CASHFREE_API_VERSION = "2025-01-01";
const MAX_WEBHOOK_AGE_MS = 5 * 60 * 1000;
const GATEWAY_TIMEOUT_MS = 6000;
const encoder = new TextEncoder();

export type PaymentFetchFn = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

let fetchOverride: PaymentFetchFn | null = null;

/** Test-only hook for routing Cashfree HTTP calls to an in-memory simulator inside workerd. */
export function setCashfreeFetchOverride(fn: PaymentFetchFn | null): void {
  fetchOverride = fn;
}

export class WebhookVerificationError extends Error {
  public readonly reason: "REPLAY_REJECTED" | "INVALID_SIGNATURE" | "MALFORMED";
  public readonly statusCode: 400 | 401;

  constructor(
    reason: "REPLAY_REJECTED" | "INVALID_SIGNATURE" | "MALFORMED",
    statusCode: 400 | 401,
    message: string
  ) {
    super(message);
    this.name = "WebhookVerificationError";
    this.reason = reason;
    this.statusCode = statusCode;
  }
}

function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const normalized = b64.trim();
  const binary = atob(normalized);
  const buf = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBufferUint8(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(bytes.byteLength);
  const out = new Uint8Array(buf);
  out.set(bytes);
  return out;
}

function parseWebhookTimestampMs(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw.trim())) {
    return null;
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n <= 0) {
    return null;
  }
  // Support 10-digit seconds or 13-digit milliseconds
  return n < 10_000_000_000 ? n * 1000 : n;
}

function normalizeEventType(raw: string | undefined): CashfreeWebhookEventKind {
  if (raw === "PAYMENT_SUCCESS_WEBHOOK") return "PAYMENT_SUCCESS_WEBHOOK";
  if (raw === "PAYMENT_FAILED_WEBHOOK") return "PAYMENT_FAILED_WEBHOOK";
  if (raw === "PAYMENT_USER_DROPPED_WEBHOOK") {
    return "PAYMENT_USER_DROPPED_WEBHOOK";
  }
  if (raw === "REFUND_STATUS_WEBHOOK") return "REFUND_STATUS_WEBHOOK";
  return "UNKNOWN";
}

interface CashfreeOrderApiResp {
  readonly cf_order_id?: string | number;
  readonly order_id?: string;
  readonly payment_session_id?: string;
  readonly order_status?: string;
}

interface CashfreePaymentListItem {
  readonly cf_payment_id?: string | number;
  readonly payment_status?: string;
  readonly payment_amount?: number | string;
}

interface CashfreeRefundApiResp {
  readonly cf_refund_id?: string | number;
  readonly refund_id?: string;
  readonly refund_status?: string;
}

export class CashfreeAdapter implements PaymentGatewayPort {
  private readonly baseUrl: string;
  private readonly appId: string;
  private readonly secretKey: string;
  private readonly webhookSecret: string;
  private readonly httpFetch: PaymentFetchFn;

  constructor(
    env: Pick<
      WorkerBindings,
      | "CASHFREE_APP_ID"
      | "CASHFREE_SECRET_KEY"
      | "CASHFREE_WEBHOOK_SECRET"
      | "CASHFREE_ENV"
    >
  ) {
    this.baseUrl =
      env.CASHFREE_ENV === "production"
        ? "https://api.cashfree.com/pg"
        : "https://sandbox.cashfree.com/pg";
    this.appId = env.CASHFREE_APP_ID ?? "";
    this.secretKey = env.CASHFREE_SECRET_KEY ?? "";
    this.webhookSecret = env.CASHFREE_WEBHOOK_SECRET || this.secretKey;
    this.httpFetch =
      fetchOverride ??
      ((url, init) => fetch(url, init));
  }

  private authHeaders(): Record<string, string> {
    if (!this.appId || !this.secretKey) {
      throw new Error("Cashfree API credentials are not configured");
    }
    return {
      "content-type": "application/json",
      "x-api-version": CASHFREE_API_VERSION,
      "x-client-id": this.appId,
      "x-client-secret": this.secretKey
    };
  }

  public async createOrder(
    input: CreateGatewayOrderInput
  ): Promise<CreateGatewayOrderResult> {
    const payload = {
      order_id: input.cfOrderId,
      order_amount: Number(formatPaiseToRupeesString(input.amountPaise)),
      order_currency: "INR",
      order_expiry_time: new Date(input.expiresAtMs).toISOString(),
      customer_details: {
        customer_id: input.customerId,
        customer_name: input.customerName,
        customer_phone: input.customerPhone,
        ...(input.customerEmail ? { customer_email: input.customerEmail } : {})
      },
      order_meta: {
        return_url: input.returnUrl,
        notify_url: input.notifyUrl
      }
    };

    const res = await this.httpFetch(`${this.baseUrl}/orders`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS)
    });

    if (!res.ok) {
      throw new Error(`Cashfree createOrder failed with HTTP ${String(res.status)}`);
    }

    const data = (await res.json()) as CashfreeOrderApiResp;
    if (!data.payment_session_id) {
      throw new Error("Cashfree createOrder missing payment_session_id");
    }

    return {
      cfOrderId: data.order_id ?? input.cfOrderId,
      paymentSessionId: data.payment_session_id,
      orderStatus: data.order_status ?? "ACTIVE"
    };
  }

  public async getOrderStatus(
    cfOrderId: string
  ): Promise<GatewayOrderStatusResult> {
    const res = await this.httpFetch(
      `${this.baseUrl}/orders/${encodeURIComponent(cfOrderId)}`,
      {
        method: "GET",
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS)
      }
    );

    if (!res.ok) {
      throw new Error(`Cashfree getOrderStatus failed with HTTP ${String(res.status)}`);
    }

    const order = (await res.json()) as CashfreeOrderApiResp;
    const rawStatus = order.order_status ?? "ACTIVE";
    const orderStatus =
      rawStatus === "PAID" ||
      rawStatus === "EXPIRED" ||
      rawStatus === "TERMINATED"
        ? rawStatus
        : "ACTIVE";

    if (orderStatus !== "PAID") {
      return {
        cfOrderId,
        orderStatus,
        cfPaymentId: null,
        paidAmountPaise: null
      };
    }

    const paymentsRes = await this.httpFetch(
      `${this.baseUrl}/orders/${encodeURIComponent(cfOrderId)}/payments`,
      {
        method: "GET",
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS)
      }
    );
    if (!paymentsRes.ok) {
      throw new Error(
        `Cashfree getOrderPayments failed with HTTP ${String(paymentsRes.status)}`
      );
    }

    const payments = (await paymentsRes.json()) as CashfreePaymentListItem[];
    const captured = payments.find((p) => p.payment_status === "SUCCESS") ?? payments[0];

    return {
      cfOrderId,
      orderStatus: "PAID",
      cfPaymentId:
        captured?.cf_payment_id !== undefined
          ? String(captured.cf_payment_id)
          : null,
      paidAmountPaise:
        captured?.payment_amount !== undefined
          ? parseRupeesToPaise(captured.payment_amount)
          : null
    };
  }

  public async createRefund(
    input: CreateGatewayRefundInput
  ): Promise<CreateGatewayRefundResult> {
    const payload = {
      refund_amount: Number(formatPaiseToRupeesString(input.refundAmountPaise)),
      refund_id: input.refundId,
      refund_note: input.refundNote
    };

    const res = await this.httpFetch(
      `${this.baseUrl}/orders/${encodeURIComponent(input.cfOrderId)}/refunds`,
      {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS)
      }
    );

    if (!res.ok) {
      throw new Error(`Cashfree createRefund failed with HTTP ${String(res.status)}`);
    }

    const data = (await res.json()) as CashfreeRefundApiResp;
    return {
      cfRefundId:
        data.cf_refund_id !== undefined
          ? String(data.cf_refund_id)
          : input.refundId,
      refundId: data.refund_id ?? input.refundId,
      refundStatus: data.refund_status ?? "PENDING"
    };
  }

  public async verifyWebhook(
    input: VerifyWebhookInput
  ): Promise<VerifiedCashfreeWebhook> {
    if (!this.webhookSecret) {
      throw new AppError(
        503,
        "SERVICE_UNAVAILABLE",
        "Cashfree webhook secret is not configured"
      );
    }

    const timestampMs = parseWebhookTimestampMs(input.timestampHeader);
    if (timestampMs === null) {
      throw new WebhookVerificationError(
        "REPLAY_REJECTED",
        400,
        "Missing or invalid webhook timestamp"
      );
    }
    if (Math.abs(input.nowMs - timestampMs) > MAX_WEBHOOK_AGE_MS) {
      throw new WebhookVerificationError(
        "REPLAY_REJECTED",
        400,
        "Webhook timestamp is outside the 5-minute replay tolerance window"
      );
    }

    if (!input.signatureHeader) {
      throw new WebhookVerificationError(
        "INVALID_SIGNATURE",
        401,
        "Missing webhook HMAC signature"
      );
    }

    let sigBytes: Uint8Array<ArrayBuffer>;
    try {
      sigBytes = base64ToUint8Array(input.signatureHeader);
    } catch {
      throw new WebhookVerificationError(
        "INVALID_SIGNATURE",
        401,
        "Malformed webhook signature encoding"
      );
    }

    const key = await crypto.subtle.importKey(
      "raw",
      toArrayBufferUint8(encoder.encode(this.webhookSecret)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const signedPayload = `${input.timestampHeader!.trim()}${input.rawBody}`;
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      toArrayBufferUint8(encoder.encode(signedPayload))
    );

    if (!valid) {
      throw new WebhookVerificationError(
        "INVALID_SIGNATURE",
        401,
        "Invalid Cashfree webhook signature"
      );
    }

    let parsed: {
      event_id?: string;
      event_time?: string;
      type?: string;
      data?: {
        order?: { order_id?: string; order_amount?: number | string };
        payment?: {
          cf_payment_id?: string | number;
          payment_amount?: number | string;
        };
        refund?: {
          cf_refund_id?: string | number;
          refund_id?: string;
          order_id?: string;
          refund_amount?: number | string;
          refund_status?: string;
        };
      };
    };
    try {
      parsed = JSON.parse(input.rawBody) as typeof parsed;
    } catch {
      throw new WebhookVerificationError(
        "MALFORMED",
        400,
        "Webhook body is not valid JSON"
      );
    }

    const cfOrderId =
      parsed.data?.order?.order_id ?? parsed.data?.refund?.order_id;
    const refundId = parsed.data?.refund?.refund_id ?? null;
    if (!cfOrderId && !refundId) {
      throw new WebhookVerificationError(
        "MALFORMED",
        400,
        "Webhook missing order_id or refund_id"
      );
    }

    const eventType = normalizeEventType(parsed.type);
    const entityKey = cfOrderId ?? refundId ?? "unknown";
    const cfEventId =
      parsed.event_id ??
      `${entityKey}:${parsed.event_time ?? input.timestampHeader!.trim()}:${parsed.type ?? "UNKNOWN"}`;

    const rawAmount =
      parsed.data?.refund?.refund_amount ??
      parsed.data?.payment?.payment_amount ??
      parsed.data?.order?.order_amount;
    const paymentAmountPaise =
      rawAmount !== undefined ? parseRupeesToPaise(rawAmount) : null;

    return {
      cfEventId,
      eventType,
      cfOrderId: cfOrderId ?? "",
      cfPaymentId:
        parsed.data?.payment?.cf_payment_id !== undefined
          ? String(parsed.data.payment.cf_payment_id)
          : null,
      paymentAmountPaise,
      refundId,
      cfRefundId:
        parsed.data?.refund?.cf_refund_id !== undefined
          ? String(parsed.data.refund.cf_refund_id)
          : null,
      refundStatus: parsed.data?.refund?.refund_status ?? null
    };
  }
}
