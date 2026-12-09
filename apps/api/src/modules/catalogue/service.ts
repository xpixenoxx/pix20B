import type {
  CatalogueProductListQuery,
  CategoryListResponse,
  CollectionListResponse,
  ProductCardPageResponse,
  ProductDetailResponse
} from "@silver/api-contracts";
import type { CoreDb } from "../../db/core-client";
import type { ParsedKeyring } from "../../lib/crypto-keyring";
import { decodeKeysetCursor, encodeKeysetCursor } from "../../lib/cursor";
import { AppError } from "../../lib/errors";
import {
  getActiveRateSnapshot,
  getLatestRateSnapshot,
  getTaxSchedule
} from "../pricing/repository";
import {
  mapCategorySummary,
  mapCollectionSummary,
  mapProductCard,
  mapProductDetail
} from "./mapper";
import {
  findActiveProductBySlug,
  findCategoryById,
  listActiveCategories,
  listActiveCollections,
  listActiveProductsKeyset,
  listActiveVariantsForProduct,
  listMediaForProduct
} from "./repository";

function buildCursorScope(query: CatalogueProductListQuery): string {
  return [
    "catalogue:products",
    query.categoryId ?? "*",
    query.collectionId ?? "*",
    query.purity ?? "*"
  ].join("|");
}

export async function getStorefrontCategories(
  db: CoreDb
): Promise<CategoryListResponse> {
  const rows = await listActiveCategories(db);
  return { items: rows.map(mapCategorySummary) };
}

export async function getStorefrontCollections(
  db: CoreDb
): Promise<CollectionListResponse> {
  const rows = await listActiveCollections(db);
  return { items: rows.map(mapCollectionSummary) };
}

export async function getStorefrontProductPage(
  db: CoreDb,
  keyring: ParsedKeyring,
  query: CatalogueProductListQuery,
  nowMs: number
): Promise<ProductCardPageResponse> {
  const scope = buildCursorScope(query);
  const decodedCursor = query.cursor
    ? await decodeKeysetCursor(keyring, scope, query.cursor)
    : undefined;

  const rateSnapshot =
    (await getActiveRateSnapshot(db, nowMs)) ??
    (await getLatestRateSnapshot(db));
  if (!rateSnapshot) {
    throw new AppError(
      503,
      "SERVICE_UNAVAILABLE",
      "Silver bullion rate snapshot is not initialised"
    );
  }

  const rows = await listActiveProductsKeyset(db, {
    limitPlusOne: query.limit + 1,
    categoryId: query.categoryId,
    collectionId: query.collectionId,
    purity: query.purity,
    cursor: decodedCursor
  });

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;

  const uniqueHsns = [...new Set(pageRows.map((r) => r.hsnCode))];
  const gstBpsByHsn = new Map<string, number>();
  for (const hsn of uniqueHsns) {
    const schedule = await getTaxSchedule(db, hsn, nowMs);
    gstBpsByHsn.set(hsn, schedule ? schedule.igstBps : 0);
  }

  const rateByPurity = {
    "999": rateSnapshot.silver999PaisePerGram,
    "990": rateSnapshot.silver990PaisePerGram,
    "925": rateSnapshot.silver925PaisePerGram
  } as const;

  const items = pageRows.map((row) =>
    mapProductCard(
      row,
      rateByPurity[row.purity],
      rateSnapshot.id,
      gstBpsByHsn.get(row.hsnCode) ?? 0
    )
  );

  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? await encodeKeysetCursor(keyring, scope, {
          sortMs: lastRow.publishedAtMs ?? 0,
          id: lastRow.id
        })
      : null;

  return {
    items,
    nextCursor,
    hasMore
  };
}

export async function getStorefrontProductDetail(
  db: CoreDb,
  slug: string
): Promise<ProductDetailResponse> {
  const product = await findActiveProductBySlug(db, slug);
  if (!product) {
    throw new AppError(404, "NOT_FOUND", "Product was not found");
  }

  const [category, variants, media] = await Promise.all([
    findCategoryById(db, product.categoryId),
    listActiveVariantsForProduct(db, product.id),
    listMediaForProduct(db, product.id)
  ]);

  if (!category) {
    throw new AppError(404, "NOT_FOUND", "Product category was not found");
  }

  return mapProductDetail(product, category, variants, media);
}
