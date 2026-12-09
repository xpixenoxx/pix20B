import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex
} from "drizzle-orm/sqlite-core";
import type { SilverPurity } from "@silver/domain";
import { metalRateSnapshots } from "./01-pricing-compliance";
import {
  posShifts,
  posTerminals,
  staffUsers,
  stores
} from "./02-stores-staff-pos";
import {
  pieces,
  productVariants,
  products
} from "./03-catalogue-inventory";

export type CartStatus = "ACTIVE" | "MERGED" | "CONVERTED";
export type DeliveryOptionKind =
  | "INSURED_STANDARD"
  | "INSURED_EXPRESS"
  | "INSURED_COD";
export type CheckoutSessionStatus =
  | "DRAFT"
  | "AWAITING_PAYMENT"
  | "PAID"
  | "EXPIRED"
  | "CANCELLED";
export type OrderChannel = "ONLINE" | "POS";
export type OrderPaymentStatus =
  | "PENDING"
  | "PAID"
  | "PARTIALLY_REFUNDED"
  | "REFUNDED"
  | "FAILED";
export type OrderFulfillmentStatus =
  | "CONFIRMED"
  | "PACKED"
  | "SHIPPED"
  | "DELIVERED"
  | "POS_HANDOVER"
  | "CANCELLED"
  | "RETURNED";
export type PaymentMethodKind =
  | "CASHFREE_ONLINE"
  | "POS_CASH"
  | "POS_UPI"
  | "POS_CARD";
export type PaymentTransactionStatus =
  | "INITIATED"
  | "CAPTURED"
  | "FAILED"
  | "LATE_CAPTURE_REFUND_QUEUED";
export type CarrierTierKind = "BVC_ESHIP" | "SEQUEL247" | "BLUEDART_DIRECT";
export type ShipmentStatus =
  | "PENDING_PACKING"
  | "READY_FOR_MANIFEST"
  | "MANIFESTED"
  | "IN_TRANSIT"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "RTO_IN_TRANSIT"
  | "RTO_DELIVERED";
export type ReturnChannelKind = "ONLINE_RVP" | "IN_STORE_DROP";
export type QuarantineStatus =
  | "REQUESTED"
  | "IN_TRANSIT"
  | "RETURNED_QUARANTINE"
  | "QC_APPROVED_RESTOCKED"
  | "QC_REJECTED";
export type RefundStatus = "PENDING" | "PROCESSED" | "FAILED";

export const customers = sqliteTable("customers", {
  id: text("id").primaryKey(),
  phoneHash: text("phone_hash").notNull().unique(),
  emailHash: text("email_hash").unique(),
  phoneEnc: text("phone_enc").notNull(),
  emailEnc: text("email_enc"),
  fullNameEnc: text("full_name_enc").notNull(),
  panEnc: text("pan_enc"),
  passwordHash: text("password_hash"),
  isActive: integer("is_active").notNull().default(1),
  createdAtMs: integer("created_at_ms").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull()
});

export const customerAddresses = sqliteTable(
  "customer_addresses",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    label: text("label").notNull(),
    pincode: text("pincode").notNull(),
    stateCode: text("state_code").notNull(),
    city: text("city").notNull(),
    addressPayloadEnc: text("address_payload_enc").notNull(),
    isDefault: integer("is_default").notNull().default(0),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [index("idx_customer_addresses_owner").on(t.customerId, t.id)]
);

export const wishlistItems = sqliteTable(
  "wishlist_items",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [
    uniqueIndex("idx_wishlist_customer_product").on(t.customerId, t.productId),
    index("idx_wishlist_customer_keyset").on(t.customerId, t.createdAtMs, t.id)
  ]
);

export const carts = sqliteTable("carts", {
  id: text("id").primaryKey(),
  customerId: text("customer_id")
    .unique()
    .references(() => customers.id),
  guestTokenHash: text("guest_token_hash").unique(),
  rateSnapshotId: text("rate_snapshot_id").references(
    () => metalRateSnapshots.id
  ),
  couponCode: text("coupon_code"),
  pincode: text("pincode"),
  status: text("status").$type<CartStatus>().notNull(),
  createdAtMs: integer("created_at_ms").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull()
});

