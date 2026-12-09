import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export type PromotionDiscountKind =
  | "FLAT_PAISE"
  | "PERCENT_BPS"
  | "MAKING_CHARGE_PERCENT_BPS";

export type CmsSectionType =
  | "HERO_BANNER"
  | "PURITY_GUIDE"
  | "POLICY_PAGE"
  | "ANNOUNCEMENT_BAR"
  | "EDITORIAL_STORY";

export const serviceablePincodes = sqliteTable("serviceable_pincodes", {
  pincode: text("pincode").primaryKey(),
  city: text("city").notNull(),
  district: text("district").notNull(),
  stateCode: text("state_code").notNull(),
  stateName: text("state_name").notNull(),
  isServiceable: integer("is_serviceable").notNull().default(1),
  bvcSupported: integer("bvc_supported").notNull().default(1),
  sequelSupported: integer("sequel_supported").notNull().default(0),
  expressSupported: integer("express_supported").notNull().default(1),
  codAllowed: integer("cod_allowed").notNull().default(1),
  isHighRto: integer("is_high_rto").notNull().default(0),
  etaMinDays: integer("eta_min_days").notNull(),
  etaMaxDays: integer("eta_max_days").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull()
});

export const promotions = sqliteTable(
  "promotions",
  {
    id: text("id").primaryKey(),
    code: text("code").notNull().unique(),
    title: text("title").notNull(),
    discountKind: text("discount_kind").$type<PromotionDiscountKind>().notNull(),
    discountValue: integer("discount_value").notNull(),
    minOrderPaise: integer("min_order_paise").notNull().default(0),
    maxDiscountPaise: integer("max_discount_paise"),
    usageLimitTotal: integer("usage_limit_total"),
    usageCount: integer("usage_count").notNull().default(0),
    startsAtMs: integer("starts_at_ms").notNull(),
    endsAtMs: integer("ends_at_ms"),
    isActive: integer("is_active").notNull().default(1),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [index("idx_promotions_active_starts").on(t.isActive, t.startsAtMs)]
);

export const cmsContentBlocks = sqliteTable(
  "cms_content_blocks",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    sectionType: text("section_type").$type<CmsSectionType>().notNull(),
    title: text("title").notNull(),
    payloadJson: text("payload_json").notNull(),
    isPublished: integer("is_published").notNull().default(1),
    updatedAtMs: integer("updated_at_ms").notNull()
  },
  (t) => [index("idx_cms_blocks_type_pub").on(t.sectionType, t.isPublished)]
);
