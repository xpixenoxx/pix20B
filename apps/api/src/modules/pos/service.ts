import type {
  ClosePosShiftRequest,
  CreatePosBillRequest,
  OpenPosShiftRequest,
  PosBillResponse,
  PosCashMovementDto,
  PosScanResponse,
  PosShiftDto,
  RecordCashMovementRequest
} from "@silver/api-contracts";
import type {
  AuthenticatedStaffContext,
  AuthenticatedTerminalContext,
  WorkerBindings
} from "../../bindings";
import type { CoreDb } from "../../db/core-client";
import { appendAuditLog } from "../../lib/audit-chain";
import { encryptPii, loadKeyring, maskPan } from "../../lib/crypto-keyring";
import { AppError } from "../../lib/errors";
import { executeIdempotent } from "../../lib/idempotency";
import { computeIndicativeUnitPricePaise } from "../catalogue/mapper";
import { findHallmarkByPieceId } from "../checkout/repository";
import { findCustomerById } from "../customers/repository";
import {
  consumeReservationForVariant,
  releaseReservationForVariant,
  reserveSkuQuantity,
  reserveTaggedPiece
} from "../inventory/reservation.service";
import {
  writeInvoicePacket,
  writePurityCertificate,
  type CanonicalInvoicePacket,
  type PurityCertificate
} from "../invoicing/archive";
import { toArchiveSafeName } from "../invoicing/numbering";
import {
  allocateGstDocumentNumber,
  commitGstDocumentNumber
} from "../invoicing/sequence.service";
import { buildPurityCertificateNumber } from "../orders/mapper";
import {
  computeQuote,
  type EngineLineInput,
  type PromotionInput,
  type TaxRateBps
} from "../pricing/engine";
import { buildAdjustments, toMoney } from "../pricing/mapper";
import {
  getActiveRateSnapshot,
  getComplianceConfig,
  getLatestRateSnapshot,
  getPromotionByCode,
  getRateSnapshotById,
  getTaxSchedule
} from "../pricing/repository";
import {
  buildPosThermalReceipt,
  mapPosCashMovementDto,
  mapPosShiftDto,
  type ResolvedPosLine
} from "./mapper";
import {
  findCashMovementById,
  findOpenShiftForTerminal,
  findPieceByBarcodeTag,
  findShiftByIdForTerminal,
  findStaffNameById,
  findStoreById,
  findStoreInventoryBalance,
  findVariantBySkuCode,
  findVariantWithProductById
} from "./repository";

// ---------- Shifts & Cash Drawer ----------

export async function openPosShift(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly terminal: AuthenticatedTerminalContext;
  readonly staff: AuthenticatedStaffContext;
  readonly input: OpenPosShiftRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<PosShiftDto> {
  const nowMs = args.nowMs ?? Date.now();
  const existing = await findOpenShiftForTerminal(
    args.db,
    args.terminal.terminalId
  );
  if (existing) {
    throw new AppError(
      409,
      "CONFLICT",
      "An active shift is already open on this POS terminal"
    );
  }

  const store = await findStoreById(args.db, args.terminal.storeId);
  if (!store || store.isActive !== 1 || store.isPosEnabled !== 1) {
    throw new AppError(
      403,
      "FORBIDDEN",
      "POS billing is disabled for this store"
    );
  }

  const shiftId = `shift_${crypto.randomUUID()}`;
  const moveId = `cdm_${crypto.randomUUID()}`;

  await args.env.DB_CORE.batch([
    args.env.DB_CORE.prepare(
      `INSERT INTO pos_shifts (
        id, store_id, terminal_id, opened_by_staff_id, closed_by_staff_id,
        status, opening_float_paise, expected_closing_cash_paise,
        counted_closing_cash_paise, variance_paise, notes, opened_at_ms, closed_at_ms
      ) VALUES (?, ?, ?, ?, NULL, 'OPEN', ?, ?, NULL, NULL, ?, ?, NULL)`
    ).bind(
      shiftId,
      args.terminal.storeId,
      args.terminal.terminalId,
      args.staff.staffId,
      args.input.openingFloatPaise,
      args.input.openingFloatPaise,
      args.input.notes ?? null,
      nowMs
    ),
    args.env.DB_CORE.prepare(
      `INSERT INTO cash_drawer_movements (
        id, shift_id, store_id, kind, amount_paise, reference_id, staff_id, created_at_ms
      ) VALUES (?, ?, ?, 'OPENING_FLOAT', ?, ?, ?, ?)`
    ).bind(
      moveId,
      shiftId,
      args.terminal.storeId,
      args.input.openingFloatPaise,
      shiftId,
      args.staff.staffId,
      nowMs
    )
  ]);

  const audit = await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "TERMINAL",
    actorId: args.terminal.terminalId,
    action: "POS_SHIFT_OPENED",
    entityType: "pos_shifts",
    entityId: shiftId,
    after: {
      storeId: args.terminal.storeId,
      staffId: args.staff.staffId,
      openingFloatPaise: args.input.openingFloatPaise
    },
    requestId: args.requestId,
    nowMs
  });

  const created = await findShiftByIdForTerminal(
    args.db,
    shiftId,
    args.terminal.terminalId
  );
  if (!created) {
    throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
  }
  return mapPosShiftDto(created, audit.entryHash);
}

