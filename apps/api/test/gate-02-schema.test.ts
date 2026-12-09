import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createCoreDb } from "../src/db/core-client";
import { createOpsDb } from "../src/db/ops-client";
import {
  UnindexedQueryError,
  assertIndexedQuery,
  assertRowsReadBudget
} from "../src/db/query-plan-guard";
import {
  complianceConfig,
  pieces,
  products,
  serviceablePincodes
} from "../src/db/schema-core";
import { auditLogs, systemFlags } from "../src/db/schema-ops";
import type { TestEnvBindings } from "./apply-migrations";
import { applyDeterministicSeeds } from "./seed-helper";

const testEnv = env as unknown as TestEnvBindings;

describe("GATE-02 — Dual-D1 STRICT Schemas, SQLite RAISE(ABORT) Triggers & Index Scanner (real workerd)", () => {
  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);
  });

  it("verifies 100% of DB_CORE and DB_OPS_AUDIT domain tables enforce SQLite STRICT mode", async () => {
    const coreTables = await testEnv.DB_CORE.prepare(
      "SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations'"
    ).all<{ name: string; strict: number }>();

    expect(coreTables.results.length).toBeGreaterThanOrEqual(25);
    for (const table of coreTables.results) {
      expect(table.strict, `DB_CORE.${table.name} must be STRICT`).toBe(1);
    }

    const opsTables = await testEnv.DB_OPS_AUDIT.prepare(
      "SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations'"
    ).all<{ name: string; strict: number }>();

    expect(opsTables.results.length).toBe(7);
    for (const table of opsTables.results) {
      expect(table.strict, `DB_OPS_AUDIT.${table.name} must be STRICT`).toBe(1);
    }
  });

  it("rejects float money/weight values (STRICT INTEGER) and broken net = gross - less weight invariants", async () => {
    // 1. Float money in STRICT INTEGER column -> rejected by SQLite STRICT engine
    await expect(
      testEnv.DB_CORE.prepare(
        `INSERT INTO metal_rate_snapshots (
          id, source, spot_xag_inr_paise_per_troy_oz, applied_duty_bps, applied_spread_bps,
          silver_999_paise_per_gram, silver_990_paise_per_gram, silver_925_paise_per_gram,
          is_manual_lock, locked_by_staff_id, effective_from_ms, valid_until_ms, created_at_ms
        ) VALUES (?, 'SEED', ?, 600, 150, ?, 9702, 9065, 0, NULL, 1767225600000, 1924992000000, 1767225600000)`
      )
        .bind("rate_float_bad", 28350000, 9800.75)
        .run()
    ).rejects.toThrow(/cannot store REAL value in INTEGER column/i);

    // 2. Float weight in STRICT INTEGER column -> rejected by SQLite STRICT engine
    await expect(
      testEnv.DB_CORE.prepare(
        `INSERT INTO pieces (
          id, barcode_tag, product_id, variant_id, store_id, purity,
          gross_weight_mg, less_weight_mg, net_weight_mg,
          supplier_cost_paise, warehouse_bin_code, status, created_at_ms, updated_at_ms
        ) VALUES ('piece_float', 'TAG-FLOAT-1', 'prod_nakshi_necklace_01', 'var_nakshi_std', 'store_blr_online', '925', ?, 500, 12000, 100000, 'BIN-1', 'available', 1, 1)`
      )
        .bind(12500.5)
        .run()
    ).rejects.toThrow(/cannot store REAL value in INTEGER column/i);

    // 3. Broken weight invariant: net_weight_mg (39000) != gross_weight_mg (42500) - less_weight_mg (2500)
    await expect(
      testEnv.DB_CORE.prepare(
        `INSERT INTO pieces (
          id, barcode_tag, product_id, variant_id, store_id, purity,
          gross_weight_mg, less_weight_mg, net_weight_mg,
          supplier_cost_paise, warehouse_bin_code, status, created_at_ms, updated_at_ms
        ) VALUES ('piece_bad_net', 'TAG-BADNET-1', 'prod_nakshi_necklace_01', 'var_nakshi_std', 'store_blr_online', '925', 42500, 2500, 39000, 100000, 'BIN-1', 'available', 1, 1)`
      ).run()
    ).rejects.toThrow(/CHECK constraint failed/i);

    // 4. Broken GST basis-point invariant: igst_bps != cgst_bps + sgst_bps
    await expect(
      testEnv.DB_CORE.prepare(
        `INSERT INTO tax_rate_schedules (
          id, hsn_code, supply_kind, cgst_bps, sgst_bps, igst_bps, effective_from_ms, effective_until_ms, description, created_at_ms
        ) VALUES ('tax_bad_bps', '711311', 'GOODS', 150, 150, 500, 1767225600000, NULL, 'Invalid split', 1767225600000)`
      ).run()
    ).rejects.toThrow(/CHECK constraint failed/i);
  });

  it("aborts and rolls back entire DB_CORE.batch() when available_qty drops below 0 or a sold piece is modified", async () => {
    // 1. Negative inventory_balances batch rollback test
    await expect(
      testEnv.DB_CORE.batch([
        testEnv.DB_CORE.prepare(
          "UPDATE products SET subtitle = ? WHERE id = ?"
        ).bind("MUTATED_BEFORE_ABORT", "prod_solitaire_ring_02"),
        testEnv.DB_CORE.prepare(
          "UPDATE inventory_balances SET available_qty = available_qty - ? WHERE id = ?"
        ).bind(999, "inv_aria_blr_wh")
      ])
    ).rejects.toThrow(/INSUFFICIENT_STOCK|CHECK constraint failed/i);

    // Verify statement #1 in the batch rolled back atomically!
    const ringAfterAbort = await testEnv.DB_CORE.prepare(
      "SELECT subtitle FROM products WHERE id = ?"
    )
      .bind("prod_solitaire_ring_02")
      .first<{ subtitle: string }>();
    expect(ringAfterAbort?.subtitle).toBe(
      "Everyday Rhodium-Plated 925 Sterling Band"
    );

    // 2. Updating an already-'sold' piece (`TAG-925-000199`) aborts the entire DB_CORE.batch() via trg_piece_state_guard
    await expect(
      testEnv.DB_CORE.batch([
        testEnv.DB_CORE.prepare(
          "UPDATE inventory_balances SET reserved_qty = reserved_qty + 1 WHERE id = ?"
        ).bind("inv_nakshi_blr_wh"),
        testEnv.DB_CORE.prepare(
          "UPDATE pieces SET status = 'reserved', reservation_id = ? WHERE barcode_tag = ?"
        ).bind("res_double_sell_attempt", "TAG-925-000199")
      ])
    ).rejects.toThrow(/PIECE_UNAVAILABLE/);

    const nakshiBalance = await testEnv.DB_CORE.prepare(
      "SELECT reserved_qty FROM inventory_balances WHERE id = ?"
    )
      .bind("inv_nakshi_blr_wh")
      .first<{ reserved_qty: number }>();
    expect(nakshiBalance?.reserved_qty).toBe(0);

    // 3. Valid return transitions sold -> returned_quarantine, but blocks returned_quarantine -> sold without QC
    await testEnv.DB_CORE.prepare(
      "UPDATE pieces SET status = 'returned_quarantine' WHERE barcode_tag = ?"
    )
      .bind("TAG-925-000199")
      .run();

    await expect(
      testEnv.DB_CORE.prepare(
        "UPDATE pieces SET status = 'sold' WHERE barcode_tag = ?"
      )
        .bind("TAG-925-000199")
        .run()
    ).rejects.toThrow(/PIECE_QUARANTINED|PIECE_UNAVAILABLE/);

    // 4. Deleting physical piece history is strictly blocked
    await expect(
      testEnv.DB_CORE.prepare("DELETE FROM pieces WHERE barcode_tag = ?")
        .bind("TAG-925-000101")
        .run()
    ).rejects.toThrow(/PIECE_DELETE_FORBIDDEN/);
  });

  it("enforces append-only immutability and hash-chain linkage on DB_OPS_AUDIT.audit_logs", async () => {
    // 1. UPDATE on audit_logs aborts via trg_audit_append_only_update
    await expect(
      testEnv.DB_OPS_AUDIT.prepare(
        "UPDATE audit_logs SET after_json = ? WHERE id = ?"
      )
        .bind('{"tampered":true}', "aud_genesis_0001")
        .run()
    ).rejects.toThrow(/AUDIT_LOG_IMMUTABLE/);

    // 2. DELETE on audit_logs aborts via trg_audit_append_only_delete
    await expect(
      testEnv.DB_OPS_AUDIT.prepare("DELETE FROM audit_logs WHERE id = ?")
        .bind("aud_genesis_0001")
        .run()
    ).rejects.toThrow(/AUDIT_LOG_IMMUTABLE/);

    // 3. INSERT with broken prev_hash aborts via trg_audit_chain_link_insert
    await expect(
      testEnv.DB_OPS_AUDIT.prepare(
        `INSERT INTO audit_logs (
          id, fiscal_year, actor_type, actor_id, action, entity_type, entity_id,
          before_json, after_json, request_id, prev_hash, entry_hash, created_at_ms
        ) VALUES ('aud_fork_bad', '2026-27', 'STAFF', 'staff_01', 'PRICE_EDIT', 'products', 'prod_nakshi_necklace_01', NULL, '{}', 'req_2', 'WRONG_PREV_HASH', '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff', 1767225601000)`
      ).run()
    ).rejects.toThrow(/AUDIT_CHAIN_LINK_MISMATCH/);

    // 4. INSERT with exact matching prev_hash succeeds cleanly
    const res = await testEnv.DB_OPS_AUDIT.prepare(
      `INSERT INTO audit_logs (
        id, fiscal_year, actor_type, actor_id, action, entity_type, entity_id,
        before_json, after_json, request_id, prev_hash, entry_hash, created_at_ms
      ) VALUES ('aud_valid_0002', '2026-27', 'STAFF', 'staff_01', 'PRICE_EDIT', 'products', 'prod_nakshi_necklace_01', NULL, '{"makingChargeValue":2900}', 'req_2', ?, ?, 1767225601000)`
    )
      .bind(
        "2bc972ef5934e66f1ddeaf721010c2825ac39bf911ec95a28ae47250c629808a",
        "99994346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327bb5"
      )
      .run();
    expect(res.success).toBe(true);
  });

  it("queries seeded tables via Drizzle Dual-D1 clients and passes EXPLAIN QUERY PLAN + D1 rows_read budgets", async () => {
    const coreDb = createCoreDb(testEnv);
    const opsDb = createOpsDb(testEnv);

    const [cfg] = await coreDb
      .select()
      .from(complianceConfig)
      .where(eq(complianceConfig.id, "india_default"));
    expect(cfg?.maxCashTenderPaise).toBe(19_999_999);
    expect(cfg?.panThresholdPaise).toBe(20_000_000);

    const activeProducts = await coreDb
      .select()
      .from(products)
      .where(eq(products.status, "ACTIVE"));
    expect(activeProducts).toHaveLength(2);

    const tag101 = await coreDb
      .select()
      .from(pieces)
      .where(eq(pieces.barcodeTag, "TAG-925-000101"));
    expect(tag101[0]?.netWeightMg).toBe(40_100);

    const blrPin = await coreDb
      .select()
      .from(serviceablePincodes)
      .where(eq(serviceablePincodes.pincode, "560001"));
    expect(blrPin[0]?.city).toBe("Bengaluru");

    const flags = await opsDb.select().from(systemFlags);
    expect(flags).toHaveLength(4);
    const genesisAudit = await opsDb.select().from(auditLogs);
    expect(genesisAudit[0]?.prevHash).toBe("GENESIS");

    // 1. Keyset Cursor Catalogue Listing Query Plan (0 unindexed SCAN)
    const catalogueKeysetSql = `
      SELECT id, slug, card_summary_json, published_at_ms
      FROM products
      WHERE status = ?
        AND (published_at_ms < ? OR (published_at_ms = ? AND id < ?))
      ORDER BY published_at_ms DESC, id DESC
      LIMIT 24
    `;
    await assertIndexedQuery(testEnv.DB_CORE, catalogueKeysetSql, [
      "ACTIVE",
      1800000000000,
      1800000000000,
      "zzzz"
    ]);
    const listingExec = await testEnv.DB_CORE.prepare(catalogueKeysetSql)
      .bind("ACTIVE", 1800000000000, 1800000000000, "zzzz")
      .all();
    assertRowsReadBudget(listingExec.meta, 30, "catalogue-keyset-page");

    // 2. Local 19k Indian PIN Serviceability Lookup (meta.rows_read === 1!)
    const pinLookupSql =
      "SELECT pincode, city, state_code, is_serviceable, cod_allowed, is_high_rto, eta_min_days, eta_max_days FROM serviceable_pincodes WHERE pincode = ?";
    await assertIndexedQuery(testEnv.DB_CORE, pinLookupSql, ["560001"]);
    const pinExec = await testEnv.DB_CORE.prepare(pinLookupSql)
      .bind("560001")
      .all();
    expect(pinExec.meta.rows_read).toBe(1);
    assertRowsReadBudget(pinExec.meta, 1, "pincode-lookup");

    // 3. Effective-Dated GST Schedule Lookup (0 SCAN, <= 3 rows read)
    const taxScheduleSql = `
      SELECT id, cgst_bps, sgst_bps, igst_bps
      FROM tax_rate_schedules
      WHERE hsn_code = ? AND supply_kind = ? AND effective_from_ms <= ?
      ORDER BY effective_from_ms DESC
      LIMIT 1
    `;
    await assertIndexedQuery(testEnv.DB_CORE, taxScheduleSql, [
      "711311",
      "GOODS",
      1800000000000
    ]);
    const taxExec = await testEnv.DB_CORE.prepare(taxScheduleSql)
      .bind("711311", "GOODS", 1800000000000)
      .all();
    assertRowsReadBudget(taxExec.meta, 3, "tax-schedule-lookup");

    // 4. Customer Anti-IDOR Order Lookup (0 SCAN)
    const antiIdorOrderSql =
      "SELECT id, order_number, grand_total_paise FROM orders WHERE customer_id = ? AND id = ?";
    await assertIndexedQuery(testEnv.DB_CORE, antiIdorOrderSql, [
      "cust_rahul",
      "ord_101"
    ]);

    // 5. Prove scanner catches and rejects an unindexed full-table scan!
    await expect(
      assertIndexedQuery(
        testEnv.DB_CORE,
        "SELECT id, title FROM products WHERE description LIKE ?",
        ["%peacock%"]
      )
    ).rejects.toBeInstanceOf(UnindexedQueryError);
  });
});
