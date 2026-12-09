import { z } from "zod";
import { sha256Hex } from "../../lib/audit-chain";
import { AppError } from "../../lib/errors";
import type { WorkerBindings } from "../../bindings";
import { toArchiveSafeName } from "./numbering";

const PuritySchema = z.enum(["925", "990", "999"]);
const MoneyPaiseSchema = z.number().int().nonnegative().safe();

export const InvoicePacketLineSchema = z.strictObject({
  title: z.string().min(1),
  hsnCode: z.string().min(1),
  purity: PuritySchema,
  quantity: z.number().int().min(1),
  grossMg: z.number().int().positive(),
  lessMg: z.number().int().nonnegative(),
  netMg: z.number().int().positive(),
  ratePerGramPaise: MoneyPaiseSchema,
  metalBasePaise: MoneyPaiseSchema,
  makingChargePaise: MoneyPaiseSchema,
  stoneChargePaise: MoneyPaiseSchema,
  discountPaise: MoneyPaiseSchema,
  taxablePaise: MoneyPaiseSchema,
  cgstBps: z.number().int().nonnegative(),
  sgstBps: z.number().int().nonnegative(),
  igstBps: z.number().int().nonnegative(),
  taxPaise: MoneyPaiseSchema,
  lineTotalPaise: MoneyPaiseSchema,
  barcodeTags: z.array(z.string()),
  huidCodes: z.array(z.string())
});

export const CanonicalInvoicePacketSchema = z.strictObject({
  schemaVersion: z.literal(1),
  documentType: z.enum(["TAX_INVOICE", "CREDIT_NOTE"]),
  documentNumber: z.string().min(1).max(16),
  fiscalYear: z.string().regex(/^\d{4}-\d{2}$/),
  issuedAtMs: z.number().int().positive(),
  originalInvoiceNumber: z.string().nullable(),
  seller: z.strictObject({
    legalName: z.string().min(1),
    gstin: z.string().min(15),
    stateCode: z.string().length(2)
  }),
  buyer: z.strictObject({
    gstin: z.string().nullable(),
    stateCode: z.string().length(2),
    /** kid-encrypted PAN reference (never plaintext). */
    panEncRef: z.string().nullable()
  }),
  rateSnapshotId: z.string().min(1),
  isInterState: z.boolean(),
  lines: z.array(InvoicePacketLineSchema).min(1),
  totals: z.strictObject({
    subtotalPaise: MoneyPaiseSchema,
    discountPaise: MoneyPaiseSchema,
    cgstPaise: MoneyPaiseSchema,
    sgstPaise: MoneyPaiseSchema,
    igstPaise: MoneyPaiseSchema,
    grandTotalPaise: MoneyPaiseSchema
  }),
  payment: z.strictObject({
    method: z.string().min(1),
    gatewayReference: z.string().nullable()
  })
});

export type CanonicalInvoicePacket = z.infer<typeof CanonicalInvoicePacketSchema>;

export const PurityCertificateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  certificateNumber: z.string().min(1),
  invoiceNumber: z.string().min(1),
  issuedAtMs: z.number().int().positive(),
  sellerGstin: z.string().min(15),
  productTitle: z.string().min(1),
  barcodeTag: z.string().min(1),
  purity: PuritySchema,
  grossMg: z.number().int().positive(),
  lessMg: z.number().int().nonnegative(),
  netMg: z.number().int().positive(),
  hallmark: z
    .strictObject({
      huidCode: z.string().min(1),
      assayCentreName: z.string().min(1),
      licenceNo: z.string().min(1),
      certifiedPurity: PuritySchema,
      hallmarkedAtMs: z.number().int().positive()
    })
    .nullable()
});

export type PurityCertificate = z.infer<typeof PurityCertificateSchema>;

type ArchiveEnv = Pick<WorkerBindings, "ARCHIVE_VAULT">;

export interface ArchiveWriteResult {
  readonly r2Key: string;
  readonly sha256: string;
  readonly bytes: number;
}

/** Deterministic JSON with recursively sorted keys so the SHA-256 digest is reproducible. */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalStringify(record[k])}`)
    .join(",")}}`;
}

export function invoiceArchiveKey(
  documentType: "TAX_INVOICE" | "CREDIT_NOTE",
  fiscalYear: string,
  documentNumber: string
): string {
  const folder = documentType === "TAX_INVOICE" ? "invoices" : "credit-notes";
  return `${folder}/fy-${fiscalYear}/${toArchiveSafeName(documentNumber)}.json`;
}

export function purityCertificateKey(
  fiscalYear: string,
  certificateNumber: string
): string {
  return `purity-certificates/fy-${fiscalYear}/${toArchiveSafeName(certificateNumber)}.json`;
}

/**
 * WORM-style write: `onlyIf: { etagDoesNotMatch: "*" }` makes R2 refuse to overwrite
 * an existing object, so a sealed document can never be silently replaced.
 */
async function putWormObject(
  env: ArchiveEnv,
  r2Key: string,
  json: string,
  customMetadata: Record<string, string>
): Promise<ArchiveWriteResult> {
  const digest = await sha256Hex(json);
  const stored = await env.ARCHIVE_VAULT.put(r2Key, json, {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    customMetadata: { ...customMetadata, sha256: digest }
  });
  if (stored === null) {
    throw new AppError(
      409,
      "CONFLICT",
      "Archive object already exists and is immutable (WORM)"
    );
  }
  return { r2Key, sha256: digest, bytes: json.length };
}

export async function writeInvoicePacket(
  env: ArchiveEnv,
  packet: CanonicalInvoicePacket
): Promise<ArchiveWriteResult> {
  const validated = CanonicalInvoicePacketSchema.parse(packet);
  const r2Key = invoiceArchiveKey(
    validated.documentType,
    validated.fiscalYear,
    validated.documentNumber
  );
  return putWormObject(env, r2Key, canonicalStringify(validated), {
    documentNumber: validated.documentNumber,
    documentType: validated.documentType
  });
}

export async function writePurityCertificate(
  env: ArchiveEnv,
  fiscalYear: string,
  certificate: PurityCertificate
): Promise<ArchiveWriteResult> {
  const validated = PurityCertificateSchema.parse(certificate);
  const r2Key = purityCertificateKey(fiscalYear, validated.certificateNumber);
  return putWormObject(env, r2Key, canonicalStringify(validated), {
    certificateNumber: validated.certificateNumber,
    invoiceNumber: validated.invoiceNumber
  });
}

export interface ArchiveVerification {
  readonly exists: boolean;
  readonly valid: boolean;
  readonly expectedSha256: string | null;
  readonly actualSha256: string | null;
}

/** Recomputes the SHA-256 of a vault object and compares it with the sealed digest. */
export async function verifyArchivedObject(
  env: ArchiveEnv,
  r2Key: string
): Promise<ArchiveVerification> {
  const object = await env.ARCHIVE_VAULT.get(r2Key);
  if (!object) {
    return { exists: false, valid: false, expectedSha256: null, actualSha256: null };
  }
  const body = await object.text();
  const actual = await sha256Hex(body);
  const expected = object.customMetadata?.["sha256"] ?? null;
  return {
    exists: true,
    valid: expected !== null && expected === actual,
    expectedSha256: expected,
    actualSha256: actual
  };
}
