import type { PublicPromotionItem } from "@silver/api-contracts";
import type { PublicPromotionRow } from "./repository";

export function mapPublicPromotionItem(
  row: PublicPromotionRow
): PublicPromotionItem {
  return {
    id: row.id,
    code: row.code,
    title: row.title,
    discountKind: row.discountKind,
    discountValue: row.discountValue,
    minOrder: { amountMinor: row.minOrderPaise, currency: "INR" },
    maxDiscount:
      row.maxDiscountPaise !== null
        ? { amountMinor: row.maxDiscountPaise, currency: "INR" }
        : null,
    startsAt: new Date(row.startsAtMs).toISOString(),
    endsAt: row.endsAtMs !== null ? new Date(row.endsAtMs).toISOString() : null
  };
}
