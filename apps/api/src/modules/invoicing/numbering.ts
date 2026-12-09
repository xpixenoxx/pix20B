import { isValidGstin } from "@silver/domain";

export type GstDocumentKind = "INVOICE" | "CREDIT_NOTE";

const PREFIX_BY_KIND: Readonly<Record<GstDocumentKind, string>> = {
  INVOICE: "INV",
  CREDIT_NOTE: "CN"
};

export const MAX_DOCUMENT_SEQUENCE = 999_999;

/**
 * Formats a GST document number within the statutory 16-character limit (Rule 46),
 * e.g. `INV29/26/000001` (GSTIN state 29, fiscal year starting 2026, sequence 1).
 * The state prefix keeps numbers unique across a business's per-state GSTINs.
 */
export function formatGstDocumentNumber(
  kind: GstDocumentKind,
  gstin: string,
  fiscalYear: string,
  sequence: number
): string {
  if (!isValidGstin(gstin)) {
    throw new RangeError("Invalid GSTIN for document numbering");
  }
  if (!/^\d{4}-\d{2}$/.test(fiscalYear)) {
    throw new RangeError("fiscalYear must look like 2026-27");
  }
  if (
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    sequence > MAX_DOCUMENT_SEQUENCE
  ) {
    throw new RangeError("Document sequence out of range");
  }
  const stateCode = gstin.slice(0, 2);
  const yearStart = fiscalYear.slice(2, 4);
  return `${PREFIX_BY_KIND[kind]}${stateCode}/${yearStart}/${String(sequence).padStart(6, "0")}`;
}

/** R2-safe object name (no slashes) for a GST document number. */
export function toArchiveSafeName(documentNumber: string): string {
  return documentNumber.replace(/[^A-Za-z0-9._-]/g, "-");
}
