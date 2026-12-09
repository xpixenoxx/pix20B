import { DurableObject } from "cloudflare:workers";
import type { WorkerBindings } from "../bindings";
import {
  formatGstDocumentNumber,
  type GstDocumentKind
} from "../modules/invoicing/numbering";

export type AllocationState = "ALLOCATED" | "COMMITTED" | "VOIDED";

export interface AllocateDocumentInput {
  readonly kind: GstDocumentKind;
  readonly gstin: string;
  readonly fiscalYear: string;
  /** Stable caller reference (e.g. checkout session id) making retries idempotent. */
  readonly idempotencyRef: string;
  readonly nowMs?: number;
}

export interface AllocationResult {
  readonly kind: GstDocumentKind;
  readonly sequence: number;
  readonly documentNumber: string;
  readonly state: AllocationState;
  readonly replayed: boolean;
}

export type AllocationActionResult =
  | { readonly ok: true; readonly documentNumber: string; readonly state: AllocationState }
  | { readonly ok: false; readonly message: string };

export interface SeriesIntegrity {
  readonly kind: GstDocumentKind;
  readonly lastSequence: number;
  readonly total: number;
  readonly committed: number;
  readonly voided: number;
  readonly pending: number;
  readonly gaps: readonly number[];
}

interface AllocationRow {
  readonly kind: GstDocumentKind;
  readonly seq: number;
  readonly document_number: string;
  readonly state: AllocationState;
  [column: string]: SqlStorageValue;
}

/**
 * Gap-free GST invoice & credit-note numbering. One instance per GSTIN + fiscal year
 * (`getByName("<gstin>:<fy>")`); a new fiscal year automatically starts a fresh series at 1.
 * Counter increment and allocation record are written in a single synchronous transaction.
 */
