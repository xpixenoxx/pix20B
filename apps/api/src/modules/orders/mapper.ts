import {
  CheckoutShippingAddressViewSchema,
  PriceAdjustmentSchema,
  type CheckoutShippingAddressView,
  type OrderDetailResponse,
  type OrderLineDto,
  type OrderPaymentDto,
  type OrderSummaryDto,
  type PriceAdjustment
} from "@silver/api-contracts";
import { z } from "zod";
import { decryptPii, maskPan, type ParsedKeyring } from "../../lib/crypto-keyring";
import { purityCertificateKey } from "../invoicing/archive";
import { toArchiveSafeName } from "../invoicing/numbering";
import type {
  OrderLineRow,
  OrderRow,
  PaymentTransactionRow
} from "./repository";

const AdjustmentsArraySchema = z.array(PriceAdjustmentSchema);

export function buildPurityCertificateNumber(
  gstInvoiceNumber: string,
  barcodeTag: string
): string {
  return `CERT-${toArchiveSafeName(gstInvoiceNumber)}-${toArchiveSafeName(barcodeTag)}`;
}

export function mapOrderSummary(
  row: OrderRow,
  itemCount: number
): OrderSummaryDto {
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    channel: row.channel,
    gstInvoiceNumber: row.gstInvoiceNumber,
    fiscalYear: row.fiscalYear,
    paymentStatus: row.paymentStatus,
    fulfillmentStatus: row.fulfillmentStatus,
    grandTotal: { amountMinor: row.grandTotalPaise, currency: "INR" },
    itemCount,
    createdAt: new Date(row.createdAtMs).toISOString()
  };
}

export function mapOrderLine(row: OrderLineRow): OrderLineDto {
  return {
    id: row.id,
    productId: row.productId,
    variantId: row.variantId,
    pieceId: row.pieceId,
    barcodeTag: row.barcodeTag,
    huidCode: row.huidCode,
    titleSnapshot: row.titleSnapshot,
    hsnCode: row.hsnCode,
    purity: row.purity,
    quantity: row.quantity,
    unitWeight: {
      grossMg: row.unitGrossWeightMg,
      lessMg: row.unitLessWeightMg,
      netMg: row.unitNetWeightMg
    },
    appliedRatePerGram: {
      amountMinor: row.appliedRatePerGramPaise,
      currency: "INR"
    },
    metalBase: { amountMinor: row.metalBasePaise, currency: "INR" },
    makingCharge: { amountMinor: row.makingChargePaise, currency: "INR" },
    stoneCharge: { amountMinor: row.stoneChargePaise, currency: "INR" },
    allocatedDiscount: {
      amountMinor: row.allocatedDiscountPaise,
      currency: "INR"
    },
    taxable: { amountMinor: row.taxableAmountPaise, currency: "INR" },
    appliedCgstBps: row.appliedCgstBps,
    appliedSgstBps: row.appliedSgstBps,
    appliedIgstBps: row.appliedIgstBps,
    tax: { amountMinor: row.taxAmountPaise, currency: "INR" },
    lineTotal: { amountMinor: row.lineTotalPaise, currency: "INR" },
    refundedQty: row.refundedQty
  };
}

export function mapOrderPayment(row: PaymentTransactionRow): OrderPaymentDto {
  return {
    id: row.id,
    method: row.method,
    amount: { amountMinor: row.amountPaise, currency: "INR" },
    gatewayOrderId: row.gatewayOrderId,
    gatewayPaymentId: row.gatewayPaymentId,
    status: row.status,
    capturedAt:
      row.capturedAtMs !== null
        ? new Date(row.capturedAtMs).toISOString()
        : null
  };
}

export async function mapOrderDetail(args: {
  readonly keyring: ParsedKeyring;
  readonly order: OrderRow;
  readonly lines: readonly OrderLineRow[];
  readonly payments: readonly PaymentTransactionRow[];
}): Promise<OrderDetailResponse> {
  const { keyring, order, lines, payments } = args;

  let maskedKycPan: string | null = null;
  if (order.kycPanEnc) {
    const plainPan = await decryptPii(
      keyring,
      order.kycPanEnc,
      `order:${order.id}:pan`
    );
    maskedKycPan = maskPan(plainPan);
  }

  let shippingAddress: CheckoutShippingAddressView | null = null;
  if (order.shippingAddressEnc) {
    const rawAddr = await decryptPii(
      keyring,
      order.shippingAddressEnc,
      `order:${order.id}:shipping_address`
    );
    shippingAddress = CheckoutShippingAddressViewSchema.parse(
      JSON.parse(rawAddr)
    );
  }

  const adjustments: PriceAdjustment[] = AdjustmentsArraySchema.parse(
    JSON.parse(order.adjustmentsJson)
  );

  const purityCertificateKeys = lines
    .filter((l) => l.barcodeTag !== null)
    .map((l) =>
      purityCertificateKey(
        order.fiscalYear,
        buildPurityCertificateNumber(order.gstInvoiceNumber, l.barcodeTag!)
      )
    );

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    channel: order.channel,
    gstInvoiceNumber: order.gstInvoiceNumber,
    fiscalYear: order.fiscalYear,
    sellerGstin: order.sellerGstin,
    buyerGstin: order.buyerGstin,
    maskedKycPan,
    placeOfSupplyStateCode: order.placeOfSupplyStateCode,
    isInterState: order.isInterState === 1,
    subtotal: { amountMinor: order.subtotalPaise, currency: "INR" },
    discountTotal: { amountMinor: order.discountTotalPaise, currency: "INR" },
    shippingFee: { amountMinor: order.shippingFeePaise, currency: "INR" },
    cgstTotal: { amountMinor: order.cgstTotalPaise, currency: "INR" },
    sgstTotal: { amountMinor: order.sgstTotalPaise, currency: "INR" },
    igstTotal: { amountMinor: order.igstTotalPaise, currency: "INR" },
    grandTotal: { amountMinor: order.grandTotalPaise, currency: "INR" },
    paymentStatus: order.paymentStatus,
    fulfillmentStatus: order.fulfillmentStatus,
    archiveVaultR2Key: order.archiveVaultR2Key,
    archiveSha256: order.archiveSha256,
    adjustments,
    shippingAddress,
    lines: lines.map(mapOrderLine),
    payments: payments.map(mapOrderPayment),
    purityCertificateKeys,
    createdAt: new Date(order.createdAtMs).toISOString()
  };
}
