import type {
  CartLineItemDto,
  CartViewResponse,
  PricingQuoteResponse
} from "@silver/api-contracts";
import type { CartRow, HydratedCartLineRow } from "./repository";

export function mapHydratedCartLine(row: HydratedCartLineRow): CartLineItemDto {
  const grossMg = row.pieceGrossMg ?? row.variantGrossMg;
  const lessMg = row.pieceLessMg ?? row.variantLessMg;
  const netMg = row.pieceNetMg ?? row.variantNetMg;

  return {
    id: row.id,
    productId: row.productId,
    productSlug: row.productSlug,
    productTitle: row.productTitle,
    variantId: row.variantId,
    variantTitle: row.variantTitle,
    skuCode: row.skuCode,
    purity: row.purity,
    inventoryMode: row.inventoryMode,
    pieceId: row.pieceId,
    barcodeTag: row.barcodeTag,
    quantity: row.quantity,
    engravingText: row.engravingText,
    giftWrap: row.giftWrap === 1,
    unitWeight: {
      grossMg,
      lessMg,
      netMg
    }
  };
}

export function mapEmptyCartView(args: {
  readonly ownerKind: "GUEST" | "CUSTOMER";
  readonly guestCartToken: string | null;
  readonly nowMs: number;
}): CartViewResponse {
  return {
    id: null,
    ownerKind: args.ownerKind,
    guestCartToken: args.guestCartToken,
    status: "ACTIVE",
    rateSnapshotId: null,
    rateSnapshotExpired: false,
    couponCode: null,
    pincode: null,
    items: [],
    totalQuantity: 0,
    quote: null,
    updatedAt: new Date(args.nowMs).toISOString()
  };
}

export function mapCartView(args: {
  readonly cart: CartRow;
  readonly ownerKind: "GUEST" | "CUSTOMER";
  readonly guestCartToken: string | null;
  readonly lines: readonly HydratedCartLineRow[];
  readonly rateSnapshotExpired: boolean;
  readonly quote: PricingQuoteResponse | null;
}): CartViewResponse {
  const items = args.lines.map(mapHydratedCartLine);
  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);

  return {
    id: args.cart.id,
    ownerKind: args.ownerKind,
    guestCartToken: args.guestCartToken,
    status: args.cart.status,
    rateSnapshotId: args.quote?.rateSnapshot.id ?? args.cart.rateSnapshotId,
    rateSnapshotExpired: args.rateSnapshotExpired,
    couponCode: args.cart.couponCode,
    pincode: args.cart.pincode,
    items,
    totalQuantity,
    quote: args.quote,
    updatedAt: new Date(args.cart.updatedAtMs).toISOString()
  };
}
