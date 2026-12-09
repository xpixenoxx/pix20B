import type {
  PosCashMovementDto,
  PosShiftDto,
  PosTenderInput,
  PosThermalReceipt,
  PriceAdjustment
} from "@silver/api-contracts";
import type { SilverPurity } from "@silver/domain";
import type { EngineResult } from "../pricing/engine";
import { toMoney } from "../pricing/mapper";
import type { PosCashMovementRow, PosShiftRow } from "./repository";

export interface ResolvedPosLine {
  readonly productId: string;
  readonly variantId: string;
  readonly skuCode: string;
  readonly pieceId: string | null;
  readonly barcodeTag: string | null;
  readonly huidCode: string | null;
  readonly title: string;
  readonly hsnCode: string;
  readonly purity: SilverPurity;
  readonly inventoryMode: "TAGGED_PIECE" | "SKU_QUANTITY";
  readonly quantity: number;
  readonly grossWeightMg: number;
  readonly lessWeightMg: number;
  readonly netWeightMg: number;
}

export function mapPosShiftDto(
  row: PosShiftRow,
  auditEntryHash: string | null = null
): PosShiftDto {
  return {
    id: row.id,
    storeId: row.storeId,
    terminalId: row.terminalId,
    openedByStaffId: row.openedByStaffId,
    closedByStaffId: row.closedByStaffId,
    status: row.status,
    openingFloat: toMoney(row.openingFloatPaise),
    expectedClosingCash: toMoney(row.expectedClosingCashPaise),
    countedClosingCash:
      row.countedClosingCashPaise !== null
        ? toMoney(row.countedClosingCashPaise)
        : null,
    variance: row.variancePaise !== null ? toMoney(row.variancePaise) : null,
    notes: row.notes,
    openedAt: new Date(row.openedAtMs).toISOString(),
    closedAt:
      row.closedAtMs !== null ? new Date(row.closedAtMs).toISOString() : null,
    auditEntryHash
  };
}

export function mapPosCashMovementDto(
  row: PosCashMovementRow
): PosCashMovementDto {
  return {
    id: row.id,
    shiftId: row.shiftId,
    kind: row.kind,
    amount: toMoney(row.amountPaise),
    referenceId: row.referenceId,
    staffId: row.staffId,
    createdAt: new Date(row.createdAtMs).toISOString()
  };
}

export function buildPosThermalReceipt(args: {
  readonly storeName: string;
  readonly storeCode: string;
  readonly storeGstin: string;
  readonly terminalCode: string;
  readonly shiftId: string;
  readonly cashierName: string;
  readonly issuedAtMs: number;
  readonly orderNumber: string;
  readonly gstInvoiceNumber: string;
  readonly maskedKycPan: string | null;
  readonly buyerGstin: string | null;
  readonly resolvedLines: readonly ResolvedPosLine[];
  readonly engineResult: EngineResult;
  readonly adjustments: PriceAdjustment[];
  readonly tenders: readonly PosTenderInput[];
  readonly totalCashTenderPaise: number;
}): PosThermalReceipt {
  return {
    storeName: args.storeName,
    storeCode: args.storeCode,
    storeGstin: args.storeGstin,
    terminalCode: args.terminalCode,
    shiftId: args.shiftId,
    cashierName: args.cashierName,
    issuedAt: new Date(args.issuedAtMs).toISOString(),
    orderNumber: args.orderNumber,
    gstInvoiceNumber: args.gstInvoiceNumber,
    maskedKycPan: args.maskedKycPan,
    buyerGstin: args.buyerGstin,
    lines: args.resolvedLines.map((line, i) => {
      const r = args.engineResult.lines[i]!;
      return {
        title: line.title,
        skuOrTag: line.barcodeTag ?? line.skuCode,
        huidCode: line.huidCode,
        hsnCode: line.hsnCode,
        purity: line.purity,
        quantity: line.quantity,
        unitWeight: {
          grossMg: line.grossWeightMg,
          lessMg: line.lessWeightMg,
          netMg: line.netWeightMg
        },
        ratePerGram: toMoney(r.ratePerGramPaise),
        makingCharge: toMoney(r.makingChargePaise),
        stoneCharge: toMoney(r.stoneChargePaise),
        discount: toMoney(r.allocatedDiscountPaise),
        taxable: toMoney(r.taxablePaise),
        tax: toMoney(r.taxPaise),
        lineTotal: toMoney(r.lineTotalPaise)
      };
    }),
    adjustments: args.adjustments,
    subtotal: toMoney(args.engineResult.subtotalPaise),
    discountTotal: toMoney(args.engineResult.discountTotalPaise),
    cgstTotal: toMoney(args.engineResult.cgstTotalPaise),
    sgstTotal: toMoney(args.engineResult.sgstTotalPaise),
    igstTotal: toMoney(args.engineResult.igstTotalPaise),
    grandTotal: toMoney(args.engineResult.grandTotalPaise),
    tenders: args.tenders.map((t) => ({
      method: t.method,
      amount: toMoney(t.amountPaise),
      gatewayReference: t.gatewayReference?.trim() || null
    })),
    totalCashTender: toMoney(args.totalCashTenderPaise)
  };
}
