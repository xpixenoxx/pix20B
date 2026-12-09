import { and, asc, eq } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import {
  cartItems,
  carts,
  inventoryBalances,
  pieces,
  productVariants,
  products,
  stores
} from "../../db/schema-core";

export type CartRow = typeof carts.$inferSelect;
export type CartItemRow = typeof cartItems.$inferSelect;

export async function findCartByCustomerId(
  db: CoreDb,
  customerId: string
): Promise<CartRow | undefined> {
  const [row] = await db
    .select()
    .from(carts)
    .where(eq(carts.customerId, customerId))
    .limit(1);
  return row;
}

export async function findCartByGuestTokenHash(
  db: CoreDb,
  guestTokenHash: string
): Promise<CartRow | undefined> {
  const [row] = await db
    .select()
    .from(carts)
    .where(eq(carts.guestTokenHash, guestTokenHash))
    .limit(1);
  return row;
}

/**
 * SQL-Level Anti-IDOR (`Standard B4`):
 * Fetches a cart by `id` ONLY when `customer_id = ?` matches the authenticated customer.
 */
export async function findCartByIdForCustomer(
  db: CoreDb,
  cartId: string,
  customerId: string
): Promise<CartRow | undefined> {
  const [row] = await db
    .select()
    .from(carts)
    .where(and(eq(carts.id, cartId), eq(carts.customerId, customerId)))
    .limit(1);
  return row;
}

export async function findCartByIdForGuest(
  db: CoreDb,
  cartId: string,
  guestTokenHash: string
): Promise<CartRow | undefined> {
  const [row] = await db
    .select()
    .from(carts)
    .where(and(eq(carts.id, cartId), eq(carts.guestTokenHash, guestTokenHash)))
    .limit(1);
  return row;
}

export async function listRawCartItems(
  db: CoreDb,
  cartId: string
): Promise<CartItemRow[]> {
  return db
    .select()
    .from(cartItems)
    .where(eq(cartItems.cartId, cartId))
    .orderBy(asc(cartItems.createdAtMs));
}

export async function findCartItemByIdInCart(
  db: CoreDb,
  cartId: string,
  itemId: string
): Promise<CartItemRow | undefined> {
  const [row] = await db
    .select()
    .from(cartItems)
    .where(and(eq(cartItems.id, itemId), eq(cartItems.cartId, cartId)))
    .limit(1);
  return row;
}

export async function listHydratedCartLines(db: CoreDb, cartId: string) {
  return db
    .select({
      id: cartItems.id,
      productId: cartItems.productId,
      productSlug: products.slug,
      productTitle: products.title,
      hsnCode: products.hsnCode,
      purity: products.purity,
      inventoryMode: products.inventoryMode,
      makingChargeMode: products.makingChargeMode,
      makingChargeValue: products.makingChargeValue,
      variantId: cartItems.variantId,
      variantTitle: productVariants.title,
      skuCode: productVariants.skuCode,
      variantGrossMg: productVariants.grossWeightMg,
      variantLessMg: productVariants.lessWeightMg,
      variantNetMg: productVariants.netWeightMg,
      makingChargeOverridePaise: productVariants.makingChargeOverridePaise,
      stoneChargePaise: productVariants.stoneChargePaise,
      pieceId: cartItems.pieceId,
      barcodeTag: pieces.barcodeTag,
      pieceGrossMg: pieces.grossWeightMg,
      pieceLessMg: pieces.lessWeightMg,
      pieceNetMg: pieces.netWeightMg,
      quantity: cartItems.quantity,
      engravingText: cartItems.engravingText,
      giftWrap: cartItems.giftWrap
    })
    .from(cartItems)
    .innerJoin(products, eq(cartItems.productId, products.id))
    .innerJoin(productVariants, eq(cartItems.variantId, productVariants.id))
    .leftJoin(pieces, eq(cartItems.pieceId, pieces.id))
    .where(eq(cartItems.cartId, cartId))
    .orderBy(asc(cartItems.createdAtMs));
}

export type HydratedCartLineRow = Awaited<
  ReturnType<typeof listHydratedCartLines>
>[number];

export async function findActiveVariantForCart(db: CoreDb, variantId: string) {
  const [row] = await db
    .select({
      variantId: productVariants.id,
      productId: products.id,
      inventoryMode: products.inventoryMode,
      productStatus: products.status,
      variantActive: productVariants.isActive
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(
      and(
        eq(productVariants.id, variantId),
        eq(productVariants.isActive, 1),
        eq(products.status, "ACTIVE")
      )
    )
    .limit(1);
  return row;
}

export async function getOnlineAvailableSkuQty(
  db: CoreDb,
  variantId: string
): Promise<number> {
  const rows = await db
    .select({ availableQty: inventoryBalances.availableQty })
    .from(inventoryBalances)
    .innerJoin(stores, eq(inventoryBalances.storeId, stores.id))
    .where(
      and(
        eq(inventoryBalances.variantId, variantId),
        eq(stores.isOnlineWarehouse, 1),
        eq(stores.isActive, 1)
      )
    );
  return rows.reduce((sum, r) => sum + r.availableQty, 0);
}

export async function findAvailableOnlinePiece(
  db: CoreDb,
  variantId: string,
  pieceId?: string
) {
  const rows = await db
    .select({
      id: pieces.id,
      barcodeTag: pieces.barcodeTag,
      status: pieces.status
    })
    .from(pieces)
    .innerJoin(stores, eq(pieces.storeId, stores.id))
    .where(
      and(
        eq(pieces.variantId, variantId),
        eq(pieces.status, "available"),
        eq(stores.isOnlineWarehouse, 1),
        eq(stores.isActive, 1),
        ...(pieceId ? [eq(pieces.id, pieceId)] : [])
      )
    )
    .orderBy(asc(pieces.id))
    .limit(10);
  return rows;
}
