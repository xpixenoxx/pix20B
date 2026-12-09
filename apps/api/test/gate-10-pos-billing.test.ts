import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  CreateTerminalPairingResponseSchema,
  CustomerAuthSessionResponseSchema,
  CustomerOtpSendResponseSchema,
  PairPosTerminalResponseSchema,
  PosBillResponseSchema,
  PosCashMovementDtoSchema,
  PosScanResponseSchema,
  PosShiftDtoSchema,
  StaffAuthSessionResponseSchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import { assertIndexedQuery } from "../src/db/query-plan-guard";
import worker from "../src/index";
import { verifyAuditChain } from "../src/lib/audit-chain";
import { verifyArchivedObject } from "../src/modules/invoicing/archive";
import type { TestEnvBindings } from "./apply-migrations";
import { applyDeterministicSeeds } from "./seed-helper";

const testEnv = env as unknown as TestEnvBindings;
const STORE_FLAGSHIP = "store_blr_flagship";
const HARDWARE_FP = "POS-HW-BLR-FLAGSHIP-SERIAL-001";

async function apiCall(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://api.silverstore.in${path}`, init),
    testEnv,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return res;
}

function jsonInit(
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
): RequestInit {
  return {
    method,
    headers: {
      "content-type": "application/json",
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  };
}

describe("GATE-10 — POS Shifts, Cash Drawer, Barcode [tag] Billing, Split Tenders & Section 269ST / Rule 114B (real workerd)", () => {
  let terminalToken = "";
  let terminalId = "";
  let cashierToken = "";

  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);

    // Seed physical piece + high-value silverware SKU at store_blr_flagship
    await testEnv.DB_CORE.batch([
      testEnv.DB_CORE.prepare(
        `INSERT INTO inventory_balances (
          id, variant_id, store_id, available_qty, reserved_qty, quarantine_qty, updated_at_ms
        ) VALUES ('inv_nakshi_blr_pos', 'var_nakshi_std', 'store_blr_flagship', 1, 0, 0, 1767230000000)`
      ),
      testEnv.DB_CORE.prepare(
        `INSERT INTO pieces (
          id, barcode_tag, product_id, variant_id, store_id, purity,
          gross_weight_mg, less_weight_mg, net_weight_mg,
          supplier_cost_paise, warehouse_bin_code, status,
          reservation_id, reserved_until_ms, sold_order_id, created_at_ms, updated_at_ms
        ) VALUES (
          'piece_925_pos_101', 'TAG-925-POS-101', 'prod_nakshi_necklace_01', 'var_nakshi_std',
          'store_blr_flagship', '925', 42500, 2500, 40000, 309000, 'POS-SAFE-02', 'available',
          NULL, NULL, NULL, 1767230000000, 1767230000000
        )`
      ),
      testEnv.DB_CORE.prepare(
        `INSERT INTO hallmark_records (
          id, piece_id, huid_code, bis_assay_centre_name, bis_licence_no,
          certified_purity, certificate_r2_key, hallmarked_at_ms, created_at_ms
        ) VALUES (
          'hm_pos_101', 'piece_925_pos_101', 'H925POS101', 'Bengaluru BIS Assay & Hallmarking Centre',
          'HM/C-7790123412', '925', 'hallmarks/H925POS101.pdf', 1767139200000, 1767230000000
        )`
      ),
      testEnv.DB_CORE.prepare(
        `INSERT INTO products (
          id, slug, title, subtitle, description, category_id, primary_collection_id,
          hsn_code, purity, inventory_mode, making_charge_mode, making_charge_value, stone_charge_paise,
          reference_gross_weight_mg, reference_less_weight_mg, reference_net_weight_mg,
          custom_attributes_json, card_summary_json, status, published_at_ms, created_at_ms, updated_at_ms
        ) VALUES (
          'prod_pos_kalash_999', 'pos-mahalakshmi-999-kalash', 'POS Mahalakshmi 999 Silver Kalash Set',
          'Heavy 1.85 kg Heirloom Pooja Silverware', 'Showroom exclusive 999 silver pooja idol & kalash set.',
          'cat_silverware', 'col_heritage_925', '711411', '999', 'SKU_QUANTITY',
          'FLAT_PAISE', 2500000, 0, 1850000, 0, 1850000,
          '{}', '{"slug":"pos-mahalakshmi-999-kalash","title":"POS Mahalakshmi 999 Silver Kalash Set","purity":"999","netWeightMg":1850000,"inStock":true,"thumbnailR2Key":null}',
          'ACTIVE', 1767230000000, 1767230000000, 1767230000000
        )`
      ),
      testEnv.DB_CORE.prepare(
        `INSERT INTO product_variants (
          id, product_id, sku_code, title, size_label,
          gross_weight_mg, less_weight_mg, net_weight_mg,
          making_charge_override_paise, stone_charge_paise, is_active, sort_order, created_at_ms, updated_at_ms
        ) VALUES (
          'var_pos_kalash_1850g', 'prod_pos_kalash_999', 'SKU-POS-KALASH-1850', '1.85 kg Full Set',
          'Standard', 1850000, 0, 1850000, NULL, 0, 1, 1, 1767230000000, 1767230000000
        )`
      ),
      testEnv.DB_CORE.prepare(
        `INSERT INTO inventory_balances (
          id, variant_id, store_id, available_qty, reserved_qty, quarantine_qty, updated_at_ms
        ) VALUES ('inv_pos_kalash_blr', 'var_pos_kalash_1850g', 'store_blr_flagship', 5, 0, 0, 1767230000000)`
      )
    ]);

    // Authenticate Owner to issue terminal pairing code & Cashier to operate POS
    const ownerRes = await apiCall(
      "/v1/auth/staff/login",
      jsonInit("POST", {
        email: "owner@silverstore.in",
        password: "OwnerSilver#2026!"
      })
    );
    const owner = StaffAuthSessionResponseSchema.parse(await ownerRes.json());

    const cashierRes = await apiCall(
      "/v1/auth/staff/login",
      jsonInit("POST", {
        email: "cashier.blr@silverstore.in",
        password: "CashierSilver#2026!"
      })
    );
    const cashier = StaffAuthSessionResponseSchema.parse(await cashierRes.json());
    cashierToken = cashier.accessToken;

    const pairingIssueRes = await apiCall(
      `/v1/admin/stores/${STORE_FLAGSHIP}/terminals`,
      jsonInit(
        "POST",
        { terminalCode: "POS-JNR-REG-01" },
        { authorization: `Bearer ${owner.accessToken}` }
      )
    );
    expect(pairingIssueRes.status).toBe(201);
    const issued = CreateTerminalPairingResponseSchema.parse(
      await pairingIssueRes.json()
    );

    const pairRes = await apiCall(
      "/v1/pos/terminals/pair",
      jsonInit("POST", {
        storeId: STORE_FLAGSHIP,
        terminalCode: "POS-JNR-REG-01",
        pairingCode: issued.pairingCode,
        hardwareFingerprint: HARDWARE_FP
      })
    );
    expect(pairRes.status).toBe(200);
    const paired = PairPosTerminalResponseSchema.parse(await pairRes.json());
    terminalToken = paired.terminalToken;
    terminalId = paired.terminalId;
  });

  function posHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      authorization: `Bearer ${terminalToken}`,
      "x-terminal-fingerprint": HARDWARE_FP,
      "x-store-id": STORE_FLAGSHIP,
      "x-staff-token": cashierToken,
      "x-surface": "pos",
      "x-channel": "pos",
      ...extra
    };
  }

  it("enforces actor separation, 409 SHIFT_CLOSED, barcode [tag] scan, idempotent POS billing, cash drawer tracking & exact shift close variance", async () => {
    // 1. Standard B1: Customer JWT rejected on POS endpoints with 403 ACTOR_MISMATCH
    const otpSend = CustomerOtpSendResponseSchema.parse(
      await (
        await apiCall(
          "/v1/auth/customer/otp/send",
          jsonInit("POST", { phone: "9899001122" })
        )
      ).json()
    );
    const custSession = CustomerAuthSessionResponseSchema.parse(
      await (
        await apiCall(
          "/v1/auth/customer/otp/verify",
          jsonInit("POST", {
            phone: "9899001122",
            challengeId: otpSend.challengeId,
            otpCode: otpSend.devOtpCode
          })
        )
      ).json()
    );
    const custAttempt = await apiCall(
      "/v1/pos/shifts/open",
      jsonInit(
        "POST",
        { openingFloatPaise: 500_000 },
        { authorization: `Bearer ${custSession.accessToken}` }
      )
    );
    expect(custAttempt.status).toBe(403);
    expect(WireApiErrorSchema.parse(await custAttempt.json()).error.code).toBe(
      "ACTOR_MISMATCH"
    );

    // 2. Billing before opening any shift -> 409 SHIFT_CLOSED
    const closedAttempt = await apiCall(
      "/v1/pos/bills",
      jsonInit(
        "POST",
        {
          items: [{ barcodeTag: "TAG-925-POS-101", quantity: 1 }],
          tenders: [{ method: "POS_CASH", amountPaise: 500_000 }]
        },
        posHeaders({ "idempotency-key": "pos-before-shift" })
      )
    );
    expect(closedAttempt.status).toBe(409);
    expect(WireApiErrorSchema.parse(await closedAttempt.json()).error.code).toBe(
      "SHIFT_CLOSED"
    );

    // 3. Open POS shift with ₹5,000.00 (500,000 paise) float + PAID_OUT ₹500.00 (50,000 paise)
    const openRes = await apiCall(
      "/v1/pos/shifts/open",
      jsonInit("POST", { openingFloatPaise: 500_000 }, posHeaders())
    );
    expect(openRes.status).toBe(201);
    const shift = PosShiftDtoSchema.parse(await openRes.json());
    expect(shift.status).toBe("OPEN");
    expect(shift.expectedClosingCash.amountMinor).toBe(500_000);

    const paidOutRes = await apiCall(
      `/v1/pos/shifts/${shift.id}/cash-movements`,
      jsonInit(
        "POST",
        { kind: "PAID_OUT", amountPaise: 50_000, referenceId: "TEA-EXPENSE" },
        posHeaders()
      )
    );
    expect(paidOutRes.status).toBe(201);
    PosCashMovementDtoSchema.parse(await paidOutRes.json());

    // 4. Scan barcoded piece TAG-925-POS-101 -> authoritative store price & BIS HUID
    const scanRes = await apiCall("/v1/pos/scan/TAG-925-POS-101", {
      method: "GET",
      headers: posHeaders()
    });
    expect(scanRes.status).toBe(200);
    const scanned = PosScanResponseSchema.parse(await scanRes.json());
    expect(scanned.kind).toBe("TAGGED_PIECE");
    expect(scanned.barcodeTag).toBe("TAG-925-POS-101");
    expect(scanned.huidCode).toBe("H925POS101");
    const billTotalPaise = scanned.indicativeUnitPrice.amountMinor;

    // 5. Finalize POS bill with exact Idempotency-Key + retry identical request
    const billPayload = {
      shiftId: shift.id,
      items: [{ barcodeTag: "TAG-925-POS-101", quantity: 1 }],
      tenders: [{ method: "POS_CASH" as const, amountPaise: billTotalPaise }]
    };
    const billRes1 = await apiCall(
      "/v1/pos/bills",
      jsonInit(
        "POST",
        billPayload,
        posHeaders({ "idempotency-key": "pos-idem-tag-101" })
      )
    );
    expect(billRes1.status).toBe(201);
    const bill1 = PosBillResponseSchema.parse(await billRes1.json());
    expect(bill1.purityCertificateKeys).toHaveLength(1);
    expect(bill1.receipt.gstInvoiceNumber).toBe(bill1.gstInvoiceNumber);
    expect(bill1.receipt.lines[0]?.huidCode).toBe("H925POS101");

    // Verify WORM Invoice + Purity Certificate stored cleanly in R2 ARCHIVE_VAULT
    expect(
      (await verifyArchivedObject(testEnv, bill1.archiveVaultR2Key)).valid
    ).toBe(true);
    expect(
      (await verifyArchivedObject(testEnv, bill1.purityCertificateKeys[0]!))
        .valid
    ).toBe(true);

    // Replay identical POST /v1/pos/bills with same Idempotency-Key -> still 1 order, 1 invoice, 1 CASH_SALE!
    const billRes2 = await apiCall(
      "/v1/pos/bills",
      jsonInit(
        "POST",
        billPayload,
        posHeaders({ "idempotency-key": "pos-idem-tag-101" })
      )
    );
    expect(billRes2.status).toBe(201);
    const bill2 = PosBillResponseSchema.parse(await billRes2.json());
    expect(bill2.orderId).toBe(bill1.orderId);
    expect(bill2.gstInvoiceNumber).toBe(bill1.gstInvoiceNumber);

    const cashSales = await testEnv.DB_CORE.prepare(
      "SELECT COUNT(*) AS cnt FROM cash_drawer_movements WHERE shift_id = ? AND kind = 'CASH_SALE'"
    )
      .bind(shift.id)
      .first<{ cnt: number }>();
    expect(cashSales?.cnt).toBe(1);

    // Piece is permanently sold
    const soldPiece = await testEnv.DB_CORE.prepare(
      "SELECT status, sold_order_id FROM pieces WHERE id = 'piece_925_pos_101'"
    ).first<{ status: string; sold_order_id: string }>();
    expect(soldPiece?.status).toBe("sold");
    expect(soldPiece?.sold_order_id).toBe(bill1.orderId);

    // 6. Close shift with -₹100.00 (-10,000 paise) cash variance & verify hash-chained audit ledger
    const expectedCash = 500_000 - 50_000 + billTotalPaise;
    const closeRes = await apiCall(
      `/v1/pos/shifts/${shift.id}/close`,
      jsonInit(
        "POST",
        { countedClosingCashPaise: expectedCash - 10_000 },
        posHeaders()
      )
    );
    expect(closeRes.status).toBe(200);
    const closedShift = PosShiftDtoSchema.parse(await closeRes.json());
    expect(closedShift.status).toBe("CLOSED");
    expect(closedShift.expectedClosingCash.amountMinor).toBe(expectedCash);
    expect(closedShift.variance?.amountMinor).toBe(-10_000);
    expect(closedShift.auditEntryHash).toBeTruthy();

    // Billing on closed shift -> 409 SHIFT_CLOSED
    const billAfterClose = await apiCall(
      "/v1/pos/bills",
      jsonInit(
        "POST",
        {
          shiftId: shift.id,
          items: [{ variantId: "var_pos_kalash_1850g", quantity: 1 }],
          tenders: [{ method: "POS_UPI", amountPaise: 100 }]
        },
        posHeaders({ "idempotency-key": "pos-closed-shift-attempt" })
      )
    );
    expect(billAfterClose.status).toBe(409);
    expect(
      WireApiErrorSchema.parse(await billAfterClose.json()).error.code
    ).toBe("SHIFT_CLOSED");

    // Audit chain intact
    const chainCheck = await verifyAuditChain(testEnv.DB_OPS_AUDIT);
    expect(chainCheck.valid).toBe(true);
  });

  it("Standard D4 (Section 269ST ₹2L Cash Cap & Rule 114B PAN): rejects cash >= ₹2L (422 CASH_LIMIT_EXCEEDED), requires PAN (422 KYC_PAN_REQUIRED), and succeeds with split Card + Cash", async () => {
    // Open a fresh shift on the paired terminal
    const shift = PosShiftDtoSchema.parse(
      await (
        await apiCall(
          "/v1/pos/shifts/open",
          jsonInit("POST", { openingFloatPaise: 200_000 }, posHeaders())
        )
      ).json()
    );

    const scanRes = await apiCall("/v1/pos/scan/SKU-POS-KALASH-1850", {
      method: "GET",
      headers: posHeaders()
    });
    expect(scanRes.status).toBe(200);
    const kalash = PosScanResponseSchema.parse(await scanRes.json());
    const grandTotalPaise = kalash.indicativeUnitPrice.amountMinor;
    expect(grandTotalPaise).toBeGreaterThanOrEqual(20_000_000); // >= ₹2,00,000

    // (1) 100% Cash tender >= ₹2,00,000 -> 422 CASH_LIMIT_EXCEEDED (Section 269ST)
    const cashFailRes = await apiCall(
      "/v1/pos/bills",
      jsonInit(
        "POST",
        {
          shiftId: shift.id,
          items: [{ variantId: kalash.variantId, quantity: 1 }],
          tenders: [{ method: "POS_CASH", amountPaise: grandTotalPaise }]
        },
        posHeaders({ "idempotency-key": "pos-d4-cash-fail" })
      )
    );
    expect(cashFailRes.status).toBe(422);
    expect(
      WireApiErrorSchema.parse(await cashFailRes.json()).error.code
    ).toBe("CASH_LIMIT_EXCEEDED");

    // (2) Split ₹1,50,000 Card + remaining < ₹2L Cash WITHOUT PAN -> 422 KYC_PAN_REQUIRED (Rule 114B)
    const cardPaise = 15_000_000;
    const cashPaise = grandTotalPaise - cardPaise;
    expect(cashPaise).toBeLessThan(20_000_000);

    const noPanRes = await apiCall(
      "/v1/pos/bills",
      jsonInit(
        "POST",
        {
          shiftId: shift.id,
          items: [{ variantId: kalash.variantId, quantity: 1 }],
          tenders: [
            {
              method: "POS_CARD",
              amountPaise: cardPaise,
              gatewayReference: "EDC-BATCH-441"
            },
            { method: "POS_CASH", amountPaise: cashPaise }
          ]
        },
        posHeaders({ "idempotency-key": "pos-d4-nopan-fail" })
      )
    );
    expect(noPanRes.status).toBe(422);
    expect(WireApiErrorSchema.parse(await noPanRes.json()).error.code).toBe(
      "KYC_PAN_REQUIRED"
    );

    // (3) Same split Card + Cash WITH valid Customer PAN -> 201 + kid-encrypted PAN in DB & WORM vault!
    const splitOkRes = await apiCall(
      "/v1/pos/bills",
      jsonInit(
        "POST",
        {
          shiftId: shift.id,
          items: [{ variantId: kalash.variantId, quantity: 1 }],
          tenders: [
            {
              method: "POS_CARD",
              amountPaise: cardPaise,
              gatewayReference: "EDC-BATCH-442"
            },
            { method: "POS_CASH", amountPaise: cashPaise }
          ],
          kycPan: "ABCDE1234F"
        },
        posHeaders({ "idempotency-key": "pos-d4-split-ok" })
      )
    );
    expect(splitOkRes.status).toBe(201);
    const bill = PosBillResponseSchema.parse(await splitOkRes.json());
    expect(bill.receipt.maskedKycPan).toBe("ABCDE****F");
    expect(bill.receipt.totalCashTender.amountMinor).toBe(cashPaise);
    expect(bill.receipt.tenders).toHaveLength(2);
    expect(
      (await verifyArchivedObject(testEnv, bill.archiveVaultR2Key)).valid
    ).toBe(true);

    // Encrypted PAN stored at rest in DB_CORE (never plaintext)
    const rawOrder = await testEnv.DB_CORE.prepare(
      "SELECT kyc_pan_enc FROM orders WHERE id = ?"
    )
      .bind(bill.orderId)
      .first<{ kyc_pan_enc: string }>();
    expect(rawOrder?.kyc_pan_enc.startsWith("enc_v1:k2026_01:")).toBe(true);
    expect(rawOrder?.kyc_pan_enc).not.toContain("ABCDE1234F");

    // Verify expected closing cash reflects ONLY opening float + cash portion of split tender
    const curShift = PosShiftDtoSchema.parse(
      await (
        await apiCall("/v1/pos/shifts/current", {
          method: "GET",
          headers: posHeaders()
        })
      ).json()
    );
    expect(curShift.expectedClosingCash.amountMinor).toBe(200_000 + cashPaise);
  });

  it("passes EXPLAIN QUERY PLAN with zero full-table SCAN across all GATE-10 POS queries", async () => {
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM pos_shifts WHERE terminal_id = ? AND status = 'OPEN' ORDER BY opened_at_ms DESC LIMIT 1",
      [terminalId]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM cash_drawer_movements WHERE shift_id = ? ORDER BY created_at_ms ASC",
      ["shift_1"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM pieces WHERE barcode_tag = ? LIMIT 1",
      ["TAG-925-POS-101"]
    );
    await assertIndexedQuery(
      testEnv.DB_CORE,
      "SELECT * FROM inventory_balances WHERE variant_id = ? AND store_id = ? LIMIT 1",
      ["var_pos_kalash_1850g", STORE_FLAGSHIP]
    );
  });
});
