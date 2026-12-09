import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export type SupplyKind = "GOODS" | "JOB_WORK" | "SHIPPING";
export type HallmarkPolicyKind =
  | "OPTIONAL"
  | "MANDATORY_ABOVE_WEIGHT_MG"
  | "MANDATORY_ALL_925";
export type MetalRateSource =
  | "METALPRICE_API"
  | "SECONDARY_SPOT"
  | "ADMIN_IBJA_LOCK"
  | "SEED";

export const taxRateSchedules = sqliteTable(
  "tax_rate_schedules",
  {
    id: text("id").primaryKey(),
    hsnCode: text("hsn_code").notNull(),
    supplyKind: text("supply_kind").$type<SupplyKind>().notNull(),
    cgstBps: integer("cgst_bps").notNull(),
    sgstBps: integer("sgst_bps").notNull(),
    igstBps: integer("igst_bps").notNull(),
    effectiveFromMs: integer("effective_from_ms").notNull(),
    effectiveUntilMs: integer("effective_until_ms"),
    description: text("description").notNull(),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [
    index("idx_tax_schedules_lookup").on(
      t.hsnCode,
      t.supplyKind,
      t.effectiveFromMs
    )
  ]
);

export const complianceConfig = sqliteTable("compliance_config", {
  id: text("id").$type<"india_default">().primaryKey(),
  sellerLegalName: text("seller_legal_name").notNull(),
  defaultSellerGstin: text("default_seller_gstin").notNull(),
  defaultSellerStateCode: text("default_seller_state_code").notNull(),
  maxCashTenderPaise: integer("max_cash_tender_paise").notNull(),
  panThresholdPaise: integer("pan_threshold_paise").notNull(),
  maxCodOrderPaise: integer("max_cod_order_paise").notNull(),
  silverHallmarkPolicy: text("silver_hallmark_policy")
    .$type<HallmarkPolicyKind>()
    .notNull(),
  hallmarkMandatoryWeightMg: integer("hallmark_mandatory_weight_mg").notNull(),
  indiaDutyBps: integer("india_duty_bps").notNull(),
  localBullionSpreadBps: integer("local_bullion_spread_bps").notNull(),
  minCostFloor999PaisePerGram: integer(
    "min_cost_floor_999_paise_per_gram"
  ).notNull(),
  maxStepChangeBps: integer("max_step_change_bps").notNull(),
  maxFeedDivergenceBps: integer("max_feed_divergence_bps").notNull(),
  rateSnapshotTtlMs: integer("rate_snapshot_ttl_ms").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull()
});

export const metalRateSnapshots = sqliteTable(
  "metal_rate_snapshots",
  {
    id: text("id").primaryKey(),
    source: text("source").$type<MetalRateSource>().notNull(),
    spotXagInrPaisePerTroyOz: integer(
      "spot_xag_inr_paise_per_troy_oz"
    ).notNull(),
    appliedDutyBps: integer("applied_duty_bps").notNull(),
    appliedSpreadBps: integer("applied_spread_bps").notNull(),
    silver999PaisePerGram: integer("silver_999_paise_per_gram").notNull(),
    silver990PaisePerGram: integer("silver_990_paise_per_gram").notNull(),
    silver925PaisePerGram: integer("silver_925_paise_per_gram").notNull(),
    isManualLock: integer("is_manual_lock").notNull().default(0),
    lockedByStaffId: text("locked_by_staff_id"),
    effectiveFromMs: integer("effective_from_ms").notNull(),
    validUntilMs: integer("valid_until_ms").notNull(),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [index("idx_metal_rates_effective").on(t.effectiveFromMs, t.id)]
);
