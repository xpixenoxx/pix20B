import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ActivePromotionsResponseSchema,
  CategoryListResponseSchema,
  CmsContentBlockDtoSchema,
  CmsContentBlockListResponseSchema,
  CollectionListResponseSchema,
  CurrentMetalRateResponseSchema,
  ProductAvailabilityResponseSchema,
  ProductCardPageResponseSchema,
  ProductDetailResponseSchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import { assertIndexedQuery } from "../src/db/query-plan-guard";
import worker from "../src/index";
import {
  bumpEdgeCacheNamespace,
  computeRevalidateHmacHex,
  purgeEdgeAndNotifyStorefront
} from "../src/lib/edge-cache";
import type { TestEnvBindings } from "./apply-migrations";
import { applyDeterministicSeeds } from "./seed-helper";

const testEnv = env as unknown as TestEnvBindings;

async function fetchGet(pathAndQuery: string): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://api.silverstore.in${pathAndQuery}`, {
      method: "GET"
    }),
    testEnv,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe("GATE-04 — Sub-10ms Storefront Read APIs, Keyset Cursors, ADR 0005 Privacy & Edge SWR (real workerd)", () => {
  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);
    await bumpEdgeCacheNamespace([
      "catalogue",
      "rates",
      "promotions",
      "content"
    ]);
  });

  it("warms caches.default on MISS (<= 30 rows_read), serves repeat GETs as HIT with 0 D1 reads, and purges atomically on namespace bump", async () => {
    // Call #1: Cold cache miss
    const missRes = await fetchGet("/v1/catalogue/products?limit=24");
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get("x-cache")).toBe("MISS");
    const missRowsRead = Number.parseInt(
      missRes.headers.get("x-d1-rows-read") ?? "-1",
      10
    );
    expect(missRowsRead).toBeGreaterThan(0);
    expect(missRowsRead).toBeLessThanOrEqual(30);
    const missPage = ProductCardPageResponseSchema.parse(await missRes.json());
    expect(missPage.items.length).toBe(2);

    // Call #2: Immediate Edge SWR HIT -> 0 D1 queries executed!
    const t0 = performance.now();
    const hitRes = await fetchGet("/v1/catalogue/products?limit=24");
    const hitElapsedMs = performance.now() - t0;
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get("x-cache")).toBe("HIT");
    expect(hitRes.headers.get("x-d1-rows-read")).toBe("0");
    expect(hitElapsedMs).toBeLessThan(15);
    const hitPage = ProductCardPageResponseSchema.parse(await hitRes.json());
    expect(hitPage.items).toEqual(missPage.items);

    // Admin mutation simulation: update product title in DB_CORE + bump namespace -> serves fresh data immediately
    await testEnv.DB_CORE.prepare(
      "UPDATE products SET title = ? WHERE id = ?"
    )
      .bind("Aria Rhodium 925 Silver Ring (Updated Edition)", "prod_solitaire_ring_02")
      .run();

    let capturedWebhookUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = "";

    const ctx = createExecutionContext();
    await purgeEdgeAndNotifyStorefront({
      env: {
        STOREFRONT_REVALIDATE_URL: "https://silverstore.in/api/revalidate",
        STOREFRONT_REVALIDATE_SECRET: testEnv.STOREFRONT_REVALIDATE_SECRET
      },
      executionCtx: ctx,
      namespaces: ["catalogue"],
      revalidate: {
        tags: ["catalogue:products", "product:aria-rhodium-925-solitaire-ring"],
        paths: ["/products/aria-rhodium-925-solitaire-ring"]
      },
      nowMs: 1_770_000_000_000,
      fetchFn: (url, init) => {
        capturedWebhookUrl = url;
        capturedBody = String(init?.body ?? "");
        const h = new Headers(init?.headers);
        capturedHeaders = {
          timestamp: h.get("x-silver-timestamp") ?? "",
          signature: h.get("x-silver-signature") ?? ""
        };
        return Promise.resolve(Response.json({ revalidated: true }));
      }
    });
    await waitOnExecutionContext(ctx);

    // Verify HMAC-SHA256 Storefront ISR webhook signature
    expect(capturedWebhookUrl).toBe("https://silverstore.in/api/revalidate");
    expect(capturedHeaders["timestamp"]).toBe("1770000000000");
    const expectedHmac = await computeRevalidateHmacHex(
      testEnv.STOREFRONT_REVALIDATE_SECRET ?? "",
      1_770_000_000_000,
      capturedBody
    );
    expect(capturedHeaders["signature"]).toBe(`sha256=${expectedHmac}`);

    // Call #3: After namespace bump, must MISS and serve updated product title immediately
    const refreshedRes = await fetchGet("/v1/catalogue/products?limit=24");
    expect(refreshedRes.status).toBe(200);
    expect(refreshedRes.headers.get("x-cache")).toBe("MISS");
    const refreshedPage = ProductCardPageResponseSchema.parse(
      await refreshedRes.json()
    );
    expect(
      refreshedPage.items.some(
        (p) => p.title === "Aria Rhodium 925 Silver Ring (Updated Edition)"
      )
    ).toBe(true);
  });

  it("enforces ADR 0005 privacy across all public Storefront endpoints (zero cost, bin, or raw vault count leaks)", async () => {
    const [
      rateRes,
      catRes,
      colRes,
      detailRes,
      taggedAvailRes,
      skuAvailRes,
      promoRes,
      cmsListRes,
      cmsSingleRes
    ] = await Promise.all([
      fetchGet("/v1/pricing/rates/current"),
      fetchGet("/v1/catalogue/categories"),
      fetchGet("/v1/catalogue/collections"),
      fetchGet("/v1/catalogue/products/mayura-nakshi-925-silver-necklace"),
      fetchGet(
        "/v1/inventory/availability?productSlug=mayura-nakshi-925-silver-necklace"
      ),
      fetchGet(
        "/v1/inventory/availability?productSlug=aria-rhodium-925-solitaire-ring"
      ),
      fetchGet("/v1/promotions/active"),
      fetchGet("/v1/content/blocks?sectionType=HERO_BANNER"),
      fetchGet("/v1/content/blocks/silver-purity-guide")
    ]);

    const rateText = await rateRes.text();
    const catText = await catRes.text();
    const colText = await colRes.text();
    const detailText = await detailRes.text();
    const taggedAvailText = await taggedAvailRes.text();
    const skuAvailText = await skuAvailRes.text();
    const promoText = await promoRes.text();
    const cmsListText = await cmsListRes.text();
    const cmsSingleText = await cmsSingleRes.text();

    // Parse every response against canonical @silver/api-contracts Zod schemas
    const rate = CurrentMetalRateResponseSchema.parse(JSON.parse(rateText));
    expect(rate.silver925PerGram.amountMinor).toBe(9065);

    const cats = CategoryListResponseSchema.parse(JSON.parse(catText));
    expect(cats.items.length).toBe(4);

    const cols = CollectionListResponseSchema.parse(JSON.parse(colText));
    expect(cols.items.length).toBe(2);

    const detail = ProductDetailResponseSchema.parse(JSON.parse(detailText));
    expect(detail.attributes.plating).toBe("OXIDISED_ANTIQUE");
    expect(detail.media[0]?.r2Key1800w).toBe("products/mayura-1800w.webp");

    const taggedAvail = ProductAvailabilityResponseSchema.parse(
      JSON.parse(taggedAvailText)
    );
    expect(taggedAvail.variants[0]?.stockBand).toBe("LOW_STOCK");
    expect(taggedAvail.variants[0]?.availablePieces).toHaveLength(2);
    expect(taggedAvail.variants[0]?.availablePieces[0]?.huidCode).toBe(
      "H925BLR101"
    );

    const skuAvail = ProductAvailabilityResponseSchema.parse(
      JSON.parse(skuAvailText)
    );
    // DB has 15 units in online warehouse, but ADR 0005 caps maxOrderableQty at 10!
    expect(skuAvail.variants[0]?.stockBand).toBe("IN_STOCK");
    expect(skuAvail.variants[0]?.maxOrderableQty).toBe(10);

    const promos = ActivePromotionsResponseSchema.parse(JSON.parse(promoText));
    expect(promos.items[0]?.code).toBe("FESTIVE925");

    const cmsList = CmsContentBlockListResponseSchema.parse(
      JSON.parse(cmsListText)
    );
    expect(cmsList.items).toHaveLength(1);

    const cmsSingle = CmsContentBlockDtoSchema.parse(JSON.parse(cmsSingleText));
    expect(cmsSingle.sectionType).toBe("PURITY_GUIDE");

    // ADR 0005 Forbidden String Audit across ALL public payloads
    const combinedWirePayload = [
      rateText,
      catText,
      colText,
      detailText,
      taggedAvailText,
      skuAvailText,
      promoText,
      cmsListText,
      cmsSingleText
    ].join("\n");

    const forbiddenSecrets = [
      "VAULT-A-BIN-04",
      "POS-SAFE-01",
      "supplierCost",
      "supplier_cost",
      "310000",
      "308500",
      "309000",
      "warehouseBin",
      "warehouse_bin",
      "reservedQty",
      "reserved_qty",
      "quarantineQty",
      "quarantine_qty",
      "usageCount",
      "usage_count",
      "usageLimitTotal"
    ];
    for (const secretToken of forbiddenSecrets) {
      expect(combinedWirePayload).not.toContain(secretToken);
    }
  });

  it("paginates 500 seeded items via HMAC keyset cursors in constant row budget (<= 30 rows_read on Page 1 & Page 20) and rejects tampered cursors", async () => {
    // Seed 500 deterministic ACTIVE silver products in batches of 100
    const baseMs = 1_760_000_000_000;
    for (let batchIdx = 0; batchIdx < 5; batchIdx++) {
      const stmts: D1PreparedStatement[] = [];
      for (let i = 1; i <= 100; i++) {
        const num = batchIdx * 100 + i;
        const padded = String(num).padStart(4, "0");
        const pubMs = baseMs + num * 1000;
        stmts.push(
          testEnv.DB_CORE.prepare(
            `INSERT INTO products (
              id, slug, title, subtitle, description, category_id, primary_collection_id,
              hsn_code, purity, inventory_mode, making_charge_mode, making_charge_value, stone_charge_paise,
              reference_gross_weight_mg, reference_less_weight_mg, reference_net_weight_mg,
              custom_attributes_json, card_summary_json, status, published_at_ms, created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, NULL, 'Sterling ring', 'cat_rings', 'col_minimal_daily', '711311', '925', 'SKU_QUANTITY', 'FLAT_PAISE', 45000, 0, 3500, 0, 3500, '{}', '{"inStock":true,"netWeightMg":3500,"thumbnailR2Key":"products/r-400w.webp"}', 'ACTIVE', ?, ?, ?)`
          ).bind(
            `prod_bulk_${padded}`,
            `bulk-silver-ring-${padded}`,
            `Bulk Silver Ring #${padded}`,
            pubMs,
            pubMs,
            pubMs
          )
        );
      }
      await testEnv.DB_CORE.batch(stmts);
    }
    await bumpEdgeCacheNamespace(["catalogue"]);

    // Page 1
    const p1Start = performance.now();
    const p1Res = await fetchGet("/v1/catalogue/products?limit=24");
    const p1DurationMs = performance.now() - p1Start;
    expect(p1Res.status).toBe(200);
    const p1RowsRead = Number.parseInt(
      p1Res.headers.get("x-d1-rows-read") ?? "-1",
      10
    );
    expect(p1RowsRead).toBeLessThanOrEqual(30);
    const p1 = ProductCardPageResponseSchema.parse(await p1Res.json());
    expect(p1.items).toHaveLength(24);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBeTruthy();

    // Walk straight to Page 20 using keyset cursors (zero OFFSET!)
    const seenIds = new Set(p1.items.map((x) => x.id));
    let cursor = p1.nextCursor!;
    let page2RowsRead = -1;
    let page20RowsRead = -1;
    let page20DurationMs = 0;

    for (let pageNo = 2; pageNo <= 20; pageNo++) {
      const tStart = performance.now();
      const res = await fetchGet(
        `/v1/catalogue/products?limit=24&cursor=${encodeURIComponent(cursor)}`
      );
      const elapsed = performance.now() - tStart;
      expect(res.status).toBe(200);
      const page = ProductCardPageResponseSchema.parse(await res.json());
      expect(page.items).toHaveLength(24);
      for (const item of page.items) {
        expect(seenIds.has(item.id)).toBe(false);
        seenIds.add(item.id);
      }
      if (pageNo === 2) {
        page2RowsRead = Number.parseInt(
          res.headers.get("x-d1-rows-read") ?? "-1",
          10
        );
      }
      if (pageNo === 20) {
        page20RowsRead = Number.parseInt(
          res.headers.get("x-d1-rows-read") ?? "-1",
          10
        );
        page20DurationMs = elapsed;
      }
      cursor = page.nextCursor!;
    }

    // Deep Page 20 reads the EXACT same constant 28 D1 rows as Page 2 (<= 30 budget, never 480+ OFFSET rows!)
    expect(p1RowsRead).toBeLessThanOrEqual(30);
    expect(page20RowsRead).toBe(page2RowsRead);
    expect(page20RowsRead).toBeLessThanOrEqual(30);
    expect(p1DurationMs).toBeLessThan(25);
    expect(page20DurationMs).toBeLessThan(25);

    // Tampered cursor signature -> 400 VALIDATION_ERROR
    const tamperedRes = await fetchGet(
      `/v1/catalogue/products?limit=24&cursor=${encodeURIComponent(`${p1.nextCursor!}tamper`)}`
    );
    expect(tamperedRes.status).toBe(400);
    expect(WireApiErrorSchema.parse(await tamperedRes.json()).error.code).toBe(
      "VALIDATION_ERROR"
    );

    // Cross-filter cursor replay (unfiltered cursor used on categoryId=cat_rings) -> 400 VALIDATION_ERROR
    const crossScopeRes = await fetchGet(
      `/v1/catalogue/products?limit=24&categoryId=cat_rings&cursor=${encodeURIComponent(p1.nextCursor!)}`
    );
    expect(crossScopeRes.status).toBe(400);
    expect(
      WireApiErrorSchema.parse(await crossScopeRes.json()).error.code
    ).toBe("VALIDATION_ERROR");
  });

  it("passes EXPLAIN QUERY PLAN with zero unindexed SCAN across all GATE-04 Storefront queries", async () => {
    const indexedQueries: Array<{ sql: string; params: unknown[] }> = [
      {
        sql: "SELECT id, slug, name FROM categories WHERE is_active = ? ORDER BY sort_order ASC, id ASC",
        params: [1]
      },
      {
        sql: "SELECT id, slug, title FROM collections WHERE is_active = ? ORDER BY sort_order ASC, id ASC",
        params: [1]
      },
      {
        sql: "SELECT id, slug, card_summary_json FROM products WHERE status = ? AND (published_at_ms, id) < (?, ?) ORDER BY published_at_ms DESC, id DESC LIMIT ?",
        params: ["ACTIVE", 1_800_000_000_000, "zzzz", 25]
      },
      {
        sql: "SELECT id, slug, card_summary_json FROM products WHERE status = ? AND category_id = ? ORDER BY published_at_ms DESC, id DESC LIMIT ?",
        params: ["ACTIVE", "cat_rings", 25]
      },
      {
        sql: "SELECT id, slug, card_summary_json FROM products WHERE status = ? AND primary_collection_id = ? ORDER BY published_at_ms DESC, id DESC LIMIT ?",
        params: ["ACTIVE", "col_heritage_925", 25]
      },
      {
        sql: "SELECT id, slug, card_summary_json FROM products WHERE status = ? AND purity = ? ORDER BY published_at_ms DESC, id DESC LIMIT ?",
        params: ["ACTIVE", "925", 25]
      },
      {
        sql: "SELECT id, title FROM products WHERE slug = ? AND status = ? LIMIT 1",
        params: ["mayura-nakshi-925-silver-necklace", "ACTIVE"]
      },
      {
        sql: "SELECT id, sku_code FROM product_variants WHERE product_id = ? AND is_active = ? ORDER BY sort_order ASC, id ASC",
        params: ["prod_nakshi_necklace_01", 1]
      },
      {
        sql: "SELECT id, r2_key_800w FROM product_media WHERE product_id = ? ORDER BY sort_order ASC",
        params: ["prod_nakshi_necklace_01"]
      },
      {
        sql: "SELECT ib.variant_id, ib.available_qty FROM inventory_balances ib INNER JOIN stores s ON ib.store_id = s.id WHERE ib.variant_id IN (?) AND s.is_online_warehouse = ? AND s.is_active = ?",
        params: ["var_aria_ring_12", 1, 1]
      },
      {
        sql: "SELECT p.id, p.barcode_tag, hm.huid_code FROM pieces p INNER JOIN stores s ON p.store_id = s.id LEFT JOIN hallmark_records hm ON hm.piece_id = p.id WHERE p.variant_id IN (?) AND p.status = ? AND s.is_online_warehouse = ? AND s.is_active = ? ORDER BY p.id ASC LIMIT 20",
        params: ["var_nakshi_std", "available", 1, 1]
      },
      {
        sql: "SELECT id, code, title FROM promotions WHERE is_active = ? AND starts_at_ms <= ? ORDER BY starts_at_ms DESC LIMIT 25",
        params: [1, 1_800_000_000_000]
      },
      {
        sql: "SELECT id, slug, title FROM cms_content_blocks WHERE is_published = ? AND section_type = ? ORDER BY id ASC LIMIT 50",
        params: [1, "HERO_BANNER"]
      }
    ];

    for (const q of indexedQueries) {
      await assertIndexedQuery(testEnv.DB_CORE, q.sql, q.params);
    }
  });
});
