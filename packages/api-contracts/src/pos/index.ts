import { z } from "zod";
import {
  SilverPuritySchema,
  WireMoneySchema,
  WireWeightBreakdownSchema
} from "../common/money-weight";
import { PriceAdjustmentSchema } from "../pricing/quote";

export const PosShiftStatusSchema = z.enum(["OPEN", "CLOSED"]);
export type PosShiftStatusDto = z.infer<typeof PosShiftStatusSchema>;

export const PosCashMovementKindSchema = z.enum([
  "OPENING_FLOAT",
  "CASH_SALE",
  "CASH_REFUND",
  "PAID_IN",
  "PAID_OUT",
  "CLOSING_COUNT"
]);
export type PosCashMovementKindDto = z.infer<typeof PosCashMovementKindSchema>;

export const PosTenderMethodSchema = z.enum([
  "POS_CASH",
  "POS_UPI",
  "POS_CARD"
]);
export type PosTenderMethodDto = z.infer<typeof PosTenderMethodSchema>;

export const OpenPosShiftRequestSchema = z.strictObject({
  openingFloatPaise: z.number().int().min(0).max(50_000_000),
  notes: z.string().trim().max(240).optional()
});
export type OpenPosShiftRequest = z.infer<typeof OpenPosShiftRequestSchema>;

export const RecordCashMovementRequestSchema = z.strictObject({
  kind: z.enum(["PAID_IN", "PAID_OUT"]),
  amountPaise: z.number().int().positive().max(50_000_000),
  referenceId: z.string().trim().max(96).optional()
});
export type RecordCashMovementRequest = z.infer<
  typeof RecordCashMovementRequestSchema
>;

export const ClosePosShiftRequestSchema = z.strictObject({
  countedClosingCashPaise: z.number().int().min(0).max(500_000_000),
  notes: z.string().trim().max(240).optional()
});
export type ClosePosShiftRequest = z.infer<typeof ClosePosShiftRequestSchema>;

export const PosCashMovementDtoSchema = z.strictObject({
  id: z.string(),
  shiftId: z.string(),
  kind: PosCashMovementKindSchema,
  amount: WireMoneySchema,
  referenceId: z.string().nullable(),
  staffId: z.string(),
  createdAt: z.string().datetime()
});
export type PosCashMovementDto = z.infer<typeof PosCashMovementDtoSchema>;

export const PosShiftDtoSchema = z.strictObject({
  id: z.string(),
  storeId: z.string(),
  terminalId: z.string(),
  openedByStaffId: z.string(),
  closedByStaffId: z.string().nullable(),
  status: PosShiftStatusSchema,
  openingFloat: WireMoneySchema,
  expectedClosingCash: WireMoneySchema,
  countedClosingCash: WireMoneySchema.nullable(),
  variance: WireMoneySchema.nullable(),
  notes: z.string().nullable(),
  openedAt: z.string().datetime(),
  closedAt: z.string().datetime().nullable(),
  auditEntryHash: z.string().nullable()
});
export type PosShiftDto = z.infer<typeof PosShiftDtoSchema>;

export const PosScanResponseSchema = z.strictObject({
  kind: z.enum(["TAGGED_PIECE", "SKU_VARIANT"]),
  productId: z.string(),
  productTitle: z.string(),
  variantId: z.string(),
  variantTitle: z.string(),
  skuCode: z.string(),
  purity: SilverPuritySchema,
  hsnCode: z.string(),
  pieceId: z.string().nullable(),
  barcodeTag: z.string().nullable(),
  huidCode: z.string().nullable(),
  weight: WireWeightBreakdownSchema,
  availableQty: z.number().int().min(0),
  indicativeUnitPrice: WireMoneySchema,
  rateSnapshotId: z.string()
});
export type PosScanResponse = z.infer<typeof PosScanResponseSchema>;

