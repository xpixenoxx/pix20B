import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import {
  customerAddresses,
  customers,
  products,
  serviceablePincodes,
  wishlistItems
} from "../../db/schema-core";
import type { KeysetSortTuple } from "../../lib/cursor";

export type CustomerRow = typeof customers.$inferSelect;
export type CustomerAddressRow = typeof customerAddresses.$inferSelect;
export type WishlistRow = typeof wishlistItems.$inferSelect;

export async function findCustomerById(
  db: CoreDb,
  customerId: string
): Promise<CustomerRow | undefined> {
  const [row] = await db
    .select()
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  return row;
}

export async function findCustomerByPhoneHashes(
  db: CoreDb,
  phoneHashes: readonly string[]
): Promise<CustomerRow | undefined> {
  if (phoneHashes.length === 0) {
    return undefined;
  }
  const [row] = await db
    .select()
    .from(customers)
    .where(
      phoneHashes.length === 1
        ? eq(customers.phoneHash, phoneHashes[0]!)
        : inArray(customers.phoneHash, [...phoneHashes])
    )
    .limit(1);
  return row;
}

export async function findCustomerByEmailHashes(
  db: CoreDb,
  emailHashes: readonly string[]
): Promise<CustomerRow | undefined> {
  if (emailHashes.length === 0) {
    return undefined;
  }
  const [row] = await db
    .select()
    .from(customers)
    .where(
      emailHashes.length === 1
        ? eq(customers.emailHash, emailHashes[0]!)
        : inArray(customers.emailHash, [...emailHashes])
    )
    .limit(1);
  return row;
}

export async function listAddressesForCustomer(
  db: CoreDb,
  customerId: string
): Promise<CustomerAddressRow[]> {
  return db
    .select()
    .from(customerAddresses)
    .where(eq(customerAddresses.customerId, customerId))
    .orderBy(desc(customerAddresses.isDefault), desc(customerAddresses.createdAtMs));
}

/**
 * SQL-Level Anti-IDOR (`Standard B4`):
 * `WHERE id = ? AND customer_id = ?` ensures a customer can NEVER fetch another customer's address.
 */
export async function findAddressByIdForCustomer(
  db: CoreDb,
  addressId: string,
  customerId: string
): Promise<CustomerAddressRow | undefined> {
  const [row] = await db
    .select()
    .from(customerAddresses)
    .where(
      and(
        eq(customerAddresses.id, addressId),
        eq(customerAddresses.customerId, customerId)
      )
    )
    .limit(1);
  return row;
}

export async function lookupPincodeGeo(db: CoreDb, pincode: string) {
  const [row] = await db
    .select({
      city: serviceablePincodes.city,
      stateCode: serviceablePincodes.stateCode,
      isServiceable: serviceablePincodes.isServiceable
    })
    .from(serviceablePincodes)
    .where(eq(serviceablePincodes.pincode, pincode))
    .limit(1);
  return row;
}

export async function findActiveProductForWishlist(
  db: CoreDb,
  productId: string
) {
  const [row] = await db
    .select({
      id: products.id,
      slug: products.slug,
      title: products.title,
      subtitle: products.subtitle,
      categoryId: products.categoryId,
      primaryCollectionId: products.primaryCollectionId,
      hsnCode: products.hsnCode,
      purity: products.purity,
      makingChargeMode: products.makingChargeMode,
      makingChargeValue: products.makingChargeValue,
      stoneChargePaise: products.stoneChargePaise,
      referenceNetWeightMg: products.referenceNetWeightMg,
      cardSummaryJson: products.cardSummaryJson,
      publishedAtMs: products.publishedAtMs
    })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.status, "ACTIVE")))
    .limit(1);
  return row;
}

export async function findWishlistEntry(
  db: CoreDb,
  customerId: string,
  productId: string
): Promise<WishlistRow | undefined> {
  const [row] = await db
    .select()
    .from(wishlistItems)
    .where(
      and(
        eq(wishlistItems.customerId, customerId),
        eq(wishlistItems.productId, productId)
      )
    )
    .limit(1);
  return row;
}

/**
 * Keyset-paginated wishlist query over `idx_wishlist_customer_keyset (customer_id, created_at_ms DESC, id DESC)`.
 * Uses native SQLite row-value tuple comparison `(created_at_ms, id) < (?, ?)` for constant-time `O(log N)` seek.
 */
export async function listWishlistPageRows(args: {
  readonly db: CoreDb;
  readonly customerId: string;
  readonly limitPlusOne: number;
  readonly cursor: KeysetSortTuple | null;
}) {
  const seekCondition = args.cursor
    ? sql`(${wishlistItems.createdAtMs}, ${wishlistItems.id}) < (${args.cursor.sortMs}, ${args.cursor.id})`
    : undefined;

  return args.db
    .select({
      wishlistId: wishlistItems.id,
      createdAtMs: wishlistItems.createdAtMs,
      id: products.id,
      slug: products.slug,
      title: products.title,
      subtitle: products.subtitle,
      categoryId: products.categoryId,
      primaryCollectionId: products.primaryCollectionId,
      hsnCode: products.hsnCode,
      purity: products.purity,
      makingChargeMode: products.makingChargeMode,
      makingChargeValue: products.makingChargeValue,
      stoneChargePaise: products.stoneChargePaise,
      referenceNetWeightMg: products.referenceNetWeightMg,
      cardSummaryJson: products.cardSummaryJson,
      publishedAtMs: products.publishedAtMs
    })
    .from(wishlistItems)
    .innerJoin(products, eq(wishlistItems.productId, products.id))
    .where(
      and(
        eq(wishlistItems.customerId, args.customerId),
        eq(products.status, "ACTIVE"),
        ...(seekCondition ? [seekCondition] : [])
      )
    )
    .orderBy(desc(wishlistItems.createdAtMs), desc(wishlistItems.id))
    .limit(args.limitPlusOne);
}
