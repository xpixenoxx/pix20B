export interface ComputedCardSummary {
  readonly slug: string;
  readonly title: string;
  readonly purity: "925" | "990" | "999";
  readonly netWeightMg: number;
  readonly inStock: boolean;
  readonly thumbnailR2Key: string | null;
}

/**
 * Recomputes and updates `products.card_summary_json` from authoritative D1 tables
 * (`products`, `product_media`, `inventory_balances`, `pieces`, `stores`) so Storefront
 * listings remain zero-join (`O(1)`) while always reflecting live stock & media edits.
 */
export async function refreshProductCardSummary(
  coreD1: D1Database,
  productId: string,
  nowMs = Date.now()
): Promise<ComputedCardSummary | null> {
  const prod = await coreD1
    .prepare(
      `SELECT slug, title, purity, inventory_mode, reference_net_weight_mg
       FROM products
       WHERE id = ?
       LIMIT 1`
    )
    .bind(productId)
    .first<{
      slug: string;
      title: string;
      purity: "925" | "990" | "999";
      inventory_mode: "TAGGED_PIECE" | "SKU_QUANTITY";
      reference_net_weight_mg: number;
    }>();

  if (!prod) {
    return null;
  }

  const firstMedia = await coreD1
    .prepare(
      `SELECT r2_key_400w
       FROM product_media
       WHERE product_id = ?
       ORDER BY sort_order ASC, id ASC
       LIMIT 1`
    )
    .bind(productId)
    .first<{ r2_key_400w: string }>();

  let inStock = false;
  if (prod.inventory_mode === "TAGGED_PIECE") {
    const pieceRow = await coreD1
      .prepare(
        `SELECT 1 AS ok
         FROM pieces p
         INNER JOIN stores s ON p.store_id = s.id
         WHERE p.product_id = ?
           AND p.status = 'available'
           AND s.is_online_warehouse = 1
           AND s.is_active = 1
         LIMIT 1`
      )
      .bind(productId)
      .first<{ ok: number }>();
    inStock = pieceRow?.ok === 1;
  } else {
    const balRow = await coreD1
      .prepare(
        `SELECT COALESCE(SUM(ib.available_qty), 0) AS total_avail
         FROM inventory_balances ib
         INNER JOIN product_variants pv ON ib.variant_id = pv.id
         INNER JOIN stores s ON ib.store_id = s.id
         WHERE pv.product_id = ?
           AND pv.is_active = 1
           AND s.is_online_warehouse = 1
           AND s.is_active = 1`
      )
      .bind(productId)
      .first<{ total_avail: number }>();
    inStock = (balRow?.total_avail ?? 0) > 0;
  }

  const summary: ComputedCardSummary = {
    slug: prod.slug,
    title: prod.title,
    purity: prod.purity,
    netWeightMg: prod.reference_net_weight_mg,
    inStock,
    thumbnailR2Key: firstMedia?.r2_key_400w ?? null
  };

  await coreD1
    .prepare(
      "UPDATE products SET card_summary_json = ?, updated_at_ms = ? WHERE id = ?"
    )
    .bind(JSON.stringify(summary), nowMs, productId)
    .run();

  return summary;
}
