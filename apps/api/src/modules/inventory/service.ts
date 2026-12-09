import type { ProductAvailabilityResponse } from "@silver/api-contracts";
import type { CoreDb } from "../../db/core-client";
import { AppError } from "../../lib/errors";
import { computeIndicativeUnitPricePaise } from "../catalogue/mapper";
import { mapRateSnapshot } from "../pricing/mapper";
import {
  getActiveRateSnapshot,
  getLatestRateSnapshot,
  getTaxSchedule
} from "../pricing/repository";
import {
  mapPublicPieceOption,
  mapVariantAvailabilityItem
} from "./mapper";
import {
  findActiveProductHeaderBySlug,
  listActiveVariantsPublicPricingFields,
  listAvailableOnlinePiecesForVariants,
  listOnlineBalancesForVariants
} from "./repository";

export async function getProductAvailabilityBySlug(
  db: CoreDb,
  productSlug: string,
  nowMs: number
): Promise<ProductAvailabilityResponse> {
  const product = await findActiveProductHeaderBySlug(db, productSlug);
  if (!product) {
    throw new AppError(404, "NOT_FOUND", "Product was not found");
  }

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

  const [variants, schedule] = await Promise.all([
    listActiveVariantsPublicPricingFields(db, product.id),
    getTaxSchedule(db, product.hsnCode, nowMs)
  ]);

  const gstTotalBps = schedule ? schedule.igstBps : 0;
  const variantIds = variants.map((v) => v.id);

  const [balances, pieceRows] = await Promise.all([
    listOnlineBalancesForVariants(db, variantIds),
    product.inventoryMode === "TAGGED_PIECE"
      ? listAvailableOnlinePiecesForVariants(db, variantIds)
      : Promise.resolve([])
  ]);

  const qtyByVariant = new Map<string, number>();
  for (const b of balances) {
    qtyByVariant.set(
      b.variantId,
      (qtyByVariant.get(b.variantId) ?? 0) + b.availableQty
    );
  }

  const rateByPurity = {
    "999": rateSnapshot.silver999PaisePerGram,
    "990": rateSnapshot.silver990PaisePerGram,
    "925": rateSnapshot.silver925PaisePerGram
  } as const;

  const piecesByVariant = new Map<
    string,
    ReturnType<typeof mapPublicPieceOption>[]
  >();

  for (const variant of variants) {
    const matchingPieces = pieceRows
      .filter((p) => p.variantId === variant.id)
      .map((piece) =>
        mapPublicPieceOption({
          piece,
          ratePerGramPaise: rateByPurity[piece.purity],
          makingChargeMode: product.makingChargeMode,
          makingChargeValue: product.makingChargeValue,
          makingChargeOverridePaise: variant.makingChargeOverridePaise,
          stoneChargePaise: variant.stoneChargePaise,
          gstTotalBps
        })
      );
    piecesByVariant.set(variant.id, matchingPieces);
  }

  const variantItems = variants.map((variant) => {
    const piecesForVariant = piecesByVariant.get(variant.id) ?? [];
    const effectiveAvailableQty =
      product.inventoryMode === "TAGGED_PIECE"
        ? piecesForVariant.length
        : (qtyByVariant.get(variant.id) ?? 0);

    const indicativePricePaise = computeIndicativeUnitPricePaise({
      netWeightMg: variant.netWeightMg,
      ratePerGramPaise: rateByPurity[product.purity],
      makingChargeMode: product.makingChargeMode,
      makingChargeValue: product.makingChargeValue,
      makingChargeOverridePaise: variant.makingChargeOverridePaise,
      stoneChargePaise: variant.stoneChargePaise,
      gstTotalBps
    });

    return mapVariantAvailabilityItem({
      variantId: variant.id,
      skuCode: variant.skuCode,
      availableQty: effectiveAvailableQty,
      indicativePricePaise,
      availablePieces: piecesForVariant
    });
  });

  return {
    productId: product.id,
    productSlug: product.slug,
    inventoryMode: product.inventoryMode,
    rateSnapshot: mapRateSnapshot(rateSnapshot),
    variants: variantItems
  };
}
