import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { RESERVATION_TTL_MS } from "../src/durable-objects/inventory-gate.do";
import { AppError } from "../src/lib/errors";
import {
  canonicalStringify,
  invoiceArchiveKey,
  verifyArchivedObject,
  writeInvoicePacket,
  writePurityCertificate,
  type CanonicalInvoicePacket
} from "../src/modules/invoicing/archive";
import {
  formatGstDocumentNumber,
  toArchiveSafeName
} from "../src/modules/invoicing/numbering";
import {
  allocateGstDocumentNumber,
  commitGstDocumentNumber,
  getGstSeriesIntegrity,
  voidGstDocumentNumber
} from "../src/modules/invoicing/sequence.service";
import {
  consumeReservationForVariant,
  releaseReservationForVariant,
  reserveSkuQuantity,
  reserveTaggedPiece
} from "../src/modules/inventory/reservation.service";
import type { TestEnvBindings } from "./apply-migrations";
import { applyDeterministicSeeds } from "./seed-helper";

const testEnv = env as unknown as TestEnvBindings;

const NAKSHI_VARIANT = "var_nakshi_std";
const RING_VARIANT = "var_aria_ring_12";
const ONLINE_STORE = "store_blr_online";
const GSTIN_BLR = "29AABCC9250R1Z5";
const GSTIN_BOM = "27AABCC9250R1Z9";

interface PieceRow {
  status: string;
  reservation_id: string | null;
  sold_order_id: string | null;
}

async function pieceRow(pieceId: string): Promise<PieceRow | null> {
  return testEnv.DB_CORE.prepare(
    "SELECT status, reservation_id, sold_order_id FROM pieces WHERE id = ?"
  )
    .bind(pieceId)
    .first<PieceRow>();
}

async function balance(variantId: string, storeId: string) {
  return testEnv.DB_CORE.prepare(
    "SELECT available_qty, reserved_qty FROM inventory_balances WHERE variant_id = ? AND store_id = ?"
  )
    .bind(variantId, storeId)
    .first<{ available_qty: number; reserved_qty: number }>();
}

function buildPacket(documentNumber: string): CanonicalInvoicePacket {
  return {
    schemaVersion: 1,
    documentType: "TAX_INVOICE",
    documentNumber,
    fiscalYear: "2026-27",
    issuedAtMs: 1_796_800_000_000,
    originalInvoiceNumber: null,
    seller: {
      legalName: "Chandi Heritage Silver Pvt Ltd",
      gstin: GSTIN_BLR,
      stateCode: "29"
    },
    buyer: { gstin: null, stateCode: "29", panEncRef: null },
    rateSnapshotId: "rate_seed_2026_01",
    isInterState: false,
    lines: [
      {
        title: "Aria Rhodium 925 Silver Ring",
        hsnCode: "711311",
        purity: "925",
        quantity: 1,
        grossMg: 4800,
        lessMg: 300,
        netMg: 4500,
        ratePerGramPaise: 9065,
        metalBasePaise: 40793,
        makingChargePaise: 65000,
        stoneChargePaise: 15000,
        discountPaise: 0,
        taxablePaise: 120793,
        cgstBps: 150,
        sgstBps: 150,
        igstBps: 0,
        taxPaise: 3624,
        lineTotalPaise: 124417,
        barcodeTags: [],
        huidCodes: []
      }
    ],
    totals: {
      subtotalPaise: 120793,
      discountPaise: 0,
      cgstPaise: 1812,
      sgstPaise: 1812,
      igstPaise: 0,
      grandTotalPaise: 124417
    },
    payment: { method: "CASHFREE_ONLINE", gatewayReference: "cf_order_test_1" }
  };
}

