import type {
  PublicTaggedPieceOption,
  StockBand,
  VariantAvailabilityItem
} from "@silver/api-contracts";
import type { MakingChargeMode } from "../../db/schema-core";
import { computeIndicativeUnitPricePaise } from "../catalogue/mapper";

const MAX_PUBLIC_ORDERABLE_CAP = 10;

export function toPrivacySafeStockBand(availableQty: number): StockBand {
  if (availableQty <= 0) {
    return "OUT_OF_STOCK";
  }
  if (availableQty <= 3) {
    return "LOW_STOCK";
  }
  return "IN_STOCK";
}

export function mapPublicPieceOption(args: {
  readonly piece: {
    readonly id: string;
    readonly barcodeTag: string;
    readonly purity: "925" | "990" | "999";
    readonly grossWeightMg: number;
    readonly lessWeightMg: number;
    readonly netWeightMg: number;
    readonly huidCode: string | null;
  };
  readonly ratePerGramPaise: number;
  readonly makingChargeMode: MakingChargeMode;
  readonly makingChargeValue: number;
  readonly makingChargeOverridePaise: number | null;
  readonly stoneChargePaise: number;
  readonly gstTotalBps: number;
}): PublicTaggedPieceOption {
  const indicativePaise = computeIndicativeUnitPricePaise({
    netWeightMg: args.piece.netWeightMg,
    ratePerGramPaise: args.ratePerGramPaise,
    makingChargeMode: args.makingChargeMode,
    makingChargeValue: args.makingChargeValue,
    makingChargeOverridePaise: args.makingChargeOverridePaise,
    stoneChargePaise: args.stoneChargePaise,
    gstTotalBps: args.gstTotalBps
  });

  return {
    pieceId: args.piece.id,
    barcodeTag: args.piece.barcodeTag,
    purity: args.piece.purity,
    weight: {
      grossMg: args.piece.grossWeightMg,
      lessMg: args.piece.lessWeightMg,
      netMg: args.piece.netWeightMg
    },
    huidCode: args.piece.huidCode,
    indicativePrice: { amountMinor: indicativePaise, currency: "INR" }
  };
}

export function mapVariantAvailabilityItem(args: {
  readonly variantId: string;
  readonly skuCode: string;
  readonly availableQty: number;
  readonly indicativePricePaise: number;
  readonly availablePieces: readonly PublicTaggedPieceOption[];
}): VariantAvailabilityItem {
  const safeQty = Math.max(0, args.availableQty);
  return {
    variantId: args.variantId,
    skuCode: args.skuCode,
    inStock: safeQty > 0,
    stockBand: toPrivacySafeStockBand(safeQty),
    maxOrderableQty: Math.min(safeQty, MAX_PUBLIC_ORDERABLE_CAP),
    indicativePrice: {
      amountMinor: args.indicativePricePaise,
      currency: "INR"
    },
    availablePieces: [...args.availablePieces]
  };
}