export const cartItems = sqliteTable(
  "cart_items",
  {
    id: text("id").primaryKey(),
    cartId: text("cart_id")
      .notNull()
      .references(() => carts.id),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    variantId: text("variant_id")
      .notNull()
      .references(() => productVariants.id),
    pieceId: text("piece_id").references(() => pieces.id),
    quantity: integer("quantity").notNull(),
    engravingText: text("engraving_text"),
    giftWrap: integer("gift_wrap").notNull().default(0),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [index("idx_cart_items_cart").on(t.cartId, t.createdAtMs)]
);

export const checkoutSessions = sqliteTable(
  "checkout_sessions",
  {
    id: text("id").primaryKey(),
    cartId: text("cart_id")
      .notNull()
      .references(() => carts.id),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    rateSnapshotId: text("rate_snapshot_id")
      .notNull()
      .references(() => metalRateSnapshots.id),
    shippingAddressJsonEnc: text("shipping_address_json_enc"),
    shippingPincode: text("shipping_pincode"),
    shippingStateCode: text("shipping_state_code"),
    deliveryOption: text("delivery_option").$type<DeliveryOptionKind>(),
    couponCode: text("coupon_code"),
    giftNote: text("gift_note"),
    billingGstin: text("billing_gstin"),
    kycPanEnc: text("kyc_pan_enc"),
    reservationId: text("reservation_id"),
    reservationExpiresAtMs: integer("reservation_expires_at_ms"),
    cfOrderId: text("cf_order_id").unique(),
    cfPaymentSessionId: text("cf_payment_session_id"),
    paymentExpiresAtMs: integer("payment_expires_at_ms"),
    quotedGrandTotalPaise: integer("quoted_grand_total_paise").notNull(),
    breakdownJson: text("breakdown_json").notNull(),
    status: text("status").$type<CheckoutSessionStatus>().notNull(),
    confirmedOrderId: text("confirmed_order_id"),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [index("idx_checkout_sessions_customer").on(t.customerId, t.id)]
);

export const orders = sqliteTable(
  "orders",
  {
    id: text("id").primaryKey(),
    orderNumber: text("order_number").notNull().unique(),
    channel: text("channel").$type<OrderChannel>().notNull(),
    customerId: text("customer_id").references(() => customers.id),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id),
    posShiftId: text("pos_shift_id").references(() => posShifts.id),
    posTerminalId: text("pos_terminal_id").references(() => posTerminals.id),
    staffId: text("staff_id").references(() => staffUsers.id),
    rateSnapshotId: text("rate_snapshot_id")
      .notNull()
      .references(() => metalRateSnapshots.id),
    gstInvoiceNumber: text("gst_invoice_number").notNull().unique(),
    fiscalYear: text("fiscal_year").notNull(),
    sellerGstin: text("seller_gstin").notNull(),
    buyerGstin: text("buyer_gstin"),
    kycPanEnc: text("kyc_pan_enc"),
    placeOfSupplyStateCode: text("place_of_supply_state_code").notNull(),
    isInterState: integer("is_inter_state").notNull(),
    subtotalPaise: integer("subtotal_paise").notNull(),
    discountTotalPaise: integer("discount_total_paise").notNull().default(0),
    shippingFeePaise: integer("shipping_fee_paise").notNull().default(0),
    cgstTotalPaise: integer("cgst_total_paise").notNull().default(0),
    sgstTotalPaise: integer("sgst_total_paise").notNull().default(0),
    igstTotalPaise: integer("igst_total_paise").notNull().default(0),
    grandTotalPaise: integer("grand_total_paise").notNull(),
    paymentStatus: text("payment_status").$type<OrderPaymentStatus>().notNull(),
    fulfillmentStatus: text("fulfillment_status")
      .$type<OrderFulfillmentStatus>()
      .notNull(),
    archiveVaultR2Key: text("archive_vault_r2_key").notNull(),
    archiveSha256: text("archive_sha256").notNull(),
    adjustmentsJson: text("adjustments_json").notNull(),
    shippingAddressEnc: text("shipping_address_enc"),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [
    index("idx_orders_customer_keyset").on(t.customerId, t.createdAtMs, t.id),
    index("idx_orders_store_keyset").on(t.storeId, t.createdAtMs, t.id),
    index("idx_orders_created_keyset").on(t.createdAtMs, t.id)
  ]
);

export const orderLines = sqliteTable(
  "order_lines",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    variantId: text("variant_id")
      .notNull()
      .references(() => productVariants.id),
    pieceId: text("piece_id").references(() => pieces.id),
    barcodeTag: text("barcode_tag"),
    huidCode: text("huid_code"),
    titleSnapshot: text("title_snapshot").notNull(),
    hsnCode: text("hsn_code").notNull(),
    purity: text("purity").$type<SilverPurity>().notNull(),
    quantity: integer("quantity").notNull(),
    unitGrossWeightMg: integer("unit_gross_weight_mg").notNull(),
    unitLessWeightMg: integer("unit_less_weight_mg").notNull().default(0),
    unitNetWeightMg: integer("unit_net_weight_mg").notNull(),
    appliedRatePerGramPaise: integer("applied_rate_per_gram_paise").notNull(),
    metalBasePaise: integer("metal_base_paise").notNull(),
    makingChargePaise: integer("making_charge_paise").notNull(),
    stoneChargePaise: integer("stone_charge_paise").notNull().default(0),
    allocatedDiscountPaise: integer("allocated_discount_paise")
      .notNull()
      .default(0),
    taxableAmountPaise: integer("taxable_amount_paise").notNull(),
    appliedCgstBps: integer("applied_cgst_bps").notNull(),
    appliedSgstBps: integer("applied_sgst_bps").notNull(),
    appliedIgstBps: integer("applied_igst_bps").notNull(),
    taxAmountPaise: integer("tax_amount_paise").notNull(),
    lineTotalPaise: integer("line_total_paise").notNull(),
    refundedQty: integer("refunded_qty").notNull().default(0),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [index("idx_order_lines_order").on(t.orderId)]
);

export const paymentTransactions = sqliteTable(
  "payment_transactions",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    method: text("method").$type<PaymentMethodKind>().notNull(),
    amountPaise: integer("amount_paise").notNull(),
    gatewayOrderId: text("gateway_order_id"),
    gatewayPaymentId: text("gateway_payment_id"),
    status: text("status").$type<PaymentTransactionStatus>().notNull(),
    capturedAtMs: integer("captured_at_ms"),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [index("idx_payments_order").on(t.orderId)]
);

export const shipments = sqliteTable(
  "shipments",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    carrierTier: text("carrier_tier").$type<CarrierTierKind>().notNull(),
    awbNumber: text("awb_number").unique(),
    insuredValuePaise: integer("insured_value_paise").notNull(),
    tamperSealSerial: text("tamper_seal_serial"),
    weighedPackageGrams: integer("weighed_package_grams"),
    packingMediaR2Key: text("packing_media_r2_key"),
    stealthLabelVerified: integer("stealth_label_verified")
      .notNull()
      .default(0),
    otpDeliveryRequired: integer("otp_delivery_required").notNull().default(1),
    status: text("status").$type<ShipmentStatus>().notNull(),
    manifestedAtMs: integer("manifested_at_ms"),
    deliveredAtMs: integer("delivered_at_ms"),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [index("idx_shipments_order").on(t.orderId)]
);

export const returns = sqliteTable(
  "returns",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    orderLineId: text("order_line_id")
      .notNull()
      .references(() => orderLines.id),
    customerId: text("customer_id").references(() => customers.id),
    returnChannel: text("return_channel").$type<ReturnChannelKind>().notNull(),
    receivingStoreId: text("receiving_store_id")
      .notNull()
      .references(() => stores.id),
    quantity: integer("quantity").notNull(),
    reasonCode: text("reason_code").notNull(),
    unboxingMediaR2Key: text("unboxing_media_r2_key"),
    inspectedGrossWeightMg: integer("inspected_gross_weight_mg"),
    quarantineStatus: text("quarantine_status")
      .$type<QuarantineStatus>()
      .notNull(),
    inspectedByStaffId: text("inspected_by_staff_id").references(
      () => staffUsers.id
    ),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [index("idx_returns_customer").on(t.customerId, t.id)]
);

export const refunds = sqliteTable(
  "refunds",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    returnId: text("return_id").references(() => returns.id),
    creditNoteNumber: text("credit_note_number").notNull().unique(),
    amountPaise: integer("amount_paise").notNull(),
    refundedTaxPaise: integer("refunded_tax_paise").notNull(),
    gatewayRefundId: text("gateway_refund_id").unique(),
    status: text("status").$type<RefundStatus>().notNull(),
    archiveVaultR2Key: text("archive_vault_r2_key").notNull(),
    approvedByStaffId: text("approved_by_staff_id").references(
      () => staffUsers.id
    ),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [index("idx_refunds_order").on(t.orderId)]
);
