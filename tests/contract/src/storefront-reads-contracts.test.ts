import { describe, expect, it } from "vitest";
import {
  ActivePromotionsResponseSchema,
  CatalogueProductListQuerySchema,
  CmsContentBlockDtoSchema,
  CurrentMetalRateResponseSchema,
  ProductAvailabilityResponseSchema,
  ProductCardPageResponseSchema,
  ProductDetailResponseSchema
} from "@silver/api-contracts";

describe("Storefront Read Wire Contracts (GATE-04)", () => {
  it("enforces strict query limits (max 50) and rejects OFFSET or unknown query params", () => {
    expect(CatalogueProductListQuerySchema.parse({}).limit).toBe(24);
    expect(
      CatalogueProductListQuerySchema.safeParse({ limit: "50", purity: "925" })
        .success
    ).toBe(true);
    expect(
      CatalogueProductListQuerySchema.safeParse({ limit: "100" }).success
    ).toBe(false);
    expect(
      CatalogueProductListQuerySchema.safeParse({ page: "2", offset: "24" })
        .success
    ).toBe(false);
  });

  it("validates privacy-safe catalogue, availability, rate, promotion, and CMS response contracts", () => {
    const nowIso = new Date().toISOString();

    expect(
      CurrentMetalRateResponseSchema.safeParse({
        snapshotId: "rate_1",
        source: "METALPRICE_API",
        isManualLock: false,
        effectiveFrom: nowIso,
        validUntil: nowIso,
        silver999PerGram: { amountMinor: 9800, currency: "INR" },
        silver990PerGram: { amountMinor: 9702, currency: "INR" },
        silver925PerGram: { amountMinor: 9065, currency: "INR" }
      }).success
    ).toBe(true);

    expect(
      ProductCardPageResponseSchema.safeParse({
        items: [
          {
            id: "prod_1",
            slug: "silver-ring",
            title: "925 Silver Ring",
            subtitle: null,
            categoryId: "cat_rings",
            primaryCollectionId: null,
            purity: "925",
            netWeightMg: 4500,
            inStock: true,
            thumbnailR2Key: "products/r-400w.webp",
            indicativePrice: { amountMinor: 124417, currency: "INR" },
            rateSnapshotId: "rate_1",
            publishedAt: nowIso
          }
        ],
        nextCursor: null,
        hasMore: false
      }).success
    ).toBe(true);

    // Rejects accidental supplierCostPaise leak via z.strictObject()!
    expect(
      ProductAvailabilityResponseSchema.safeParse({
        productId: "prod_1",
        productSlug: "silver-ring",
        inventoryMode: "TAGGED_PIECE",
        rateSnapshot: {
          id: "rate_1",
          validUntil: nowIso,
          silver999PerGram: { amountMinor: 9800, currency: "INR" },
          silver990PerGram: { amountMinor: 9702, currency: "INR" },
          silver925PerGram: { amountMinor: 9065, currency: "INR" }
        },
        variants: [
          {
            variantId: "var_1",
            skuCode: "SKU-1",
            inStock: true,
            stockBand: "LOW_STOCK",
            maxOrderableQty: 1,
            indicativePrice: { amountMinor: 535188, currency: "INR" },
            availablePieces: [
              {
                pieceId: "piece_1",
                barcodeTag: "TAG-925-000101",
                purity: "925",
                weight: { grossMg: 42600, lessMg: 2500, netMg: 40100 },
                huidCode: "H925BLR101",
                indicativePrice: { amountMinor: 535188, currency: "INR" },
                supplierCostPaise: 310000
              }
            ]
          }
        ]
      }).success
    ).toBe(false);

    expect(
      ProductDetailResponseSchema.safeParse({
        id: "prod_1",
        slug: "silver-ring",
        title: "925 Silver Ring",
        subtitle: null,
        description: "Handcrafted sterling ring",
        hsnCode: "711311",
        purity: "925",
        inventoryMode: "SKU_QUANTITY",
        referenceWeight: { grossMg: 4800, lessMg: 300, netMg: 4500 },
        attributes: { plating: "RHODIUM" },
        category: {
          id: "cat_rings",
          slug: "silver-rings",
          name: "Silver Rings",
          isReturnable: true,
          returnWindowDays: 7
        },
        variants: [],
        media: [],
        publishedAt: nowIso
      }).success
    ).toBe(true);

    expect(
      ActivePromotionsResponseSchema.safeParse({ items: [] }).success
    ).toBe(true);

    expect(
      CmsContentBlockDtoSchema.safeParse({
        id: "cms_1",
        slug: "hero",
        sectionType: "HERO_BANNER",
        title: "Hero",
        payload: { headline: "Pure 925" },
        updatedAt: nowIso
      }).success
    ).toBe(true);
  });
});
