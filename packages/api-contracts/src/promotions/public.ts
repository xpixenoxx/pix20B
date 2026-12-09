import { z } from "zod";
import { WireMoneySchema } from "../common/money-weight";

export const PublicPromotionItemSchema = z.strictObject({
  id: z.string(),
  code: z.string(),
  title: z.string(),
  discountKind: z.enum([
    "FLAT_PAISE",
    "PERCENT_BPS",
    "MAKING_CHARGE_PERCENT_BPS"
  ]),
  discountValue: z.number().int().positive(),
  minOrder: WireMoneySchema,
  maxDiscount: WireMoneySchema.nullable(),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime().nullable()
});

export type PublicPromotionItem = z.infer<typeof PublicPromotionItemSchema>;

export const ActivePromotionsResponseSchema = z.strictObject({
  items: z.array(PublicPromotionItemSchema)
});

export type ActivePromotionsResponse = z.infer<
  typeof ActivePromotionsResponseSchema
>;
