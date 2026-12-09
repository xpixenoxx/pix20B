import { z } from "zod";
import {
  SilverPuritySchema,
  WireMoneySchema,
  WireWeightBreakdownSchema
} from "../common/money-weight";

export const AdjustmentKindSchema = z.enum([
  "METAL_BASE",
  "MAKING_CHARGE",
  "STONE_CHARGE",
  "ENGRAVING_FEE",
  "GIFT_PACKAGING",
  "PROMO_DISCOUNT",
  "OLD_SILVER_EXCHANGE",
  "SHIPPING_FEE",
  "CGST",
  "SGST",
  "IGST"
]);

export type AdjustmentKind = z.infer<typeof AdjustmentKindSchema>;

export const PricingQuoteRequestSchema = z
  .strictObject({
    items: z
      .array(
        z.strictObject({
          variantId: z.string().min(1).max(96),
          quantity: z.number().int().min(1).max(50)
        })
      )
      .min(1)
      .max(50),
    pincode: z.string().regex(/^[1-9][0-9]{5}$/, "Invalid Indian pincode"),
    couponCode: z.string().min(1).max(40).optional(),
    rateSnapshotId: z.string().min(1).max(96).optional()
  })
  .refine(
    (req) => new Set(req.items.map((i) => i.variantId)).size === req.items.length,
    { message: "Duplicate variantId entries are not allowed; merge quantities" }
  );

export type PricingQuoteRequest = z.infer<typeof PricingQuoteRequestSchema>;

export const PriceAdjustmentSchema = z.strictObject({
  kind: AdjustmentKindSchema,
  label: z.string().min(1),
  amount: WireMoneySchema
});

export type PriceAdjustment = z.infer<typeof PriceAdjustmentSchema>;

export const QuoteLineSchema = z.strictObject({
  variantId: z.string(),
  title: z.string(),
  purity: SilverPuritySchema,
  hsnCode: z.string(),
  quantity: z.number().int().min(1),
  unitWeight: WireWeightBreakdownSchema,
  ratePerGram: WireMoneySchema,
  metalBase: WireMoneySchema,
  makingCharge: WireMoneySchema,
  stoneCharge: WireMoneySchema,
  allocatedDiscount: WireMoneySchema,
  taxable: WireMoneySchema,
  appliedCgstBps: z.number().int().min(0),
  appliedSgstBps: z.number().int().min(0),
  appliedIgstBps: z.number().int().min(0),
  tax: WireMoneySchema,
  lineTotal: WireMoneySchema
});

export type QuoteLine = z.infer<typeof QuoteLineSchema>;

export const PromotionOutcomeSchema = z.strictObject({
  code: z.string(),
  applied: z.boolean(),
  reason: z
    .enum([
      "NOT_FOUND",
      "INACTIVE",
      "NOT_STARTED",
      "EXPIRED",
      "USAGE_LIMIT_REACHED",
      "MIN_ORDER_NOT_MET"
    ])
    .optional()
});

export const PricingQuoteResponseSchema = z.strictObject({
  rateSnapshot: z.strictObject({
    id: z.string(),
    validUntil: z.string().datetime(),
    silver999PerGram: WireMoneySchema,
    silver990PerGram: WireMoneySchema,
    silver925PerGram: WireMoneySchema
  }),
  lines: z.array(QuoteLineSchema),
  adjustments: z.array(PriceAdjustmentSchema),
  promotion: PromotionOutcomeSchema.nullable(),
  placeOfSupplyStateCode: z.string(),
  isInterState: z.boolean(),
  subtotal: WireMoneySchema,
  discountTotal: WireMoneySchema,
  shippingFee: WireMoneySchema,
  cgstTotal: WireMoneySchema,
  sgstTotal: WireMoneySchema,
  igstTotal: WireMoneySchema,
  grandTotal: WireMoneySchema,
  compliance: z.strictObject({
    kycPanRequired: z.boolean(),
    cashTenderAllowed: z.boolean(),
    maxCashTender: WireMoneySchema
  })
});

export type PricingQuoteResponse = z.infer<typeof PricingQuoteResponseSchema>;
