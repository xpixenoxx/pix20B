import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  AdminIbjaRateLockResponseSchema,
  AdminProductMutationResponseSchema,
  AdminTaggedPieceDtoSchema,
  AuditChainVerifyResponseSchema,
  CurrentMetalRateResponseSchema,
  MediaUploadUrlResponseSchema,
  ProductAvailabilityResponseSchema,
  ProductCardPageResponseSchema,
  StaffAuthSessionResponseSchema,
  TaxScheduleDtoSchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import {
  authenticateOpsStaff,
  runCatalogueCsvImport,
  runIbjaRateLock
} from "../scripts/ops-importer";
import worker from "../src/index";
import { bumpEdgeCacheNamespace } from "../src/lib/edge-cache";
import type { TestEnvBindings } from "./apply-migrations";
import { applyDeterministicSeeds } from "./seed-helper";

const testEnv = env as unknown as TestEnvBindings;

async function callWorker(
  urlOrPath: string,
  init?: RequestInit
): Promise<Response> {
  const fullUrl = urlOrPath.startsWith("http")
    ? urlOrPath
    : `https://api.silverstore.in${urlOrPath}`;
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(fullUrl, init), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function loginStaffToken(email: string, password: string): Promise<string> {
  const res = await callWorker("/v1/auth/staff/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  expect(res.status).toBe(200);
  return StaffAuthSessionResponseSchema.parse(await res.json()).accessToken;
}

describe("GATE-06 — Admin Writes (Catalogue, Pricing IBJA Lock, Barcoded Pieces/Hallmarks), R2 Presigned Uploads & ops-cli.ts (real workerd)", () => {
  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);
    await bumpEdgeCacheNamespace([
      "catalogue",
      "rates",
      "promotions",
      "content"
    ]);
  });

  it("blocks CASHIER role (403 FORBIDDEN) from all Admin media, catalogue, pricing, and inventory write endpoints", async () => {
    const cashierToken = await loginStaffToken(
      "cashier.blr@silverstore.in",
      "CashierSilver#2026!"
    );
    const cashierHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cashierToken}`
    };

    const checks: Array<{ method: string; path: string; body: unknown }> = [
      {
        method: "POST",
        path: "/v1/media/upload-url",
        body: {
          purpose: "PRODUCT_MEDIA",
          mimeType: "image/webp",
          fileName: "ring.webp",
          contentLengthBytes: 120_000
        }
      },
      {
        method: "POST",
        path: "/v1/admin/catalogue/products",
        body: { slug: "forbidden-ring" }
      },
      {
        method: "PATCH",
        path: "/v1/admin/catalogue/products/prod_solitaire_ring_02",
        body: { title: "Tampered" }
      },
      {
        method: "POST",
        path: "/v1/admin/pricing/rates/ibja-lock",
        body: { silver999PaisePerGram: 9900 }
      },
      {
        method: "POST",
        path: "/v1/admin/inventory/balances",
        body: {
          variantId: "var_aria_ring_12",
          storeId: "store_blr_online",
          availableQty: 10
        }
      },
      {
        method: "POST",
        path: "/v1/admin/inventory/pieces",
        body: { barcodeTag: "TAG-925-999999" }
      }
    ];

    for (const check of checks) {
      const res = await callWorker(check.path, {
        method: check.method,
        headers: cashierHeaders,
        body: JSON.stringify(check.body)
      });
      expect(res.status, `${check.method} ${check.path}`).toBe(403);
      expect(WireApiErrorSchema.parse(await res.json()).error.code).toBe(
        "FORBIDDEN"
      );
    }
  });

  it("rejects .exe / .html / >10MB image / >25MB video uploads and generates UUID-keyed SigV4 R2 presigned PUT URLs (400w/800w/1800w)", async () => {
    const ownerToken = await loginStaffToken(
      "owner@silverstore.in",
      "OwnerSilver#2026!"
    );
    const ownerHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`
    };

    const maliciousUploads = [
      {
        purpose: "PRODUCT_MEDIA",
        mimeType: "application/x-msdownload",
        fileName: "malware.exe",
        contentLengthBytes: 50_000
      },
      {
        purpose: "PRODUCT_MEDIA",
        mimeType: "text/html",
        fileName: "xss.html",
        contentLengthBytes: 2_000
      },
      {
        purpose: "PRODUCT_MEDIA",
        mimeType: "image/webp",
        fileName: "disguised.exe",
        contentLengthBytes: 50_000
      },
      {
        purpose: "PRODUCT_MEDIA",
        mimeType: "image/webp",
        fileName: "oversized-photo.webp",
        contentLengthBytes: 12 * 1024 * 1024 // > 10 MB image cap
      },
      {
        purpose: "DISPATCH_PROOF",
        mimeType: "video/mp4",
        fileName: "huge-video.mp4",
        contentLengthBytes: 30 * 1024 * 1024 // > 25 MB hard cap
      }
    ];

    for (const bad of maliciousUploads) {
      const res = await callWorker("/v1/media/upload-url", {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify(bad)
      });
      expect(res.status, bad.fileName).toBe(400);
      expect(WireApiErrorSchema.parse(await res.json()).error.code).toBe(
        "VALIDATION_ERROR"
      );
    }

    // Valid PRODUCT_MEDIA image/webp -> generates 400w, 800w, 1800w UUID-keyed SigV4 PUT targets
    const okRes = await callWorker("/v1/media/upload-url", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        purpose: "PRODUCT_MEDIA",
        mimeType: "image/webp",
        fileName: "../../attempt-traversal-anklet.webp",
        contentLengthBytes: 420_000
      })
    });
    expect(okRes.status).toBe(200);
    const signed = MediaUploadUrlResponseSchema.parse(await okRes.json());
    expect(signed.variants).not.toBeNull();
    expect(signed.variants?.w400.r2Key).toMatch(
      /^products\/[0-9a-f-]{36}-400w\.webp$/
    );
    expect(signed.variants?.w800.r2Key).toMatch(
      /^products\/[0-9a-f-]{36}-800w\.webp$/
    );
    expect(signed.variants?.w1800.r2Key).toMatch(
      /^products\/[0-9a-f-]{36}-1800w\.webp$/
    );
    expect(signed.primary.uploadUrl).toContain(
      "X-Amz-Algorithm=AWS4-HMAC-SHA256"
    );
    expect(signed.primary.uploadUrl).toContain("X-Amz-Expires=600");
    expect(signed.primary.uploadUrl).not.toContain("attempt-traversal");
  });

  it("creates/updates products, enforces BIS hallmark policy on barcoded pieces, updates card_summary_json, and purges Edge SWR atomically", async () => {
    const ownerToken = await loginStaffToken(
      "owner@silverstore.in",
      "OwnerSilver#2026!"
    );
    const ownerHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`
    };

    // Warm Storefront catalogue SWR cache first -> HIT
    await callWorker("/v1/catalogue/products?limit=24");
    const hitBefore = await callWorker("/v1/catalogue/products?limit=24");
    expect(hitBefore.headers.get("x-cache")).toBe("HIT");

    // 1. Create a TAGGED_PIECE 925 anklet product
    const createRes = await callWorker("/v1/admin/catalogue/products", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        slug: "ghungroo-heritage-925-anklet",
        title: "Ghungroo Heritage 925 Silver Anklet",
        subtitle: "Handcrafted Sterling Payal",
        description: "Traditional oxidised 925 sterling silver ghungroo anklet pair.",
        categoryId: "cat_necklaces",
        primaryCollectionId: "col_heritage_925",
        hsnCode: "711311",
        purity: "925",
        inventoryMode: "TAGGED_PIECE",
        makingChargeMode: "PER_GRAM_PAISE",
        makingChargeValue: 2400,
        stoneChargePaise: 0,
        referenceWeight: { grossMg: 26000, lessMg: 1000, netMg: 25000 },
        attributes: { plating: "OXIDISED_ANTIQUE", isAdjustable: true },
        status: "ACTIVE",
        variants: [
          {
            skuCode: "SKU-925-PAYAL-10IN",
            title: "10-inch Pair",
            sizeLabel: "10 in",
            weight: { grossMg: 26000, lessMg: 1000, netMg: 25000 },
            makingChargeOverridePaise: null,
            stoneChargePaise: 0,
            sortOrder: 1
          }
        ]
      })
    });
    expect(createRes.status).toBe(201);
    const created = AdminProductMutationResponseSchema.parse(
      await createRes.json()
    );
    const productId = created.product.id;
    const variantId = created.product.variants[0]!.id;

    // 2. Attach multi-size R2 media & update product title
    const mediaRes = await callWorker(
      `/v1/admin/catalogue/products/${productId}/media`,
      {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          variantId: null,
          r2Key400w: "products/payal-400w.webp",
          r2Key800w: "products/payal-800w.webp",
          r2Key1800w: "products/payal-1800w.webp",
          mimeType: "image/webp",
          altText: "Ghungroo 925 Anklet",
          blurDataUrl:
            "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
          widthPx: 1800,
          heightPx: 1800,
          sortOrder: 1
        })
      }
    );
    expect(mediaRes.status).toBe(201);

    const patchRes = await callWorker(
      `/v1/admin/catalogue/products/${productId}`,
      {
        method: "PATCH",
        headers: ownerHeaders,
        body: JSON.stringify({
          title: "Ghungroo Royal 925 Silver Anklet"
        })
      }
    );
    expect(patchRes.status).toBe(200);

    // Storefront SWR cache was invalidated automatically -> MISS with new product (inStock: false before piece registration)
    const listAfterCreate = await callWorker("/v1/catalogue/products?limit=24");
    expect(listAfterCreate.headers.get("x-cache")).toBe("MISS");
    const page1 = ProductCardPageResponseSchema.parse(
      await listAfterCreate.json()
    );
    const cardBeforeStock = page1.items.find(
      (i) => i.slug === "ghungroo-heritage-925-anklet"
    );
    expect(cardBeforeStock?.title).toBe("Ghungroo Royal 925 Silver Anklet");
    expect(cardBeforeStock?.thumbnailR2Key).toBe("products/payal-400w.webp");
    expect(cardBeforeStock?.inStock).toBe(false);

    // 3. Registering a 25g (25,000 mg >= 2,000 mg) piece WITHOUT BIS Hallmark HUID is rejected (422)
    const noHallmarkRes = await callWorker("/v1/admin/inventory/pieces", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        barcodeTag: "TAG-925-000501",
        variantId,
        storeId: "store_blr_online",
        purity: "925",
        weight: { grossMg: 26100, lessMg: 1000, netMg: 25100 },
        supplierCostPaise: 195000,
        warehouseBinCode: "VAULT-B-09"
      })
    });
    expect(noHallmarkRes.status).toBe(422);

    // 4. Registering the piece WITH BIS Hallmark HUID succeeds, updates card_summary_json.inStock = true, and purges SWR!
    const withHallmarkRes = await callWorker("/v1/admin/inventory/pieces", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        barcodeTag: "TAG-925-000501",
        variantId,
        storeId: "store_blr_online",
        purity: "925",
        weight: { grossMg: 26100, lessMg: 1000, netMg: 25100 },
        supplierCostPaise: 195000,
        warehouseBinCode: "VAULT-B-09",
        hallmark: {
          huidCode: "H925BLR501",
          bisAssayCentreName: "Bengaluru BIS Assay Centre",
          bisLicenceNo: "HM/C-7790123412",
          certifiedPurity: "925",
          certificateR2Key: "hallmarks/H925BLR501.webp",
          hallmarkedAt: new Date().toISOString()
        }
      })
    });
    expect(withHallmarkRes.status).toBe(201);
    const pieceDto = AdminTaggedPieceDtoSchema.parse(
      await withHallmarkRes.json()
    );
    expect(pieceDto.huidCode).toBe("H925BLR501");

    const listAfterPiece = await callWorker("/v1/catalogue/products?limit=24");
    expect(listAfterPiece.headers.get("x-cache")).toBe("MISS");
    const page2 = ProductCardPageResponseSchema.parse(
      await listAfterPiece.json()
    );
    expect(
      page2.items.find((i) => i.slug === "ghungroo-heritage-925-anklet")
        ?.inStock
    ).toBe(true);

    const availRes = await callWorker(
      "/v1/inventory/availability?productSlug=ghungroo-heritage-925-anklet"
    );
    const availText = await availRes.text();
    expect(availText).not.toContain("195000");
    expect(availText).not.toContain("VAULT-B-09");
    const avail = ProductAvailabilityResponseSchema.parse(
      JSON.parse(availText)
    );
    expect(avail.variants[0]?.availablePieces[0]?.huidCode).toBe("H925BLR501");
  });

  it("enforces Maker-Checker step-up on below-floor IBJA rate locks, publishes valid IBJA locks & GST schedules, and imports CSV via ops-cli", async () => {
    const baseUrl = "https://api.silverstore.in";
    const workerFetch = (url: string, init?: RequestInit) =>
      callWorker(url, init);

    const ownerToken = await authenticateOpsStaff({
      baseUrl,
      email: "owner@silverstore.in",
      password: "OwnerSilver#2026!",
      fetchFn: workerFetch
    });
    const ownerHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`
    };

    // 1. Below-floor IBJA lock (6000 < 7500 min_cost_floor) without fresh step-up -> 403 FORBIDDEN
    const belowFloorRes = await callWorker(
      "/v1/admin/pricing/rates/ibja-lock",
      {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          silver999PaisePerGram: 6000,
          ttlMinutes: 60
        })
      }
    );
    expect(belowFloorRes.status).toBe(403);

    // 2. Valid IBJA lock via ops-cli helper -> updates active silver rate immediately
    const locked = await runIbjaRateLock({
      baseUrl,
      accessToken: ownerToken,
      silver999PaisePerGram: 10_200,
      ttlMinutes: 180,
      fetchFn: workerFetch
    });
    AdminIbjaRateLockResponseSchema.parse(locked);
    expect(locked.rate.isManualLock).toBe(true);
    expect(locked.rate.silver999PerGram.amountMinor).toBe(10_200);
    expect(locked.rate.silver925PerGram.amountMinor).toBe(9435);

    const liveRateRes = await callWorker("/v1/pricing/rates/current");
    expect(liveRateRes.headers.get("x-cache")).toBe("MISS");
    const liveRate = CurrentMetalRateResponseSchema.parse(
      await liveRateRes.json()
    );
    expect(liveRate.snapshotId).toBe(locked.rate.snapshotId);

    // 3. Create future GST schedule row via Admin API
    const taxRes = await callWorker("/v1/admin/pricing/tax-schedules", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        hsnCode: "711411",
        supplyKind: "GOODS",
        cgstBps: 250,
        sgstBps: 250,
        igstBps: 500,
        effectiveFrom: "2031-04-01T00:00:00.000Z",
        effectiveUntil: null,
        description: "Future 2031 Silverware 5% GST Schedule"
      })
    });
    expect(taxRes.status).toBe(201);
    TaxScheduleDtoSchema.parse(await taxRes.json());

    // 4. Storefront-First ops-cli.ts CSV dry-run + live import
    const sampleCsv = [
      "slug,title,subtitle,description,categoryId,collectionId,hsnCode,purity,inventoryMode,makingChargeMode,makingChargeValue,stoneChargePaise,skuCode,variantTitle,sizeLabel,grossMg,lessMg,netMg,storeId,initialQty,r2Key400w,r2Key800w,r2Key1800w,altText",
      'kundan-925-studs,"Kundan 925 Studs, Pair",Festive Ear Studs,"Handset kundan stones in 925 sterling silver, push-back post.",cat_earrings,col_heritage_925,711311,925,SKU_QUANTITY,FLAT_PAISE,48000,12000,SKU-925-KUNDAN-ST1,Standard Pair,,3400,400,3000,store_blr_online,12,products/kundan-400w.webp,products/kundan-800w.webp,products/kundan-1800w.webp,Kundan 925 Silver Studs',
      "tulsi-999-coin-10g,Tulsi 999 Fine Silver Coin 10g,999 Pure Pooja Coin,Mint-struck 999 pure silver auspicious 10g coin.,cat_silverware,,711411,999,SKU_QUANTITY,FLAT_PAISE,25000,0,SKU-999-COIN-10G,10 Gram Coin,10g,10000,0,10000,store_blr_online,25,products/coin10g-400w.webp,products/coin10g-800w.webp,products/coin10g-1800w.webp,Tulsi 999 Silver Coin"
    ].join("\n");

    const drySummary = await runCatalogueCsvImport({
      csvText: sampleCsv,
      baseUrl,
      dryRun: true,
      fetchFn: workerFetch
    });
    expect(drySummary).toEqual({
      dryRun: true,
      totalRows: 2,
      createdProducts: 0,
      updatedBalances: 0,
      slugs: ["kundan-925-studs", "tulsi-999-coin-10g"]
    });

    const liveSummary = await runCatalogueCsvImport({
      csvText: sampleCsv,
      baseUrl,
      accessToken: ownerToken,
      dryRun: false,
      fetchFn: workerFetch
    });
    expect(liveSummary.createdProducts).toBe(2);
    expect(liveSummary.updatedBalances).toBe(2);

    // Imported CSV products are immediately live & inStock on Storefront!
    const browseRes = await callWorker("/v1/catalogue/products?limit=24");
    const browsePage = ProductCardPageResponseSchema.parse(
      await browseRes.json()
    );
    const importedCoin = browsePage.items.find(
      (i) => i.slug === "tulsi-999-coin-10g"
    );
    expect(importedCoin?.inStock).toBe(true);
    expect(importedCoin?.purity).toBe("999");

    // 5. Cryptographic SHA-256 hash-chained audit ledger remains 100% intact across every GATE-06 mutation!
    const auditVerifyRes = await callWorker("/v1/admin/audit/verify", {
      headers: { Authorization: `Bearer ${ownerToken}` }
    });
    expect(auditVerifyRes.status).toBe(200);
    const auditReport = AuditChainVerifyResponseSchema.parse(
      await auditVerifyRes.json()
    );
    expect(auditReport.valid).toBe(true);
    expect(auditReport.checkedRows).toBeGreaterThanOrEqual(10);
  });
});
