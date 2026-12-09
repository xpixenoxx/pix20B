import type { ActivePromotionsResponse } from "@silver/api-contracts";
import type { CoreDb } from "../../db/core-client";
import { mapPublicPromotionItem } from "./mapper";
import { listActivePromotionsInWindow } from "./repository";

export async function getActiveStorefrontPromotions(
  db: CoreDb,
  nowMs: number
): Promise<ActivePromotionsResponse> {
  const rows = await listActivePromotionsInWindow(db, nowMs);
  const eligible = rows.filter(
    (r) => r.usageLimitTotal === null || r.usageCount < r.usageLimitTotal
  );
  return {
    items: eligible.map(mapPublicPromotionItem)
  };
}
