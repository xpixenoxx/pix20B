import { and, desc, eq, gt, isNull, lte, or } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import { promotions } from "../../db/schema-core";

export type PublicPromotionRow = Pick<
  typeof promotions.$inferSelect,
  | "id"
  | "code"
  | "title"
  | "discountKind"
  | "discountValue"
  | "minOrderPaise"
  | "maxDiscountPaise"
  | "usageLimitTotal"
  | "usageCount"
  | "startsAtMs"
  | "endsAtMs"
>;

export async function listActivePromotionsInWindow(
  db: CoreDb,
  nowMs: number
): Promise<PublicPromotionRow[]> {
  return db
    .select({
      id: promotions.id,
      code: promotions.code,
      title: promotions.title,
      discountKind: promotions.discountKind,
      discountValue: promotions.discountValue,
      minOrderPaise: promotions.minOrderPaise,
      maxDiscountPaise: promotions.maxDiscountPaise,
      usageLimitTotal: promotions.usageLimitTotal,
      usageCount: promotions.usageCount,
      startsAtMs: promotions.startsAtMs,
      endsAtMs: promotions.endsAtMs
    })
    .from(promotions)
    .where(
      and(
        eq(promotions.isActive, 1),
        lte(promotions.startsAtMs, nowMs),
        or(isNull(promotions.endsAtMs), gt(promotions.endsAtMs, nowMs))
      )
    )
    .orderBy(desc(promotions.startsAtMs))
    .limit(25);
}