describe("GATE-07 — InventoryGateDO, InvoiceSequenceDO & R2 WORM Archive (real workerd)", () => {
  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);
  });

  it("piece race: 20 concurrent buyers reserve TAG-925-000101 -> exactly 1 wins, 19 get 409 PIECE_UNAVAILABLE", async () => {
    const nowMs = Date.now();
    const attempts = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        reserveTaggedPiece(testEnv, {
          pieceId: "piece_925_000101",
          ownerRef: `buyer_${String(i)}`,
          nowMs
        })
      )
    );

    const winners = attempts.filter((a) => a.status === "fulfilled");
    const losers = attempts.filter((a) => a.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(19);
    for (const loser of losers) {
      expect(loser.reason).toBeInstanceOf(AppError);
      const err = loser.reason as AppError;
      expect(err.statusCode).toBe(409);
      expect(err.code).toBe("PIECE_UNAVAILABLE");
    }

    const winner = winners[0];
    if (winner?.status !== "fulfilled") {
      throw new Error("expected one fulfilled reservation");
    }
    expect(winner.value.expiresAtMs - nowMs).toBe(RESERVATION_TTL_MS);
    expect(RESERVATION_TTL_MS).toBe(20 * 60 * 1000);

    const piece = await pieceRow("piece_925_000101");
    expect(piece?.status).toBe("reserved");
    expect(piece?.reservation_id).toBe(winner.value.reservationId);

    // Seed had 2 available necklaces: 1 reserved, 1 still available.
    expect(await balance(NAKSHI_VARIANT, ONLINE_STORE)).toEqual({
      available_qty: 1,
      reserved_qty: 1
    });
  });

  it("20-minute alarm releases only the expired reservation, then the piece can be reserved again", async () => {
    const stub = testEnv.INVENTORY_GATE_DO.getByName(NAKSHI_VARIANT);
    const longAgoMs = Date.now() - 21 * 60 * 1000;

    const reserved = await stub.reservePiece({
      reservationId: "res_expiring_000102",
      pieceId: "piece_925_000102",
      ownerRef: "buyer_slow_payer",
      nowMs: longAgoMs
    });
    expect(reserved.ok).toBe(true);
    if (reserved.ok) {
      expect(reserved.expiresAtMs).toBe(longAgoMs + RESERVATION_TTL_MS);
    }
    expect(await stub.countActiveClaims()).toBeGreaterThanOrEqual(1);

    // DO alarm fires: expired unpaid reservation goes back to 'available'.
    await runDurableObjectAlarm(stub);

    const released = await pieceRow("piece_925_000102");
    expect(released?.status).toBe("available");
    expect(released?.reservation_id).toBeNull();

    // The still-valid reservation on 000101 must be untouched by the alarm.
    const stillHeld = await pieceRow("piece_925_000101");
    expect(stillHeld?.status).toBe("reserved");
    expect(await stub.countActiveClaims()).toBe(1);

    expect(await balance(NAKSHI_VARIANT, ONLINE_STORE)).toEqual({
      available_qty: 1,
      reserved_qty: 1
    });

    // Piece 000102 can now be reserved by a new buyer (201 equivalent).
    const second = await reserveTaggedPiece(testEnv, {
      pieceId: "piece_925_000102",
      ownerRef: "buyer_fast_payer"
    });
    expect(second.reservationId.startsWith("res_")).toBe(true);
  });

  it("SKU stock: 20 concurrent single-unit reservations on 15 units -> exactly 15 succeed; release and consume keep balances exact", async () => {
    const attempts = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        reserveSkuQuantity(testEnv, {
          variantId: RING_VARIANT,
          storeId: ONLINE_STORE,
          qty: 1,
          ownerRef: `sku_buyer_${String(i)}`,
          reservationId: `res_sku_${String(i)}`
        })
      )
    );
    const winners = attempts.filter((a) => a.status === "fulfilled");
    const losers = attempts.filter((a) => a.status === "rejected");
    expect(winners).toHaveLength(15);
    expect(losers).toHaveLength(5);
    for (const loser of losers) {
      expect((loser.reason as AppError).code).toBe("PIECE_UNAVAILABLE");
    }
    expect(await balance(RING_VARIANT, ONLINE_STORE)).toEqual({
      available_qty: 0,
      reserved_qty: 15
    });

    const winnerIds = winners.map((w) =>
      w.status === "fulfilled" ? w.value.reservationId : ""
    );
    const [releaseId, consumeId] = winnerIds;
    if (!releaseId || !consumeId) {
      throw new Error("expected reservation ids");
    }

    await releaseReservationForVariant(testEnv, RING_VARIANT, releaseId);
    expect(await balance(RING_VARIANT, ONLINE_STORE)).toEqual({
      available_qty: 1,
      reserved_qty: 14
    });

    await consumeReservationForVariant(testEnv, RING_VARIANT, consumeId, "ord_sku_1");
    expect(await balance(RING_VARIANT, ONLINE_STORE)).toEqual({
      available_qty: 1,
      reserved_qty: 13
    });

    // A reservation can only be consumed once.
    await expect(
      consumeReservationForVariant(testEnv, RING_VARIANT, consumeId, "ord_sku_1")
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("consuming a piece reservation marks it sold, and a sold piece can never be reserved again", async () => {
    // Piece 000102 was re-reserved in the alarm test; look up its reservation.
    const piece = await pieceRow("piece_925_000102");
    expect(piece?.status).toBe("reserved");
    const reservationId = piece?.reservation_id;
    if (!reservationId) {
      throw new Error("expected active reservation on 000102");
    }

    await consumeReservationForVariant(
      testEnv,
      NAKSHI_VARIANT,
      reservationId,
      "ord_piece_000102"
    );

    const sold = await pieceRow("piece_925_000102");
    expect(sold?.status).toBe("sold");
    expect(sold?.sold_order_id).toBe("ord_piece_000102");
    expect(sold?.reservation_id).toBeNull();

    await expect(
      reserveTaggedPiece(testEnv, {
        pieceId: "piece_925_000102",
        ownerRef: "late_buyer"
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "PIECE_UNAVAILABLE" });

    // Already-sold historical piece also stays unavailable.
    await expect(
      reserveTaggedPiece(testEnv, {
        pieceId: "piece_925_000199",
        ownerRef: "late_buyer"
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "PIECE_UNAVAILABLE" });
  });

  it("gap-free GST numbering: 50 concurrent allocations give exactly 000001..000050, idempotent retries, separate credit-note series, per-GSTIN and per-fiscal-year series", async () => {
    const nowMs = Date.UTC(2026, 11, 9, 6, 0, 0); // FY 2026-27

    const allocations = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        allocateGstDocumentNumber(testEnv, {
          kind: "INVOICE",
          gstin: GSTIN_BLR,
          idempotencyRef: `chk_${String(i)}`,
          nowMs
        })
      )
    );

    const sequences = allocations.map((a) => a.sequence).sort((a, b) => a - b);
    expect(sequences).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    const numbers = new Set(allocations.map((a) => a.documentNumber));
    expect(numbers.size).toBe(50);
    expect(numbers.has("INV29/26/000001")).toBe(true);
    expect(numbers.has("INV29/26/000050")).toBe(true);
    for (const n of numbers) {
      expect(n.length).toBeLessThanOrEqual(16); // GST Rule 46 limit
    }
    expect(allocations.every((a) => a.fiscalYear === "2026-27")).toBe(true);

    // Idempotent retry returns the exact same number and does not burn a new one.
    const replay = await allocateGstDocumentNumber(testEnv, {
      kind: "INVOICE",
      gstin: GSTIN_BLR,
      idempotencyRef: "chk_7",
      nowMs
    });
    const original = allocations.find((_, i) => i === 7);
    expect(replay.replayed).toBe(true);
    expect(replay.documentNumber).toBe(original?.documentNumber);

    // Credit notes have their own series; other GSTIN and next fiscal year start fresh at 1.
    const creditNote = await allocateGstDocumentNumber(testEnv, {
      kind: "CREDIT_NOTE",
      gstin: GSTIN_BLR,
      idempotencyRef: "ret_1",
      nowMs
    });
    expect(creditNote.documentNumber).toBe("CN29/26/000001");

    const mumbai = await allocateGstDocumentNumber(testEnv, {
      kind: "INVOICE",
      gstin: GSTIN_BOM,
      idempotencyRef: "chk_0",
      nowMs
    });
    expect(mumbai.documentNumber).toBe("INV27/26/000001");

    const beforeMidnightIst = await allocateGstDocumentNumber(testEnv, {
      kind: "INVOICE",
      gstin: GSTIN_BLR,
      idempotencyRef: "fy_edge_a",
      nowMs: Date.UTC(2027, 2, 31, 18, 0, 0) // 31 Mar 2027 23:30 IST
    });
    const afterMidnightIst = await allocateGstDocumentNumber(testEnv, {
      kind: "INVOICE",
      gstin: GSTIN_BLR,
      idempotencyRef: "fy_edge_b",
      nowMs: Date.UTC(2027, 2, 31, 19, 0, 0) // 1 Apr 2027 00:30 IST
    });
    expect(beforeMidnightIst.fiscalYear).toBe("2026-27");
    expect(beforeMidnightIst.documentNumber).toBe("INV29/26/000051");
    expect(afterMidnightIst.fiscalYear).toBe("2027-28");
    expect(afterMidnightIst.documentNumber).toBe("INV29/27/000001");

    // Commit / void keep every number accounted for: nothing is ever deleted or reused.
    const first = allocations.find((a) => a.sequence === 1);
    const second = allocations.find((a) => a.sequence === 2);
    if (!first || !second) {
      throw new Error("expected sequences 1 and 2");
    }
    await commitGstDocumentNumber(testEnv, {
      kind: "INVOICE",
      gstin: GSTIN_BLR,
      fiscalYear: "2026-27",
      sequence: 1,
      orderRef: "ord_1"
    });
    await voidGstDocumentNumber(testEnv, {
      kind: "INVOICE",
      gstin: GSTIN_BLR,
      fiscalYear: "2026-27",
      sequence: 2,
      reason: "Payment failed after number allocation"
    });
    await expect(
      commitGstDocumentNumber(testEnv, {
        kind: "INVOICE",
        gstin: GSTIN_BLR,
        fiscalYear: "2026-27",
        sequence: 2,
        orderRef: "ord_2"
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    const integrity = await getGstSeriesIntegrity(testEnv, {
      kind: "INVOICE",
      gstin: GSTIN_BLR,
      fiscalYear: "2026-27"
    });
    expect(integrity.lastSequence).toBe(51);
    expect(integrity.total).toBe(51);
    expect(integrity.committed).toBe(1);
    expect(integrity.voided).toBe(1);
    expect(integrity.pending).toBe(49);
    expect(integrity.gaps).toEqual([]);

    expect(formatGstDocumentNumber("INVOICE", GSTIN_BLR, "2026-27", 1)).toBe(
      "INV29/26/000001"
    );
    expect(() =>
      formatGstDocumentNumber("INVOICE", "BAD-GSTIN", "2026-27", 1)
    ).toThrow();
  });

  it("R2 ARCHIVE_VAULT is WORM: invoice packet and purity certificate are sealed with SHA-256 and can never be overwritten", async () => {
    expect(canonicalStringify({ b: 1, a: [2, { d: 4, c: 3 }] })).toBe(
      canonicalStringify({ a: [2, { c: 3, d: 4 }], b: 1 })
    );

    const documentNumber = "INV29/26/000001";
    const packet = buildPacket(documentNumber);
    const written = await writeInvoicePacket(testEnv, packet);

    expect(written.r2Key).toBe("invoices/fy-2026-27/INV29-26-000001.json");
    expect(written.r2Key).toBe(
      invoiceArchiveKey("TAX_INVOICE", "2026-27", documentNumber)
    );
    expect(toArchiveSafeName(documentNumber)).toBe("INV29-26-000001");
    expect(written.sha256).toMatch(/^[0-9a-f]{64}$/);

    const verified = await verifyArchivedObject(testEnv, written.r2Key);
    expect(verified).toEqual({
      exists: true,
      valid: true,
      expectedSha256: written.sha256,
      actualSha256: written.sha256
    });

    // Overwrite attempt is rejected (WORM) and the sealed object is unchanged.
    await expect(
      writeInvoicePacket(testEnv, {
        ...packet,
        totals: { ...packet.totals, grandTotalPaise: 1 }
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect((await verifyArchivedObject(testEnv, written.r2Key)).valid).toBe(true);

    // Malformed packets (e.g. document number longer than 16 chars) never reach the vault.
    await expect(
      writeInvoicePacket(testEnv, {
        ...packet,
        documentNumber: "INV29/2026-27/0000001"
      })
    ).rejects.toThrow();

    // Credit notes live in their own folder.
    const creditPacket: CanonicalInvoicePacket = {
      ...packet,
      documentType: "CREDIT_NOTE",
      documentNumber: "CN29/26/000001",
      originalInvoiceNumber: documentNumber
    };
    const credit = await writeInvoicePacket(testEnv, creditPacket);
    expect(credit.r2Key).toBe("credit-notes/fy-2026-27/CN29-26-000001.json");

    // Digital Purity Certificate (WORM too).
    const cert = await writePurityCertificate(testEnv, "2026-27", {
      schemaVersion: 1,
      certificateNumber: "DPC-INV29-26-000001-1",
      invoiceNumber: documentNumber,
      issuedAtMs: 1_796_800_000_000,
      sellerGstin: GSTIN_BLR,
      productTitle: "Mayura Nakshi 925 Silver Haram",
      barcodeTag: "TAG-925-000101",
      purity: "925",
      grossMg: 42600,
      lessMg: 2500,
      netMg: 40100,
      hallmark: {
        huidCode: "H925BLR101",
        assayCentreName: "Bengaluru BIS Assay & Hallmarking Centre",
        licenceNo: "HM/C-7790123412",
        certifiedPurity: "925",
        hallmarkedAtMs: 1_767_139_200_000
      }
    });
    expect(cert.r2Key).toBe(
      "purity-certificates/fy-2026-27/DPC-INV29-26-000001-1.json"
    );
    expect((await verifyArchivedObject(testEnv, cert.r2Key)).valid).toBe(true);

    // Even a privileged direct overwrite (bypassing the writer) is detected by SHA-256 verification.
    await testEnv.ARCHIVE_VAULT.put(written.r2Key, '{"tampered":true}', {
      customMetadata: { sha256: written.sha256 }
    });
    const tampered = await verifyArchivedObject(testEnv, written.r2Key);
    expect(tampered.exists).toBe(true);
    expect(tampered.valid).toBe(false);
    expect(tampered.actualSha256).not.toBe(written.sha256);
  });
});