export const PosBillItemInputSchema = z
  .strictObject({
    barcodeTag: z.string().trim().min(1).max(64).optional(),
    variantId: z.string().trim().min(1).max(96).optional(),
    quantity: z.number().int().min(1).max(50).default(1)
  })
  .refine(
    (item) => (item.barcodeTag !== undefined) !== (item.variantId !== undefined),
    {
      message: "Provide exactly one of barcodeTag or variantId",
      path: ["barcodeTag"]
    }
  );
export type PosBillItemInput = z.infer<typeof PosBillItemInputSchema>;

export const PosTenderInputSchema = z.strictObject({
  method: PosTenderMethodSchema,
  amountPaise: z.number().int().positive().max(500_000_000),
  gatewayReference: z.string().trim().max(96).optional()
});
export type PosTenderInput = z.infer<typeof PosTenderInputSchema>;

export const CreatePosBillRequestSchema = z.strictObject({
  shiftId: z.string().min(1).max(96).optional(),
  items: z.array(PosBillItemInputSchema).min(1).max(50),
  tenders: z.array(PosTenderInputSchema).min(1).max(4),
  couponCode: z.string().trim().min(2).max(40).optional(),
  rateSnapshotId: z.string().min(1).max(96).optional(),
  customerId: z.string().min(1).max(96).optional(),
  buyerGstin: z
    .string()
    .trim()
    .toUpperCase()
    .regex(
      /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/,
      "Invalid Indian GSTIN format"
    )
    .optional(),
  kycPan: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, "Invalid Indian PAN format")
    .optional()
});
export type CreatePosBillRequest = z.infer<typeof CreatePosBillRequestSchema>;

export const PosThermalReceiptLineSchema = z.strictObject({
  title: z.string(),
  skuOrTag: z.string(),
  huidCode: z.string().nullable(),
  hsnCode: z.string(),
  purity: SilverPuritySchema,
  quantity: z.number().int().min(1),
  unitWeight: WireWeightBreakdownSchema,
  ratePerGram: WireMoneySchema,
  makingCharge: WireMoneySchema,
  stoneCharge: WireMoneySchema,
  discount: WireMoneySchema,
  taxable: WireMoneySchema,
  tax: WireMoneySchema,
  lineTotal: WireMoneySchema
});
export type PosThermalReceiptLine = z.infer<typeof PosThermalReceiptLineSchema>;

export const PosThermalReceiptSchema = z.strictObject({
  storeName: z.string(),
  storeCode: z.string(),
  storeGstin: z.string(),
  terminalCode: z.string(),
  shiftId: z.string(),
  cashierName: z.string(),
  issuedAt: z.string().datetime(),
  orderNumber: z.string(),
  gstInvoiceNumber: z.string(),
  maskedKycPan: z.string().nullable(),
  buyerGstin: z.string().nullable(),
  lines: z.array(PosThermalReceiptLineSchema),
  adjustments: z.array(PriceAdjustmentSchema),
  subtotal: WireMoneySchema,
  discountTotal: WireMoneySchema,
  cgstTotal: WireMoneySchema,
  sgstTotal: WireMoneySchema,
  igstTotal: WireMoneySchema,
  grandTotal: WireMoneySchema,
  tenders: z.array(
    z.strictObject({
      method: PosTenderMethodSchema,
      amount: WireMoneySchema,
      gatewayReference: z.string().nullable()
    })
  ),
  totalCashTender: WireMoneySchema
});
export type PosThermalReceipt = z.infer<typeof PosThermalReceiptSchema>;

export const PosBillResponseSchema = z.strictObject({
  orderId: z.string(),
  orderNumber: z.string(),
  gstInvoiceNumber: z.string(),
  archiveVaultR2Key: z.string(),
  archiveSha256: z.string(),
  purityCertificateKeys: z.array(z.string()),
  receipt: PosThermalReceiptSchema
});
export type PosBillResponse = z.infer<typeof PosBillResponseSchema>;
