import type { WorkerBindings } from "../../bindings";
import type {
  AllocationActionResult,
  AllocationResult,
  SeriesIntegrity
} from "../../durable-objects/invoice-sequence.do";
import { computeIndianFiscalYear } from "../../lib/audit-chain";
import { AppError } from "../../lib/errors";
import type { GstDocumentKind } from "./numbering";

type SequenceEnv = Pick<WorkerBindings, "INVOICE_SEQUENCE_DO">;

function stubFor(env: SequenceEnv, gstin: string, fiscalYear: string) {
  return env.INVOICE_SEQUENCE_DO.getByName(`${gstin}:${fiscalYear}`);
}

/**
 * Allocates the next gap-free GST document number for a GSTIN in the fiscal year of `nowMs`.
 * Passing the same `idempotencyRef` (e.g. checkout session id) always returns the same number.
 */
export async function allocateGstDocumentNumber(
  env: SequenceEnv,
  args: {
    readonly kind: GstDocumentKind;
    readonly gstin: string;
    readonly idempotencyRef: string;
    readonly nowMs?: number;
  }
): Promise<AllocationResult & { fiscalYear: string }> {
  const nowMs = args.nowMs ?? Date.now();
  const fiscalYear = computeIndianFiscalYear(nowMs);
  try {
    const result = await stubFor(env, args.gstin, fiscalYear).allocate({
      kind: args.kind,
      gstin: args.gstin,
      fiscalYear,
      idempotencyRef: args.idempotencyRef,
      nowMs
    });
    return { ...result, fiscalYear };
  } catch {
    throw new AppError(
      500,
      "INTERNAL_ERROR",
      "Unexpected error"
    );
  }
}

function assertActionOk(result: AllocationActionResult): string {
  if (!result.ok) {
    throw new AppError(409, "CONFLICT", result.message);
  }
  return result.documentNumber;
}

export async function commitGstDocumentNumber(
  env: SequenceEnv,
  args: {
    readonly kind: GstDocumentKind;
    readonly gstin: string;
    readonly fiscalYear: string;
    readonly sequence: number;
    readonly orderRef: string;
  }
): Promise<string> {
  const stub = stubFor(env, args.gstin, args.fiscalYear);
  return assertActionOk(await stub.commit(args.kind, args.sequence, args.orderRef));
}

export async function voidGstDocumentNumber(
  env: SequenceEnv,
  args: {
    readonly kind: GstDocumentKind;
    readonly gstin: string;
    readonly fiscalYear: string;
    readonly sequence: number;
    readonly reason: string;
  }
): Promise<string> {
  const stub = stubFor(env, args.gstin, args.fiscalYear);
  return assertActionOk(
    await stub.voidAllocation(args.kind, args.sequence, args.reason)
  );
}

export async function getGstSeriesIntegrity(
  env: SequenceEnv,
  args: {
    readonly kind: GstDocumentKind;
    readonly gstin: string;
    readonly fiscalYear: string;
  }
): Promise<SeriesIntegrity> {
  return stubFor(env, args.gstin, args.fiscalYear).getIntegrity(args.kind);
}
