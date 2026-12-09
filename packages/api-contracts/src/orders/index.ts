import { z } from "zod";
import { CheckoutShippingAddressViewSchema } from "../checkout";
import {
  SilverPuritySchema,
  WireMoneySchema,
  WireWeightBreakdownSchema
} from "../common/money-weight";
import { createCursorPageResponseSchema } from "../common/pagination";
import { PriceAdjustmentSchema } from "../pricing/quote";

export const OrderListQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(24),
  cursor: z.string().min(1).max(512).optional()
});

export type OrderListQuery = z.infer<typeof OrderListQuerySchema>;

export const OrderChannelSchema = z.enum(["ONLINE", "POS"]);
export const OrderPaymentStatusSchema = z.enum([
  "PENDING",
  "PAID",
  "PARTIALLY_REFUNDED",
  "REFUNDED",
  "FAILED"
]);
export const OrderFulfillmentStatusSchema = z.enum([
  "CONFIRMED",
  "PACKED",
  "SHIPPED",
  "DELIVERED",
  "POS_HANDOVER",
  "CANCELLED",
  "RETURNED"
]);

export const OrderSummarySchema = z.strictObject({
  id: z.string(),
  orderNumber: z.string(),
  channel: OrderChannelSchema,
  gstInvoiceNumber: z.string(),
  fiscalYear: z.string(),
  paymentStatus: OrderPaymentStatusSchema,
  fulfillmentStatus: OrderFulfillmentStatusSchema,
  grandTotal: WireMoneySchema,
  itemCount: z.number().int().nonnegative(),
  createdAt: z.string().datetime()
});

export type OrderSummaryDto = z.infer<typeof OrderSummarySchema>;

export const OrderPageResponseSchema =
  createCursorPageResponseSchema(OrderSummarySchema);

export type OrderPageResponse = z.infer<typeof OrderPageResponseSchema>;

export const OrderLineDtoSchema = z.strictObject({
  id: z.string(),
  productId: z.string(),
  variantId: z.string(),
  pieceId: z.string().nullable(),
  barcodeTag: z.string().nullable(),
  huidCode: z.string().nullable(),
  titleSnapshot: z.string(),
  hsnCode: z.string(),
  purity: SilverPuritySchema,
  quantity: z.number().int().min(1),
  unitWeight: WireWeightBreakdownSchema,
  appliedRatePerGram: WireMoneySchema,
  metalBase: WireMoneySchema,
  makingCharge: WireMoneySchema,
  stoneCharge: WireMoneySchema,
  allocatedDiscount: WireMoneySchema,
  taxable: WireMoneySchema,
  appliedCgstBps: z.number().int().nonnegative(),
  appliedSgstBps: z.number().int().nonnegative(),
  appliedIgstBps: z.number().int().nonnegative(),
  tax: WireMoneySchema,
  lineTotal: WireMoneySchema,
  refundedQty: z.number().int().nonnegative()
});

export type OrderLineDto = z.infer<typeof OrderLineDtoSchema>;

export const OrderPaymentDtoSchema = z.strictObject({
  id: z.string(),
  method: z.enum(["CASHFREE_ONLINE", "POS_CASH", "POS_UPI", "POS_CARD"]),
  amount: WireMoneySchema,
  gatewayOrderId: z.string().nullable(),
  gatewayPaymentId: z.string().nullable(),
  status: z.enum([
    "INITIATED",
    "CAPTURED",
    "FAILED",
    "LATE_CAPTURE_REFUND_QUEUED"
  ]),
  capturedAt: z.string().datetime().nullable()
});

export type OrderPaymentDto = z.infer<typeof OrderPaymentDtoSchema>;

export const OrderDetailResponseSchema = z.strictObject({
  id: z.string(),
  orderNumber: z.string(),
  channel: OrderChannelSchema,
  gstInvoiceNumber: z.string(),
  fiscalYear: z.string(),
  sellerGstin: z.string(),
  buyerGstin: z.string().nullable(),
  maskedKycPan: z.string().nullable(),
  placeOfSupplyStateCode: z.string(),
  isInterState: z.boolean(),
  subtotal: WireMoneySchema,
  discountTotal: WireMoneySchema,
  shippingFee: WireMoneySchema,
  cgstTotal: WireMoneySchema,
  sgstTotal: WireMoneySchema,
  igstTotal: WireMoneySchema,
  grandTotal: WireMoneySchema,
  paymentStatus: OrderPaymentStatusSchema,
  fulfillmentStatus: OrderFulfillmentStatusSchema,
  archiveVaultR2Key: z.string(),
  archiveSha256: z.string(),
  adjustments: z.array(PriceAdjustmentSchema),
  shippingAddress: CheckoutShippingAddressViewSchema.nullable(),
  lines: z.array(OrderLineDtoSchema),
  payments: z.array(OrderPaymentDtoSchema),
  purityCertificateKeys: z.array(z.string()),
  createdAt: z.string().datetime()
});

export type OrderDetailResponse = z.infer<typeof OrderDetailResponseSchema>;