export async function getCurrentPosShift(
  db: CoreDb,
  terminalId: string
): Promise<PosShiftDto> {
  const open = await findOpenShiftForTerminal(db, terminalId);
  if (!open) {
    throw new AppError(
      404,
      "NOT_FOUND",
      "No active POS shift is currently open on this terminal"
    );
  }
  return mapPosShiftDto(open, null);
}

export async function recordPosCashMovement(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly terminal: AuthenticatedTerminalContext;
  readonly staff: AuthenticatedStaffContext;
  readonly shiftId: string;
  readonly input: RecordCashMovementRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<PosCashMovementDto> {
  const nowMs = args.nowMs ?? Date.now();
  const shift = await findShiftByIdForTerminal(
    args.db,
    args.shiftId,
    args.terminal.terminalId
  );
  if (!shift || shift.status !== "OPEN") {
    throw new AppError(
      409,
      "SHIFT_CLOSED",
      "Cash drawer movements require an OPEN POS shift"
    );
  }

  const delta =
    args.input.kind === "PAID_IN"
      ? args.input.amountPaise
      : -args.input.amountPaise;
  if (shift.expectedClosingCashPaise + delta < 0) {
    throw new AppError(
      422,
      "UNPROCESSABLE_ENTITY",
      "Cash payout exceeds expected cash in drawer"
    );
  }

  const moveId = `cdm_${crypto.randomUUID()}`;
  const batchRes = await args.env.DB_CORE.batch([
    args.env.DB_CORE.prepare(
      `UPDATE pos_shifts
       SET expected_closing_cash_paise = expected_closing_cash_paise + ?
       WHERE id = ? AND terminal_id = ? AND status = 'OPEN' AND expected_closing_cash_paise + ? >= 0`
    ).bind(delta, shift.id, args.terminal.terminalId, delta),
    args.env.DB_CORE.prepare(
      `INSERT INTO cash_drawer_movements (
        id, shift_id, store_id, kind, amount_paise, reference_id, staff_id, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      moveId,
      shift.id,
      args.terminal.storeId,
      args.input.kind,
      args.input.amountPaise,
      args.input.referenceId ?? null,
      args.staff.staffId,
      nowMs
    )
  ]);

  if (batchRes[0]?.meta.changes !== 1) {
    throw new AppError(
      409,
      "SHIFT_CLOSED",
      "Shift is no longer open or drawer balance changed"
    );
  }

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "TERMINAL",
    actorId: args.terminal.terminalId,
    action: "POS_CASH_MOVEMENT",
    entityType: "cash_drawer_movements",
    entityId: moveId,
    after: {
      shiftId: shift.id,
      kind: args.input.kind,
      amountPaise: args.input.amountPaise,
      staffId: args.staff.staffId
    },
    requestId: args.requestId,
    nowMs
  });

  const saved = await findCashMovementById(args.db, moveId);
  if (!saved) {
    throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
  }
  return mapPosCashMovementDto(saved);
}

export async function closePosShift(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly terminal: AuthenticatedTerminalContext;
  readonly staff: AuthenticatedStaffContext;
  readonly shiftId: string;
  readonly input: ClosePosShiftRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<PosShiftDto> {
  const nowMs = args.nowMs ?? Date.now();
  const shift = await findShiftByIdForTerminal(
    args.db,
    args.shiftId,
    args.terminal.terminalId
  );
  if (!shift || shift.status !== "OPEN") {
    throw new AppError(
      409,
      "SHIFT_CLOSED",
      "POS shift is already closed or not found"
    );
  }

  const variancePaise =
    args.input.countedClosingCashPaise - shift.expectedClosingCashPaise;
  const moveId = `cdm_${crypto.randomUUID()}`;

  const batchRes = await args.env.DB_CORE.batch([
    args.env.DB_CORE.prepare(
      `UPDATE pos_shifts
       SET status = 'CLOSED', closed_by_staff_id = ?, counted_closing_cash_paise = ?,
           variance_paise = ?, notes = COALESCE(?, notes), closed_at_ms = ?
       WHERE id = ? AND terminal_id = ? AND status = 'OPEN'`
    ).bind(
      args.staff.staffId,
      args.input.countedClosingCashPaise,
      variancePaise,
      args.input.notes ?? null,
      nowMs,
      shift.id,
      args.terminal.terminalId
    ),
    args.env.DB_CORE.prepare(
      `INSERT INTO cash_drawer_movements (
        id, shift_id, store_id, kind, amount_paise, reference_id, staff_id, created_at_ms
      ) VALUES (?, ?, ?, 'CLOSING_COUNT', ?, ?, ?, ?)`
    ).bind(
      moveId,
      shift.id,
      args.terminal.storeId,
      args.input.countedClosingCashPaise,
      shift.id,
      args.staff.staffId,
      nowMs
    )
  ]);

  if (batchRes[0]?.meta.changes !== 1) {
    throw new AppError(409, "SHIFT_CLOSED", "POS shift could not be closed");
  }

  const audit = await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "TERMINAL",
    actorId: args.terminal.terminalId,
    action: "POS_SHIFT_CLOSED",
    entityType: "pos_shifts",
    entityId: shift.id,
    before: { expectedClosingCashPaise: shift.expectedClosingCashPaise },
    after: {
      countedClosingCashPaise: args.input.countedClosingCashPaise,
      variancePaise,
      closedByStaffId: args.staff.staffId
    },
    requestId: args.requestId,
    nowMs
  });

  const closed = await findShiftByIdForTerminal(
    args.db,
    shift.id,
    args.terminal.terminalId
  );
  if (!closed) {
    throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
  }
  return mapPosShiftDto(closed, audit.entryHash);
}

// ---------- Barcode [tag] / SKU Scan ----------

export async function scanPosBarcode(args: {
  readonly db: CoreDb;
  readonly terminal: AuthenticatedTerminalContext;
  readonly code: string;
  readonly nowMs?: number;
}): Promise<PosScanResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const normalizedCode = args.code.trim();
  const snapshot =
    (await getActiveRateSnapshot(args.db, nowMs)) ??
    (await getLatestRateSnapshot(args.db));
  if (!snapshot) {
    throw new AppError(
      503,
      "SERVICE_UNAVAILABLE",
      "Silver bullion rate snapshot is not initialised"
    );
  }

  const piece = await findPieceByBarcodeTag(args.db, normalizedCode);
  if (piece) {
    if (
      piece.storeId !== args.terminal.storeId ||
      piece.status !== "available" ||
      piece.productStatus !== "ACTIVE" ||
      piece.variantActive !== 1
    ) {
      throw new AppError(
        409,
        "PIECE_UNAVAILABLE",
        "Scanned silver piece is unavailable at this store"
      );
    }

    const sched = await getTaxSchedule(args.db, piece.hsnCode, nowMs);
    const ratePerGramPaise =
      piece.purity === "999"
        ? snapshot.silver999PaisePerGram
        : piece.purity === "990"
          ? snapshot.silver990PaisePerGram
          : snapshot.silver925PaisePerGram;

    const unitPricePaise = computeIndicativeUnitPricePaise({
      netWeightMg: piece.netWeightMg,
      ratePerGramPaise,
      makingChargeMode: piece.makingChargeMode,
      makingChargeValue: piece.makingChargeValue,
      makingChargeOverridePaise: piece.makingChargeOverridePaise,
      stoneChargePaise: piece.stoneChargePaise,
      gstTotalBps: sched?.igstBps ?? 300
    });

    return {
      kind: "TAGGED_PIECE",
      productId: piece.productId,
      productTitle: piece.productTitle,
      variantId: piece.variantId,
      variantTitle: piece.variantTitle,
      skuCode: piece.skuCode,
      purity: piece.purity,
      hsnCode: piece.hsnCode,
      pieceId: piece.pieceId,
      barcodeTag: piece.barcodeTag,
      huidCode: piece.huidCode ?? null,
      weight: {
        grossMg: piece.grossWeightMg,
        lessMg: piece.lessWeightMg,
        netMg: piece.netWeightMg
      },
      availableQty: 1,
      indicativeUnitPrice: toMoney(unitPricePaise),
      rateSnapshotId: snapshot.id
    };
  }

  const variant = await findVariantBySkuCode(args.db, normalizedCode);
  if (!variant || variant.productStatus !== "ACTIVE" || variant.variantActive !== 1) {
    throw new AppError(404, "NOT_FOUND", "Scanned tag or SKU not found");
  }

  const balance = await findStoreInventoryBalance(
    args.db,
    variant.variantId,
    args.terminal.storeId
  );
  const sched = await getTaxSchedule(args.db, variant.hsnCode, nowMs);
  const ratePerGramPaise =
    variant.purity === "999"
      ? snapshot.silver999PaisePerGram
      : variant.purity === "990"
        ? snapshot.silver990PaisePerGram
        : snapshot.silver925PaisePerGram;

  const unitPricePaise = computeIndicativeUnitPricePaise({
    netWeightMg: variant.netWeightMg,
    ratePerGramPaise,
    makingChargeMode: variant.makingChargeMode,
    makingChargeValue: variant.makingChargeValue,
    makingChargeOverridePaise: variant.makingChargeOverridePaise,
    stoneChargePaise: variant.stoneChargePaise,
    gstTotalBps: sched?.igstBps ?? 300
  });

  return {
    kind: "SKU_VARIANT",
    productId: variant.productId,
    productTitle: variant.productTitle,
    variantId: variant.variantId,
    variantTitle: variant.variantTitle,
    skuCode: variant.skuCode,
    purity: variant.purity,
    hsnCode: variant.hsnCode,
    pieceId: null,
    barcodeTag: null,
    huidCode: null,
    weight: {
      grossMg: variant.grossWeightMg,
      lessMg: variant.lessWeightMg,
      netMg: variant.netWeightMg
    },
    availableQty: balance?.availableQty ?? 0,
    indicativeUnitPrice: toMoney(unitPricePaise),
    rateSnapshotId: snapshot.id
  };
}

// ---------- POS Final Billing (Section 269ST, Rule 114B, Split Tenders, Idempotency) ----------

async function releasePosVariantsBestEffort(
  env: WorkerBindings,
  variantIds: readonly string[],
  reservationId: string
): Promise<void> {
  for (const variantId of variantIds) {
    try {
      await releaseReservationForVariant(env, variantId, reservationId);
    } catch {
      // Ignore already released claims
    }
  }
}

export async function createPosBill(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly terminal: AuthenticatedTerminalContext;
  readonly staff: AuthenticatedStaffContext;
  readonly headerShiftId: string | null;
  readonly idempotencyKey: string;
  readonly input: CreatePosBillRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<{ statusCode: 201; body: PosBillResponse; replayed: boolean }> {
  const nowMs = args.nowMs ?? Date.now();

  const res = await executeIdempotent<PosBillResponse>({
    opsD1: args.env.DB_OPS_AUDIT,
    actorScope: `pos:${args.terminal.terminalId}`,
    idempotencyKey: args.idempotencyKey,
    route: "/v1/pos/bills",
    requestPayload: args.input,
    nowMs,
    handler: async () => {
      const shiftId = args.input.shiftId ?? args.headerShiftId;
      if (!shiftId) {
        throw new AppError(
          409,
          "SHIFT_CLOSED",
          "An OPEN POS shift is required before billing"
        );
      }

      const shift = await findShiftByIdForTerminal(
        args.db,
        shiftId,
        args.terminal.terminalId
      );
      if (!shift || shift.status !== "OPEN") {
        throw new AppError(
          409,
          "SHIFT_CLOSED",
          "Cannot finalize POS bill on a closed shift"
        );
      }

      const store = await findStoreById(args.db, args.terminal.storeId);
      if (!store || store.isActive !== 1 || store.isPosEnabled !== 1) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "POS billing is disabled for this store"
        );
      }

      const config = await getComplianceConfig(args.db);
      if (!config) {
        throw new AppError(
          503,
          "SERVICE_UNAVAILABLE",
          "Compliance configuration is not initialised"
        );
      }

      const snapshot = args.input.rateSnapshotId
        ? await getRateSnapshotById(args.db, args.input.rateSnapshotId)
        : await getActiveRateSnapshot(args.db, nowMs);
      if (
        !snapshot ||
        snapshot.effectiveFromMs > nowMs ||
        snapshot.validUntilMs <= nowMs
      ) {
        throw new AppError(
          409,
          "RATE_SNAPSHOT_EXPIRED",
          "Silver bullion rate snapshot has expired; refresh POS pricing"
        );
      }

      // Resolve items at this terminal's physical store
      const resolvedLines: ResolvedPosLine[] = [];
      const engineLines: EngineLineInput[] = [];
      const seenPieceIds = new Set<string>();
      const skuTotals = new Map<string, number>();

      for (const item of args.input.items) {
        if (item.barcodeTag) {
          if (item.quantity !== 1) {
            throw new AppError(
              422,
              "UNPROCESSABLE_ENTITY",
              "Barcoded silver pieces must have quantity 1"
            );
          }
          const piece = await findPieceByBarcodeTag(args.db, item.barcodeTag);
          if (
            !piece ||
            piece.storeId !== store.id ||
            piece.status !== "available" ||
            piece.productStatus !== "ACTIVE" ||
            piece.variantActive !== 1
          ) {
            throw new AppError(
              409,
              "PIECE_UNAVAILABLE",
              "Tagged piece is unavailable at this store"
            );
          }
          if (seenPieceIds.has(piece.pieceId)) {
            throw new AppError(
              422,
              "UNPROCESSABLE_ENTITY",
              "Duplicate barcodeTag in bill items"
            );
          }
          seenPieceIds.add(piece.pieceId);
          resolvedLines.push({
            productId: piece.productId,
            variantId: piece.variantId,
            skuCode: piece.skuCode,
            pieceId: piece.pieceId,
            barcodeTag: piece.barcodeTag,
            huidCode: piece.huidCode ?? null,
            title: piece.productTitle,
            hsnCode: piece.hsnCode,
            purity: piece.purity,
            inventoryMode: "TAGGED_PIECE",
            quantity: 1,
            grossWeightMg: piece.grossWeightMg,
            lessWeightMg: piece.lessWeightMg,
            netWeightMg: piece.netWeightMg
          });
          engineLines.push({
            variantId: piece.variantId,
            title: piece.productTitle,
            purity: piece.purity,
            hsnCode: piece.hsnCode,
            quantity: 1,
            grossWeightMg: piece.grossWeightMg,
            lessWeightMg: piece.lessWeightMg,
            netWeightMg: piece.netWeightMg,
            makingChargeMode: piece.makingChargeMode,
            makingChargeValue: piece.makingChargeValue,
            makingChargeOverridePaise: piece.makingChargeOverridePaise,
            stoneChargePaise: piece.stoneChargePaise
          });
        } else if (item.variantId) {
          const variant = await findVariantWithProductById(
            args.db,
            item.variantId
          );
          if (
            !variant ||
            variant.productStatus !== "ACTIVE" ||
            variant.variantActive !== 1 ||
            variant.inventoryMode !== "SKU_QUANTITY"
          ) {
            throw new AppError(
              422,
              "UNPROCESSABLE_ENTITY",
              "SKU variant is invalid or requires barcodeTag scan"
            );
          }
          const newTotal = (skuTotals.get(variant.variantId) ?? 0) + item.quantity;
          skuTotals.set(variant.variantId, newTotal);
          const balance = await findStoreInventoryBalance(
            args.db,
            variant.variantId,
            store.id
          );
          if (!balance || balance.availableQty < newTotal) {
            throw new AppError(
              409,
              "PIECE_UNAVAILABLE",
              "Insufficient store stock for SKU variant"
            );
          }

          resolvedLines.push({
            productId: variant.productId,
            variantId: variant.variantId,
            skuCode: variant.skuCode,
            pieceId: null,
            barcodeTag: null,
            huidCode: null,
            title: variant.productTitle,
            hsnCode: variant.hsnCode,
            purity: variant.purity,
            inventoryMode: "SKU_QUANTITY",
            quantity: item.quantity,
            grossWeightMg: variant.grossWeightMg,
            lessWeightMg: variant.lessWeightMg,
            netWeightMg: variant.netWeightMg
          });
          engineLines.push({
            variantId: variant.variantId,
            title: variant.productTitle,
            purity: variant.purity,
            hsnCode: variant.hsnCode,
            quantity: item.quantity,
            grossWeightMg: variant.grossWeightMg,
            lessWeightMg: variant.lessWeightMg,
            netWeightMg: variant.netWeightMg,
            makingChargeMode: variant.makingChargeMode,
            makingChargeValue: variant.makingChargeValue,
            makingChargeOverridePaise: variant.makingChargeOverridePaise,
            stoneChargePaise: variant.stoneChargePaise
          });
        }
      }

      const hsnCodes = [...new Set(resolvedLines.map((l) => l.hsnCode))];
      const taxByHsn = new Map<string, TaxRateBps>();
      for (const hsn of hsnCodes) {
        const sched = await getTaxSchedule(args.db, hsn, nowMs);
        if (!sched) {
          throw new AppError(
            503,
            "SERVICE_UNAVAILABLE",
            "Tax schedule is not configured for item"
          );
        }
        taxByHsn.set(hsn, {
          cgstBps: sched.cgstBps,
          sgstBps: sched.sgstBps,
          igstBps: sched.igstBps
        });
      }

      let promotionInput: PromotionInput | null = null;
      if (args.input.couponCode) {
        const promo = await getPromotionByCode(
          args.db,
          args.input.couponCode.trim().toUpperCase()
        );
        if (
          !promo ||
          promo.isActive !== 1 ||
          nowMs < promo.startsAtMs ||
          (promo.endsAtMs !== null && nowMs >= promo.endsAtMs) ||
          (promo.usageLimitTotal !== null &&
            promo.usageCount >= promo.usageLimitTotal)
        ) {
          throw new AppError(
            422,
            "UNPROCESSABLE_ENTITY",
            "Promotion coupon is invalid or expired"
          );
        }
        promotionInput = {
          code: promo.code,
          discountKind: promo.discountKind,
          discountValue: promo.discountValue,
          minOrderPaise: promo.minOrderPaise,
          maxDiscountPaise: promo.maxDiscountPaise
        };
      }

      const engineResult = computeQuote({
        lines: engineLines,
        ratePerGramByPurity: {
          "999": snapshot.silver999PaisePerGram,
          "990": snapshot.silver990PaisePerGram,
          "925": snapshot.silver925PaisePerGram
        },
        taxByHsn,
        isInterState: false, // Walk-in in-store POS supply is intra-state (CGST + SGST)
        promotion: promotionInput,
        panThresholdPaise: config.panThresholdPaise,
        maxCashTenderPaise: config.maxCashTenderPaise
      });

      // 1. Section 269ST Compliance: Cash tender >= ₹2,00,000 is prohibited!
      const totalCashTenderPaise = args.input.tenders
        .filter((t) => t.method === "POS_CASH")
        .reduce((sum, t) => sum + t.amountPaise, 0);

      if (totalCashTenderPaise > config.maxCashTenderPaise) {
        throw new AppError(
          422,
          "CASH_LIMIT_EXCEEDED",
          "Indian Income Tax Section 269ST prohibits cash receipts >= ₹2,00,000; use split Card/UPI tender"
        );
      }

      // 2. Tender total must equal grandTotalPaise down to exact paisa
      const totalTenderPaise = args.input.tenders.reduce(
        (sum, t) => sum + t.amountPaise,
        0
      );
      if (totalTenderPaise !== engineResult.grandTotalPaise) {
        throw new AppError(
          422,
          "UNPROCESSABLE_ENTITY",
          `Tender total (${String(totalTenderPaise)}) must equal bill total (${String(engineResult.grandTotalPaise)})`
        );
      }

      // 3. Rule 114B KYC PAN Gate: >= ₹2,00,000 requires Customer PAN
      const customerRow = args.input.customerId
        ? await findCustomerById(args.db, args.input.customerId)
        : undefined;
      if (args.input.customerId && !customerRow) {
        throw new AppError(404, "NOT_FOUND", "Customer not found");
      }

      const keyring = await loadKeyring(args.env.KEYRING_JSON);
      let plainPan: string | null = args.input.kycPan?.trim().toUpperCase() || null;
      if (!plainPan && customerRow?.panEnc) {
        const { decryptPii } = await import("../../lib/crypto-keyring");
        plainPan = await decryptPii(
          keyring,
          customerRow.panEnc,
          `customer:${customerRow.id}:pan`
        );
      }

      if (engineResult.kycPanRequired && !plainPan) {
        throw new AppError(
          422,
          "KYC_PAN_REQUIRED",
          "Indian Income Tax Rule 114B requires Customer PAN for bills >= ₹2,00,000"
        );
      }

      // 4. Atomic InventoryGateDO Reserve + Immediate Consume
      const reservationId = `posres_${crypto.randomUUID()}`;
      const orderId = `ord_${crypto.randomUUID()}`;
      const reservedVariants: string[] = [];

      try {
        for (const line of resolvedLines) {
          if (line.pieceId) {
            const r = await reserveTaggedPiece(args.env, {
              pieceId: line.pieceId,
              ownerRef: orderId,
              reservationId,
              nowMs
            });
            if (!reservedVariants.includes(r.variantId)) {
              reservedVariants.push(r.variantId);
            }
          }
        }
        for (const [variantId, qty] of skuTotals.entries()) {
          await reserveSkuQuantity(args.env, {
            variantId,
            storeId: store.id,
            qty,
            ownerRef: orderId,
            reservationId,
            nowMs
          });
          if (!reservedVariants.includes(variantId)) {
            reservedVariants.push(variantId);
          }
        }
        for (const variantId of reservedVariants) {
          await consumeReservationForVariant(
            args.env,
            variantId,
            reservationId,
            orderId
          );
        }
      } catch (err) {
        await releasePosVariantsBestEffort(
          args.env,
          reservedVariants,
          reservationId
        );
        throw err;
      }

      // 5. Gap-free GST Invoice Sequence & WORM R2 Packets
      const allocation = await allocateGstDocumentNumber(args.env, {
        kind: "INVOICE",
        gstin: store.gstin,
        idempotencyRef: `pos:${args.terminal.terminalId}:${args.idempotencyKey}`,
        nowMs
      });
      const gstInvoiceNumber = allocation.documentNumber;
      const orderNumber = `ORD-${toArchiveSafeName(gstInvoiceNumber)}`;
      const orderPanEnc = plainPan
        ? await encryptPii(keyring, plainPan, `order:${orderId}:pan`)
        : null;
      const maskedKycPan = plainPan ? maskPan(plainPan) : null;
      const adjustments = buildAdjustments(
        engineResult,
        false,
        promotionInput?.code ?? null
      );

      const packet: CanonicalInvoicePacket = {
        schemaVersion: 1,
        documentType: "TAX_INVOICE",
        documentNumber: gstInvoiceNumber,
        fiscalYear: allocation.fiscalYear,
        issuedAtMs: nowMs,
        originalInvoiceNumber: null,
        seller: {
          legalName: "Chandi Heritage Silver Pvt Ltd",
          gstin: store.gstin,
          stateCode: store.stateCode
        },
        buyer: {
          gstin: args.input.buyerGstin ?? null,
          stateCode: store.stateCode,
          panEncRef: orderPanEnc
        },
        rateSnapshotId: snapshot.id,
        isInterState: false,
        lines: resolvedLines.map((line, i) => {
          const r = engineResult.lines[i]!;
          return {
            title: line.title,
            hsnCode: line.hsnCode,
            purity: line.purity,
            quantity: line.quantity,
            grossMg: line.grossWeightMg,
            lessMg: line.lessWeightMg,
            netMg: line.netWeightMg,
            ratePerGramPaise: r.ratePerGramPaise,
            metalBasePaise: r.metalBasePaise,
            makingChargePaise: r.makingChargePaise,
            stoneChargePaise: r.stoneChargePaise,
            discountPaise: r.allocatedDiscountPaise,
            taxablePaise: r.taxablePaise,
            cgstBps: r.appliedCgstBps,
            sgstBps: r.appliedSgstBps,
            igstBps: r.appliedIgstBps,
            taxPaise: r.taxPaise,
            lineTotalPaise: r.lineTotalPaise,
            barcodeTags: line.barcodeTag ? [line.barcodeTag] : [],
            huidCodes: line.huidCode ? [line.huidCode] : []
          };
        }),
        totals: {
          subtotalPaise: engineResult.subtotalPaise,
          discountPaise: engineResult.discountTotalPaise,
          cgstPaise: engineResult.cgstTotalPaise,
          sgstPaise: engineResult.sgstTotalPaise,
          igstPaise: engineResult.igstTotalPaise,
          grandTotalPaise: engineResult.grandTotalPaise
        },
        payment: {
          method: args.input.tenders.map((t) => t.method).join("+"),
          gatewayReference:
            args.input.tenders.find((t) => t.gatewayReference)?.gatewayReference ??
            null
        }
      };

      const invoiceArchive = await writeInvoicePacket(args.env, packet);

      const purityCertificateKeys: string[] = [];
      for (const line of resolvedLines) {
        if (!line.pieceId || !line.barcodeTag) continue;
        const hm = await findHallmarkByPieceId(args.db, line.pieceId);
        const certNo = buildPurityCertificateNumber(
          gstInvoiceNumber,
          line.barcodeTag
        );
        const cert: PurityCertificate = {
          schemaVersion: 1,
          certificateNumber: certNo,
          invoiceNumber: gstInvoiceNumber,
          issuedAtMs: nowMs,
          sellerGstin: store.gstin,
          productTitle: line.title,
          barcodeTag: line.barcodeTag,
          purity: line.purity,
          grossMg: line.grossWeightMg,
          lessMg: line.lessWeightMg,
          netMg: line.netWeightMg,
          hallmark: hm
            ? {
                huidCode: hm.huidCode,
                assayCentreName: hm.bisAssayCentreName,
                licenceNo: hm.bisLicenceNo,
                certifiedPurity: hm.certifiedPurity,
                hallmarkedAtMs: hm.hallmarkedAtMs
              }
            : null
        };
        const written = await writePurityCertificate(
          args.env,
          allocation.fiscalYear,
          cert
        );
        purityCertificateKeys.push(written.r2Key);
      }

      // 6. Single Atomic DB_CORE.batch: Order + Lines + Split Tenders + Cash Drawer
      const statements: D1PreparedStatement[] = [
        args.env.DB_CORE.prepare(
          `INSERT INTO orders (
            id, order_number, channel, customer_id, store_id,
            pos_shift_id, pos_terminal_id, staff_id, rate_snapshot_id,
            gst_invoice_number, fiscal_year, seller_gstin, buyer_gstin,
            kyc_pan_enc, place_of_supply_state_code, is_inter_state,
            subtotal_paise, discount_total_paise, shipping_fee_paise,
            cgst_total_paise, sgst_total_paise, igst_total_paise, grand_total_paise,
            payment_status, fulfillment_status, archive_vault_r2_key, archive_sha256,
            adjustments_json, shipping_address_enc, created_at_ms, updated_at_ms
          ) VALUES (?, ?, 'POS', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, 0, ?, 'PAID', 'POS_HANDOVER', ?, ?, ?, NULL, ?, ?)`
        ).bind(
          orderId,
          orderNumber,
          args.input.customerId ?? null,
          store.id,
          shift.id,
          args.terminal.terminalId,
          args.staff.staffId,
          snapshot.id,
          gstInvoiceNumber,
          allocation.fiscalYear,
          store.gstin,
          args.input.buyerGstin ?? null,
          orderPanEnc,
          store.stateCode,
          engineResult.subtotalPaise,
          engineResult.discountTotalPaise,
          engineResult.cgstTotalPaise,
          engineResult.sgstTotalPaise,
          engineResult.grandTotalPaise,
          invoiceArchive.r2Key,
          invoiceArchive.sha256,
          JSON.stringify(adjustments),
          nowMs,
          nowMs
        )
      ];

      for (let i = 0; i < resolvedLines.length; i++) {
        const line = resolvedLines[i]!;
        const r = engineResult.lines[i]!;
        statements.push(
          args.env.DB_CORE.prepare(
            `INSERT INTO order_lines (
              id, order_id, product_id, variant_id, piece_id,
              barcode_tag, huid_code, title_snapshot, hsn_code, purity,
              quantity, unit_gross_weight_mg, unit_less_weight_mg, unit_net_weight_mg,
              applied_rate_per_gram_paise, metal_base_paise, making_charge_paise,
              stone_charge_paise, allocated_discount_paise, taxable_amount_paise,
              applied_cgst_bps, applied_sgst_bps, applied_igst_bps,
              tax_amount_paise, line_total_paise, refunded_qty, created_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
          ).bind(
            `ol_${crypto.randomUUID()}`,
            orderId,
            line.productId,
            line.variantId,
            line.pieceId,
            line.barcodeTag,
            line.huidCode,
            line.title,
            line.hsnCode,
            line.purity,
            line.quantity,
            line.grossWeightMg,
            line.lessWeightMg,
            line.netWeightMg,
            r.ratePerGramPaise,
            r.metalBasePaise,
            r.makingChargePaise,
            r.stoneChargePaise,
            r.allocatedDiscountPaise,
            r.taxablePaise,
            r.appliedCgstBps,
            r.appliedSgstBps,
            r.appliedIgstBps,
            r.taxPaise,
            r.lineTotalPaise,
            nowMs
          )
        );
      }

      for (const tender of args.input.tenders) {
        statements.push(
          args.env.DB_CORE.prepare(
            `INSERT INTO payment_transactions (
              id, order_id, method, amount_paise, gateway_order_id,
              gateway_payment_id, status, captured_at_ms, created_at_ms
            ) VALUES (?, ?, ?, ?, NULL, ?, 'CAPTURED', ?, ?)`
          ).bind(
            `pay_${crypto.randomUUID()}`,
            orderId,
            tender.method,
            tender.amountPaise,
            tender.gatewayReference?.trim() || null,
            nowMs,
            nowMs
          )
        );
      }

      if (totalCashTenderPaise > 0) {
        statements.push(
          args.env.DB_CORE.prepare(
            `UPDATE pos_shifts
             SET expected_closing_cash_paise = expected_closing_cash_paise + ?
             WHERE id = ? AND terminal_id = ? AND status = 'OPEN'`
          ).bind(totalCashTenderPaise, shift.id, args.terminal.terminalId),
          args.env.DB_CORE.prepare(
            `INSERT INTO cash_drawer_movements (
              id, shift_id, store_id, kind, amount_paise, reference_id, staff_id, created_at_ms
            ) VALUES (?, ?, ?, 'CASH_SALE', ?, ?, ?, ?)`
          ).bind(
            `cdm_${crypto.randomUUID()}`,
            shift.id,
            store.id,
            totalCashTenderPaise,
            orderId,
            args.staff.staffId,
            nowMs
          )
        );
      }

      if (engineResult.promotionApplied && promotionInput) {
        statements.push(
          args.env.DB_CORE.prepare(
            "UPDATE promotions SET usage_count = usage_count + 1, updated_at_ms = ? WHERE code = ?"
          ).bind(nowMs, promotionInput.code)
        );
      }

      await args.env.DB_CORE.batch(statements);

      await commitGstDocumentNumber(args.env, {
        kind: "INVOICE",
        gstin: store.gstin,
        fiscalYear: allocation.fiscalYear,
        sequence: allocation.sequence,
        orderRef: orderId
      });

      await appendAuditLog(args.env.DB_OPS_AUDIT, {
        actorType: "TERMINAL",
        actorId: args.terminal.terminalId,
        action: "POS_BILL_FINALIZED",
        entityType: "orders",
        entityId: orderId,
        after: {
          orderNumber,
          gstInvoiceNumber,
          shiftId: shift.id,
          staffId: args.staff.staffId,
          grandTotalPaise: engineResult.grandTotalPaise,
          totalCashTenderPaise,
          maskedKycPan
        },
        requestId: args.requestId,
        nowMs
      });

      const cashierName =
        (await findStaffNameById(args.db, args.staff.staffId)) ??
        args.staff.staffId;

      const receipt = buildPosThermalReceipt({
        storeName: store.name,
        storeCode: store.code,
        storeGstin: store.gstin,
        terminalCode: args.terminal.terminalCode,
        shiftId: shift.id,
        cashierName,
        issuedAtMs: nowMs,
        orderNumber,
        gstInvoiceNumber,
        maskedKycPan,
        buyerGstin: args.input.buyerGstin ?? null,
        resolvedLines,
        engineResult,
        adjustments,
        tenders: args.input.tenders,
        totalCashTenderPaise
      });

      return {
        status: 201,
        body: {
          orderId,
          orderNumber,
          gstInvoiceNumber,
          archiveVaultR2Key: invoiceArchive.r2Key,
          archiveSha256: invoiceArchive.sha256,
          purityCertificateKeys,
          receipt
        }
      };
    }
  });

  return { statusCode: 201, body: res.body, replayed: res.replayed };
}
