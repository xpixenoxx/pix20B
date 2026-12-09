/**
 * Converts integer paise (`amountMinor`) into a fixed 2-decimal rupee string
 * (e.g. `124417 -> "1244.17"`) using pure `BigInt` integer math — zero IEEE-754 floats.
 */
export function formatPaiseToRupeesString(paise: number): string {
  if (!Number.isSafeInteger(paise) || paise < 0) {
    throw new RangeError("paise must be a non-negative safe integer");
  }
  const big = BigInt(paise);
  const rupees = big / 100n;
  const fraction = (big % 100n).toString().padStart(2, "0");
  return `${rupees.toString()}.${fraction}`;
}

/**
 * Parses a gateway rupee decimal/integer (`"1244.17"`, `"1244"`, `1244.17`) into exact
 * integer paise via string splitting — zero floating-point multiplication errors.
 */
export function parseRupeesToPaise(value: string | number): number {
  const raw = typeof value === "number" ? value.toFixed(2) : value.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
    throw new RangeError(`Invalid INR rupee amount: ${raw}`);
  }
  const [rupeePart, paisePart = ""] = raw.split(".");
  const normalizedPaise = paisePart.padEnd(2, "0");
  const total = Number(BigInt(rupeePart!) * 100n + BigInt(normalizedPaise));
  if (!Number.isSafeInteger(total)) {
    throw new RangeError("Rupee amount overflows safe integer paise");
  }
  return total;
}

export type CashfreeWebhookEventKind =
  | "PAYMENT_SUCCESS_WEBHOOK"
  | "PAYMENT_FAILED_WEBHOOK"
  | "PAYMENT_USER_DROPPED_WEBHOOK"
  | "REFUND_STATUS_WEBHOOK"
  | "UNKNOWN";

export interface CreateGatewayOrderInput {
  readonly cfOrderId: string;
  readonly amountPaise: number;
  readonly customerId: string;
  readonly customerPhone: string;
  readonly customerName: string;
  readonly customerEmail: string | null;
  readonly expiresAtMs: number;
  readonly returnUrl: string;
  readonly notifyUrl: string;
}

export interface CreateGatewayOrderResult {
  readonly cfOrderId: string;
  readonly paymentSessionId: string;
  readonly orderStatus: string;
}

export interface GatewayOrderStatusResult {
  readonly cfOrderId: string;
  readonly orderStatus: "ACTIVE" | "PAID" | "EXPIRED" | "TERMINATED";
  readonly cfPaymentId: string | null;
  readonly paidAmountPaise: number | null;
}

export interface CreateGatewayRefundInput {
  readonly cfOrderId: string;
  readonly refundId: string;
  readonly refundAmountPaise: number;
  readonly refundNote: string;
}

export interface CreateGatewayRefundResult {
  readonly cfRefundId: string;
  readonly refundId: string;
  readonly refundStatus: string;
}

export interface VerifyWebhookInput {
  readonly rawBody: string;
  readonly timestampHeader: string | undefined;
  readonly signatureHeader: string | undefined;
  readonly nowMs: number;
}

export interface VerifiedCashfreeWebhook {
  readonly cfEventId: string;
  readonly eventType: CashfreeWebhookEventKind;
  readonly cfOrderId: string;
  readonly cfPaymentId: string | null;
  readonly paymentAmountPaise: number | null;
  readonly refundId: string | null;
  readonly cfRefundId: string | null;
  readonly refundStatus: string | null;
}

export interface PaymentGatewayPort {
  createOrder(input: CreateGatewayOrderInput): Promise<CreateGatewayOrderResult>;
  getOrderStatus(cfOrderId: string): Promise<GatewayOrderStatusResult>;
  createRefund(
    input: CreateGatewayRefundInput
  ): Promise<CreateGatewayRefundResult>;
  verifyWebhook(input: VerifyWebhookInput): Promise<VerifiedCashfreeWebhook>;
}
