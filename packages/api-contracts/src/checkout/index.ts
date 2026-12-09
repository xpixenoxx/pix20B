import { z } from "zod";
import { WireMoneySchema } from "../common/money-weight";
import { IndianMobilePhoneSchema } from "../customers";
import { PricingQuoteResponseSchema } from "../pricing/quote";
import { CodBlockedReasonSchema } from "../shipping/serviceability";

export const DeliveryOptionSchema = z.enum([
  "INSURED_STANDARD",
  "INSURED_EXPRESS",
  "INSURED_COD"
]);

export type DeliveryOptionDto = z.infer<typeof DeliveryOptionSchema>;

export const CheckoutSessionStatusSchema = z.enum([
  "DRAFT",
  "AWAITING_PAYMENT",
  "PAID",
  "EXPIRED",
  "CANCELLED"
]);

export type CheckoutSessionStatusDto = z.infer<
  typeof CheckoutSessionStatusSchema
>;

export const CheckoutRequirementSchema = z.enum([
  "SHIPPING_ADDRESS",
  "DELIVERY_OPTION",
  "KYC_PAN",
  "COD_NOT_AVAILABLE",
  "UNSERVICEABLE_PINCODE"
]);

export type CheckoutRequirementDto = z.infer<typeof CheckoutRequirementSchema>;

export const CheckoutShippingAddressInputSchema = z.strictObject({
  label: z.string().trim().min(1).max(40),
  recipientName: z.string().trim().min(2).max(120),
  recipientPhone: IndianMobilePhoneSchema,
  line1: z.string().trim().min(3).max(200),
  line2: z.string().trim().max(200).optional(),
  landmark: z.string().trim().max(120).optional(),
  pincode: z.string().regex(/^[1-9][0-9]{5}$/, "Invalid 6-digit Indian PIN code"),
  city: z.string().trim().min(1).max(80).optional(),
  stateCode: z.string().regex(/^[0-9]{2}$/).optional()
});

export type CheckoutShippingAddressInput = z.infer<
  typeof CheckoutShippingAddressInputSchema
>;

export const CheckoutShippingAddressViewSchema = z.strictObject({
  label: z.string(),
  recipientName: z.string(),
  recipientPhone: z.string(),
  line1: z.string(),
  line2: z.string().nullable(),
  landmark: z.string().nullable(),
  pincode: z.string(),
  city: z.string(),
  stateCode: z.string()
});

export type CheckoutShippingAddressView = z.infer<
  typeof CheckoutShippingAddressViewSchema
>;

export const CreateCheckoutSessionRequestSchema = z.strictObject({
  addressId: z.string().min(1).max(96).optional(),
  rateSnapshotId: z.string().min(1).max(96).optional()
});

export type CreateCheckoutSessionRequest = z.infer<
  typeof CreateCheckoutSessionRequestSchema
>;

export const UpdateCheckoutSessionRequestSchema = z.strictObject({
  addressId: z.string().min(1).max(96).optional(),
  shippingAddress: CheckoutShippingAddressInputSchema.optional(),
  deliveryOption: DeliveryOptionSchema.optional(),
  couponCode: z.string().trim().min(2).max(40).nullable().optional(),
  giftNote: z.string().trim().max(200).nullable().optional(),
  billingGstin: z
    .string()
    .trim()
    .toUpperCase()
    .regex(
      /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/,
      "Invalid Indian GSTIN format"
    )
    .nullable()
    .optional(),
  kycPan: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, "Invalid Indian PAN format")
    .nullable()
    .optional(),
  rateSnapshotId: z.string().min(1).max(96).optional(),
  refreshRateSnapshot: z.boolean().optional()
});

export type UpdateCheckoutSessionRequest = z.infer<
  typeof UpdateCheckoutSessionRequestSchema
>;

export const CheckoutReadinessSchema = z.strictObject({
  canInitiatePayment: z.boolean(),
  kycPanRequired: z.boolean(),
  hasKycPan: z.boolean(),
  maskedPan: z.string().nullable(),
  codAvailable: z.boolean(),
  codBlockedReason: CodBlockedReasonSchema.nullable(),
  missingRequirements: z.array(CheckoutRequirementSchema)
});

export type CheckoutReadinessDto = z.infer<typeof CheckoutReadinessSchema>;

export const CheckoutSessionResponseSchema = z.strictObject({
  id: z.string(),
  cartId: z.string(),
  status: CheckoutSessionStatusSchema,
  rateSnapshotId: z.string(),
  shippingAddress: CheckoutShippingAddressViewSchema.nullable(),
  deliveryOption: DeliveryOptionSchema.nullable(),
  couponCode: z.string().nullable(),
  giftNote: z.string().nullable(),
  billingGstin: z.string().nullable(),
  reservationExpiresAt: z.string().datetime().nullable(),
  paymentExpiresAt: z.string().datetime().nullable(),
  cfOrderId: z.string().nullable(),
  confirmedOrderId: z.string().nullable(),
  readiness: CheckoutReadinessSchema,
  breakdown: PricingQuoteResponseSchema,
  updatedAt: z.string().datetime()
});

export type CheckoutSessionResponse = z.infer<
  typeof CheckoutSessionResponseSchema
>;

export const InitiateCheckoutPaymentResponseSchema = z.strictObject({
  sessionId: z.string(),
  status: z.enum(["AWAITING_PAYMENT", "PAID"]),
  cfOrderId: z.string().nullable(),
  paymentSessionId: z.string().nullable(),
  orderId: z.string().nullable(),
  orderNumber: z.string().nullable(),
  gstInvoiceNumber: z.string().nullable(),
  amount: WireMoneySchema,
  reservationExpiresAt: z.string().datetime().nullable(),
  paymentExpiresAt: z.string().datetime().nullable()
});

export type InitiateCheckoutPaymentResponse = z.infer<
  typeof InitiateCheckoutPaymentResponseSchema
>;

export const CheckoutSessionStatusResponseSchema = z.strictObject({
  sessionId: z.string(),
  status: CheckoutSessionStatusSchema,
  paymentStatus: z.enum([
    "PENDING",
    "PAID",
    "FAILED",
    "LATE_CAPTURE_REFUND_QUEUED"
  ]),
  orderId: z.string().nullable(),
  orderNumber: z.string().nullable(),
  gstInvoiceNumber: z.string().nullable(),
  archiveVaultR2Key: z.string().nullable(),
  lateCaptureRefundQueued: z.boolean(),
  refundId: z.string().nullable(),
  reservationExpiresAt: z.string().datetime().nullable(),
  paymentExpiresAt: z.string().datetime().nullable()
});

export type CheckoutSessionStatusResponse = z.infer<
  typeof CheckoutSessionStatusResponseSchema
>;

export const CashfreeWebhookAckResponseSchema = z.strictObject({
  received: z.literal(true),
  duplicate: z.boolean(),
  orderId: z.string().nullable(),
  lateCaptureRefundQueued: z.boolean(),
  refundId: z.string().nullable()
});

export type CashfreeWebhookAckResponse = z.infer<
  typeof CashfreeWebhookAckResponseSchema
>;
