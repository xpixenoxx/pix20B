import {
  JewelleryAttributesSchema,
  type CategorySummary,
  type CollectionSummary,
  type JewelleryAttributes,
  type ProductCard,
  type ProductDetailResponse,
  type ProductMediaItem,
  type ProductVariantPublic
} from "@silver/api-contracts";
import type { MakingChargeMode } from "../../db/schema-core";
import { mulDivRound } from "../pricing/engine";
import type {
  CategoryRow,
  CollectionRow,
  MediaRow,
  ProductRow,
  VariantRow
} from "./repository";

interface CardSummaryBlob {
  readonly inStock?: boolean;
  readonly thumbnailR2Key?: string | null;
  readonly netWeightMg?: number;
}

function parseCardSummary(rawJson: string): CardSummaryBlob {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as CardSummaryBlob;
    }
    return {};
  } catch {
    return {};
  }
}

function parseJewelleryAttributes(rawJson: string): JewelleryAttributes {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    const result = JewelleryAttributesSchema.safeParse(parsed);
    return result.success ? result.data : {};
  } catch {
    return {};
  }
}

/**
 * Pure integer-paise RAM calculation (< 0.02ms) for indicative listing/option rupee prices
 * using active silver rate + making charge + stone charge + effective-dated GST bps.
 */
export function computeIndicativeUnitPricePaise(args: {
  readonly netWeightMg: number;
  readonly ratePerGramPaise: number;
  readonly makingChargeMode: MakingChargeMode;
  readonly makingChargeValue: number;
  readonly makingChargeOverridePaise: number | null;
  readonly stoneChargePaise: number;
  readonly gstTotalBps: number;
}): number {
  const metalBase = mulDivRound(args.netWeightMg, args.ratePerGramPaise, 1000);
  let making: number;
  if (args.makingChargeOverridePaise !== null) {
    making = args.makingChargeOverridePaise;
  } else if (args.makingChargeMode === "PER_GRAM_PAISE") {
    making = mulDivRound(args.netWeightMg, args.makingChargeValue, 1000);
  } else if (args.makingChargeMode === "FLAT_PAISE") {
    making = args.makingChargeValue;
  } else {
    making = mulDivRound(metalBase, args.makingChargeValue, 10_000);
  }
  const taxable = metalBase + making + args.stoneChargePaise;
  const tax = mulDivRound(taxable, args.gstTotalBps, 10_000);
  return taxable + tax;
}

export function mapCategorySummary(row: CategoryRow): CategorySummary {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    parentId: row.parentId,
    returnWindowDays: row.returnWindowDays,
    isReturnable: row.isReturnable === 1,
    sortOrder: row.sortOrder
  };
}

export function mapCollectionSummary(row: CollectionRow): CollectionSummary {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    heroMediaR2Key: row.heroMediaR2Key,
    heroBlurDataUrl: row.heroBlurDataUrl,
    sortOrder: row.sortOrder
  };
}

export function mapProductCard(
  row: {
    readonly id: string;
    readonly slug: string;
    readonly title: string;
    readonly subtitle: string | null;
    readonly categoryId: string;
    readonly primaryCollectionId: string | null;
    readonly purity: "925" | "990" | "999";
    readonly makingChargeMode: MakingChargeMode;
    readonly makingChargeValue: number;
    readonly stoneChargePaise: number;
    readonly referenceNetWeightMg: number;
    readonly cardSummaryJson: string;
    readonly publishedAtMs: number | null;
  },
  ratePerGramPaise: number,
  rateSnapshotId: string,
  gstTotalBps: number
): ProductCard {
  const summary = parseCardSummary(row.cardSummaryJson);
  const netWeightMg =
    typeof summary.netWeightMg === "number" &&
    Number.isSafeInteger(summary.netWeightMg) &&
    summary.netWeightMg > 0
      ? summary.netWeightMg
      : row.referenceNetWeightMg;

  const indicativePaise = computeIndicativeUnitPricePaise({
    netWeightMg,
    ratePerGramPaise,
    makingChargeMode: row.makingChargeMode,
    makingChargeValue: row.makingChargeValue,
    makingChargeOverridePaise: null,
    stoneChargePaise: row.stoneChargePaise,
    gstTotalBps
  });

  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    subtitle: row.subtitle,
    categoryId: row.categoryId,
    primaryCollectionId: row.primaryCollectionId,
    purity: row.purity,
    netWeightMg,
    inStock: summary.inStock === true,
    thumbnailR2Key: summary.thumbnailR2Key ?? null,
    indicativePrice: { amountMinor: indicativePaise, currency: "INR" },
    rateSnapshotId,
    publishedAt: new Date(row.publishedAtMs ?? 0).toISOString()
  };
}

export function mapVariantPublic(row: VariantRow): ProductVariantPublic {
  return {
    id: row.id,
    skuCode: row.skuCode,
    title: row.title,
    sizeLabel: row.sizeLabel,
    weight: {
      grossMg: row.grossWeightMg,
      lessMg: row.lessWeightMg,
      netMg: row.netWeightMg
    },
    sortOrder: row.sortOrder
  };
}

export function mapMediaItem(row: MediaRow): ProductMediaItem {
  return {
    id: row.id,
    variantId: row.variantId,
    r2Key400w: row.r2Key400w,
    r2Key800w: row.r2Key800w,
    r2Key1800w: row.r2Key1800w,
    mimeType: row.mimeType,
    altText: row.altText,
    blurDataUrl: row.blurDataUrl,
    widthPx: row.widthPx,
    heightPx: row.heightPx,
    sortOrder: row.sortOrder
  };
}

export function mapProductDetail(
  product: ProductRow,
  category: CategoryRow,
  variants: readonly VariantRow[],
  media: readonly MediaRow[]
): ProductDetailResponse {
  return {
    id: product.id,
    slug: product.slug,
    title: product.title,
    subtitle: product.subtitle,
    description: product.description,
    hsnCode: product.hsnCode,
    purity: product.purity,
    inventoryMode: product.inventoryMode,
    referenceWeight: {
      grossMg: product.referenceGrossWeightMg,
      lessMg: product.referenceLessWeightMg,
      netMg: product.referenceNetWeightMg
    },
    attributes: parseJewelleryAttributes(product.customAttributesJson),
    category: {
      id: category.id,
      slug: category.slug,
      name: category.name,
      isReturnable: category.isReturnable === 1,
      returnWindowDays: category.returnWindowDays
    },
    variants: variants.map(mapVariantPublic),
    media: media.map(mapMediaItem),
    publishedAt:
      product.publishedAtMs !== null
        ? new Date(product.publishedAtMs).toISOString()
        : null
  };
}
