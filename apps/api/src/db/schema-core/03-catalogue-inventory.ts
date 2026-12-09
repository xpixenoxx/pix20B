import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex
} from "drizzle-orm/sqlite-core";
import type { SilverPurity } from "@silver/domain";
import { stores } from "./02-stores-staff-pos";

export type InventoryMode = "TAGGED_PIECE" | "SKU_QUANTITY";
export type MakingChargeMode = "PER_GRAM_PAISE" | "FLAT_PAISE" | "PERCENT_BPS";
export type ProductStatus = "DRAFT" | "ACTIVE" | "ARCHIVED";
export type AllowedMediaMime =
  | "image/webp"
  | "image/avif"
  | "image/jpeg"
  | "video/mp4";
export type PieceStatus =
  | "available"
  | "reserved"
  | "sold"
  | "returned_quarantine"
  | "written_off";

export const categories = sqliteTable(
  "categories",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    parentId: text("parent_id"),
    defaultHsnCode: text("default_hsn_code").notNull().default("711311"),
    returnWindowDays: integer("return_window_days").notNull().default(7),
    isReturnable: integer("is_returnable").notNull().default(1),
    sortOrder: integer("sort_order").notNull().default(0),
    isActive: integer("is_active").notNull().default(1),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [index("idx_categories_active_sort").on(t.isActive, t.sortOrder, t.id)]
);

export const collections = sqliteTable(
  "collections",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    title: text("title").notNull(),
    description: text("description"),
    heroMediaR2Key: text("hero_media_r2_key"),
    heroBlurDataUrl: text("hero_blur_data_url"),
    sortOrder: integer("sort_order").notNull().default(0),
    isActive: integer("is_active").notNull().default(1),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [
    index("idx_collections_active_sort").on(t.isActive, t.sortOrder, t.id)
  ]
);

export const products = sqliteTable(
  "products",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    title: text("title").notNull(),
    subtitle: text("subtitle"),
    description: text("description").notNull(),
    categoryId: text("category_id")
      .notNull()
      .references(() => categories.id),
    primaryCollectionId: text("primary_collection_id").references(
      () => collections.id
    ),
    hsnCode: text("hsn_code").notNull().default("711311"),
    purity: text("purity").$type<SilverPurity>().notNull(),
    inventoryMode: text("inventory_mode").$type<InventoryMode>().notNull(),
    makingChargeMode: text("making_charge_mode")
      .$type<MakingChargeMode>()
      .notNull(),
    makingChargeValue: integer("making_charge_value").notNull(),
    stoneChargePaise: integer("stone_charge_paise").notNull().default(0),
    referenceGrossWeightMg: integer("reference_gross_weight_mg").notNull(),
    referenceLessWeightMg: integer("reference_less_weight_mg")
      .notNull()
      .default(0),
    referenceNetWeightMg: integer("reference_net_weight_mg").notNull(),
    customAttributesJson: text("custom_attributes_json")
      .notNull()
      .default("{}"),
    cardSummaryJson: text("card_summary_json").notNull(),
    status: text("status").$type<ProductStatus>().notNull(),
    publishedAtMs: integer("published_at_ms"),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [
    index("idx_products_status_published_keyset").on(
      t.status,
      t.publishedAtMs,
      t.id
    ),
    index("idx_products_category_status_keyset").on(
      t.categoryId,
      t.status,
      t.publishedAtMs,
      t.id
    ),
    index("idx_products_collection_status_keyset").on(
      t.primaryCollectionId,
      t.status,
      t.publishedAtMs,
      t.id
    ),
    index("idx_products_purity_status_keyset").on(
      t.purity,
      t.status,
      t.publishedAtMs,
      t.id
    )
  ]
);

export const productVariants = sqliteTable(
  "product_variants",
  {
    id: text("id").primaryKey(),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    skuCode: text("sku_code").notNull().unique(),
    title: text("title").notNull(),
    sizeLabel: text("size_label"),
    grossWeightMg: integer("gross_weight_mg").notNull(),
    lessWeightMg: integer("less_weight_mg").notNull().default(0),
    netWeightMg: integer("net_weight_mg").notNull(),
    makingChargeOverridePaise: integer("making_charge_override_paise"),
    stoneChargePaise: integer("stone_charge_paise").notNull().default(0),
    isActive: integer("is_active").notNull().default(1),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [
    index("idx_variants_product_sort").on(
      t.productId,
      t.isActive,
      t.sortOrder,
      t.id
    )
  ]
);

export const productMedia = sqliteTable(
  "product_media",
  {
    id: text("id").primaryKey(),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    variantId: text("variant_id").references(() => productVariants.id),
    r2Key400w: text("r2_key_400w").notNull(),
    r2Key800w: text("r2_key_800w").notNull(),
    r2Key1800w: text("r2_key_1800w").notNull(),
    mimeType: text("mime_type").$type<AllowedMediaMime>().notNull(),
    altText: text("alt_text").notNull(),
    blurDataUrl: text("blur_data_url").notNull(),
    widthPx: integer("width_px").notNull(),
    heightPx: integer("height_px").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [index("idx_product_media_product").on(t.productId, t.sortOrder)]
);

export const inventoryBalances = sqliteTable(
  "inventory_balances",
  {
    id: text("id").primaryKey(),
    variantId: text("variant_id")
      .notNull()
      .references(() => productVariants.id),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id),
    availableQty: integer("available_qty").notNull().default(0),
    reservedQty: integer("reserved_qty").notNull().default(0),
    quarantineQty: integer("quarantine_qty").notNull().default(0),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [uniqueIndex("idx_inventory_variant_store").on(t.variantId, t.storeId)]
);

export const pieces = sqliteTable(
  "pieces",
  {
    id: text("id").primaryKey(),
    barcodeTag: text("barcode_tag").notNull().unique(),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    variantId: text("variant_id")
      .notNull()
      .references(() => productVariants.id),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id),
    purity: text("purity").$type<SilverPurity>().notNull(),
    grossWeightMg: integer("gross_weight_mg").notNull(),
    lessWeightMg: integer("less_weight_mg").notNull().default(0),
    netWeightMg: integer("net_weight_mg").notNull(),
    supplierCostPaise: integer("supplier_cost_paise").notNull().default(0),
    warehouseBinCode: text("warehouse_bin_code"),
    status: text("status").$type<PieceStatus>().notNull(),
    reservationId: text("reservation_id"),
    reservedUntilMs: integer("reserved_until_ms"),
    soldOrderId: text("sold_order_id"),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [
    index("idx_pieces_variant_status_store").on(
      t.variantId,
      t.status,
      t.storeId,
      t.id
    ),
    index("idx_pieces_reservation").on(t.reservationId)
  ]
);

export const hallmarkRecords = sqliteTable("hallmark_records", {
  id: text("id").primaryKey(),
  pieceId: text("piece_id")
    .notNull()
    .unique()
    .references(() => pieces.id),
  huidCode: text("huid_code").notNull().unique(),
  bisAssayCentreName: text("bis_assay_centre_name").notNull(),
  bisLicenceNo: text("bis_licence_no").notNull(),
  certifiedPurity: text("certified_purity").$type<SilverPurity>().notNull(),
  certificateR2Key: text("certificate_r2_key"),
  hallmarkedAtMs: integer("hallmarked_at_ms").notNull(),
  createdAtMs: integer("created_at_ms").notNull()
});