export class InvoiceSequenceDO extends DurableObject<WorkerBindings> {
  constructor(ctx: DurableObjectState, env: WorkerBindings) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS series_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          gstin TEXT NOT NULL,
          fiscal_year TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS counters (
          kind TEXT PRIMARY KEY,
          last_seq INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS allocations (
          kind TEXT NOT NULL,
          seq INTEGER NOT NULL,
          document_number TEXT NOT NULL UNIQUE,
          idempotency_ref TEXT NOT NULL,
          state TEXT NOT NULL,
          order_ref TEXT,
          void_reason TEXT,
          allocated_at_ms INTEGER NOT NULL,
          closed_at_ms INTEGER,
          PRIMARY KEY (kind, seq)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS uq_alloc_ref
          ON allocations (kind, idempotency_ref);
      `);
    });
  }

  public ping(): string {
    return "invoice-sequence:ready";
  }

  public allocate(input: AllocateDocumentInput): AllocationResult {
    const nowMs = input.nowMs ?? Date.now();

    return this.ctx.storage.transactionSync(() => {
      const meta = this.ctx.storage.sql
        .exec<{ gstin: string; fiscal_year: string }>(
          "SELECT gstin, fiscal_year FROM series_meta WHERE id = 1"
        )
        .toArray()[0];

      if (meta) {
        if (meta.gstin !== input.gstin || meta.fiscal_year !== input.fiscalYear) {
          throw new Error("Series mismatch: wrong GSTIN or fiscal year for this sequence");
        }
      } else {
        this.ctx.storage.sql.exec(
          "INSERT INTO series_meta (id, gstin, fiscal_year) VALUES (1, ?, ?)",
          input.gstin,
          input.fiscalYear
        );
      }

      const existing = this.ctx.storage.sql
        .exec<AllocationRow>(
          "SELECT kind, seq, document_number, state FROM allocations WHERE kind = ? AND idempotency_ref = ?",
          input.kind,
          input.idempotencyRef
        )
        .toArray()[0];
      if (existing) {
        return {
          kind: input.kind,
          sequence: existing.seq,
          documentNumber: existing.document_number,
          state: existing.state,
          replayed: true
        };
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO counters (kind, last_seq) VALUES (?, 1)
         ON CONFLICT(kind) DO UPDATE SET last_seq = last_seq + 1`,
        input.kind
      );
      const seq =
        this.ctx.storage.sql
          .exec<{ last_seq: number }>(
            "SELECT last_seq FROM counters WHERE kind = ?",
            input.kind
          )
          .toArray()[0]?.last_seq ?? 0;

      const documentNumber = formatGstDocumentNumber(
        input.kind,
        input.gstin,
        input.fiscalYear,
        seq
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO allocations (
          kind, seq, document_number, idempotency_ref, state, allocated_at_ms
        ) VALUES (?, ?, ?, ?, 'ALLOCATED', ?)`,
        input.kind,
        seq,
        documentNumber,
        input.idempotencyRef,
        nowMs
      );

      return {
        kind: input.kind,
        sequence: seq,
        documentNumber,
        state: "ALLOCATED" as const,
        replayed: false
      };
    });
  }

  public commit(
    kind: GstDocumentKind,
    sequence: number,
    orderRef: string,
    nowMs: number = Date.now()
  ): AllocationActionResult {
    return this.transition(kind, sequence, "COMMITTED", nowMs, orderRef, null);
  }

  /**
   * A cancelled number is never deleted or reused; it stays in the series as VOIDED
   * with a recorded reason, keeping the numbering gap-free and auditable.
   */
  public voidAllocation(
    kind: GstDocumentKind,
    sequence: number,
    reason: string,
    nowMs: number = Date.now()
  ): AllocationActionResult {
    return this.transition(kind, sequence, "VOIDED", nowMs, null, reason);
  }

  public getIntegrity(kind: GstDocumentKind): SeriesIntegrity {
    const counter = this.ctx.storage.sql
      .exec<{ last_seq: number }>(
        "SELECT last_seq FROM counters WHERE kind = ?",
        kind
      )
      .toArray()[0];
    const lastSequence = counter?.last_seq ?? 0;

    const rows = this.ctx.storage.sql
      .exec<{ seq: number; state: AllocationState }>(
        "SELECT seq, state FROM allocations WHERE kind = ? ORDER BY seq ASC",
        kind
      )
      .toArray();

    const seen = new Set(rows.map((r) => r.seq));
    const gaps: number[] = [];
    for (let s = 1; s <= lastSequence; s++) {
      if (!seen.has(s)) {
        gaps.push(s);
      }
    }

    return {
      kind,
      lastSequence,
      total: rows.length,
      committed: rows.filter((r) => r.state === "COMMITTED").length,
      voided: rows.filter((r) => r.state === "VOIDED").length,
      pending: rows.filter((r) => r.state === "ALLOCATED").length,
      gaps
    };
  }

  private transition(
    kind: GstDocumentKind,
    sequence: number,
    target: "COMMITTED" | "VOIDED",
    nowMs: number,
    orderRef: string | null,
    voidReason: string | null
  ): AllocationActionResult {
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql
        .exec<AllocationRow>(
          "SELECT kind, seq, document_number, state FROM allocations WHERE kind = ? AND seq = ?",
          kind,
          sequence
        )
        .toArray()[0];

      if (!row) {
        return { ok: false as const, message: "Document number was never allocated" };
      }
      if (row.state === target) {
        return { ok: true as const, documentNumber: row.document_number, state: row.state };
      }
      if (row.state !== "ALLOCATED") {
        return {
          ok: false as const,
          message: `Document number is already ${row.state} and cannot become ${target}`
        };
      }

      this.ctx.storage.sql.exec(
        `UPDATE allocations
         SET state = ?, order_ref = ?, void_reason = ?, closed_at_ms = ?
         WHERE kind = ? AND seq = ?`,
        target,
        orderRef,
        voidReason,
        nowMs,
        kind,
        sequence
      );
      return { ok: true as const, documentNumber: row.document_number, state: target };
    });
  }
}
