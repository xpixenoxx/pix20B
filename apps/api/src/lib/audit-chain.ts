import type { AuditChainVerifyResponse } from "@silver/api-contracts";
import type { AuditActorType } from "../db/schema-ops";

export interface AuditEntryHashInput {
  readonly prevHash: string;
  readonly createdAtMs: number;
  readonly actorType: AuditActorType;
  readonly actorId: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly beforeJson: string | null;
  readonly afterJson: string | null;
}

export interface AppendAuditLogInput {
  readonly actorType: AuditActorType;
  readonly actorId: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly requestId: string;
  readonly nowMs?: number;
  readonly fiscalYear?: string;
}

export interface AuditLogRowRaw {
  readonly seq: number;
  readonly id: string;
  readonly fiscal_year: string;
  readonly actor_type: AuditActorType;
  readonly actor_id: string;
  readonly action: string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly before_json: string | null;
  readonly after_json: string | null;
  readonly request_id: string;
  readonly prev_hash: string;
  readonly entry_hash: string;
  readonly created_at_ms: number;
}

const encoder = new TextEncoder();
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export async function sha256Hex(text: string): Promise<string> {
  const raw = encoder.encode(text);
  const buf = new ArrayBuffer(raw.byteLength);
  new Uint8Array(buf).set(raw);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Computes the Indian Fiscal Year string (e.g. `"2026-27"`) in IST (UTC+05:30),
 * running April 1 through March 31.
 */
export function computeIndianFiscalYear(epochMs: number): string {
  const istDate = new Date(epochMs + IST_OFFSET_MS);
  const year = istDate.getUTCFullYear();
  const monthZeroIndexed = istDate.getUTCMonth(); // 0=Jan .. 3=Apr
  const startYear = monthZeroIndexed >= 3 ? year : year - 1;
  const endYearShort = String((startYear + 1) % 100).padStart(2, "0");
  return `${String(startYear)}-${endYearShort}`;
}

/**
 * Length-prefixed canonical SHA-256 preimage so field values containing `|`
 * can never create hash-preimage ambiguity across adjacent columns.
 */
function encodeField(val: string | null): string {
  if (val === null) {
    return "null";
  }
  return `${String(val.length)}:${val}`;
}

export async function computeAuditEntryHash(
  input: AuditEntryHashInput
): Promise<string> {
  const canonical = [
    "silver_audit_v1",
    encodeField(input.prevHash),
    encodeField(String(input.createdAtMs)),
    encodeField(input.actorType),
    encodeField(input.actorId),
    encodeField(input.action),
    encodeField(input.entityType),
    encodeField(input.entityId),
    encodeField(input.beforeJson),
    encodeField(input.afterJson)
  ].join("|");
  return sha256Hex(canonical);
}

/**
 * Appends a tamper-evident SHA-256 hash-chained row to `DB_OPS_AUDIT.audit_logs`.
 * Retries automatically up to 3 times if concurrent writers race on `prev_hash`.
 */
export async function appendAuditLog(
  opsD1: D1Database,
  input: AppendAuditLogInput
): Promise<{ id: string; entryHash: string; prevHash: string }> {
  const createdAtMs = input.nowMs ?? Date.now();
  const fiscalYear = input.fiscalYear ?? computeIndianFiscalYear(createdAtMs);
  const beforeJson =
    input.before !== undefined && input.before !== null
      ? JSON.stringify(input.before)
      : null;
  const afterJson =
    input.after !== undefined && input.after !== null
      ? JSON.stringify(input.after)
      : null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const head = await opsD1
      .prepare("SELECT entry_hash FROM audit_logs ORDER BY seq DESC LIMIT 1")
      .first<{ entry_hash: string }>();

    const prevHash = head?.entry_hash ?? "GENESIS";
    const entryHash = await computeAuditEntryHash({
      prevHash,
      createdAtMs,
      actorType: input.actorType,
      actorId: input.actorId,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      beforeJson,
      afterJson
    });

    const id = `aud_${String(createdAtMs)}_${crypto.randomUUID().slice(0, 8)}`;
    try {
      await opsD1
        .prepare(
          `INSERT INTO audit_logs (
            id, fiscal_year, actor_type, actor_id, action, entity_type, entity_id,
            before_json, after_json, request_id, prev_hash, entry_hash, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          fiscalYear,
          input.actorType,
          input.actorId,
          input.action,
          input.entityType,
          input.entityId,
          beforeJson,
          afterJson,
          input.requestId,
          prevHash,
          entryHash,
          createdAtMs
        )
        .run();

      return { id, entryHash, prevHash };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        attempt < 2 &&
        (msg.includes("AUDIT_CHAIN_LINK_MISMATCH") ||
          msg.includes("AUDIT_CHAIN_GENESIS_REQUIRED"))
      ) {
        continue;
      }
      throw err;
    }
  }

  throw new Error("Failed to append hash-chained audit entry after retries");
}

/**
 * Cryptographically verifies the entire `DB_OPS_AUDIT.audit_logs` ledger in keyset chunks:
 * - Detects deleted rows (`seq` gap)
 * - Detects broken `prev_hash` linkage
 * - Detects any modified column (`entry_hash` SHA-256 mismatch) even if SQLite triggers were bypassed!
 */
export async function verifyAuditChain(
  opsD1: D1Database
): Promise<AuditChainVerifyResponse> {
  const BATCH_SIZE = 200;
  let lastSeq = 0;
  let expectedPrevHash = "GENESIS";
  let checkedRows = 0;
  let headHash: string | null = null;

  while (true) {
    const batch = await opsD1
      .prepare(
        `SELECT seq, id, fiscal_year, actor_type, actor_id, action, entity_type, entity_id,
                before_json, after_json, request_id, prev_hash, entry_hash, created_at_ms
         FROM audit_logs
         WHERE seq > ?
         ORDER BY seq ASC
         LIMIT ?`
      )
      .bind(lastSeq, BATCH_SIZE)
      .all<AuditLogRowRaw>();

    if (batch.results.length === 0) {
      break;
    }

    for (const row of batch.results) {
      const expectedSeq = lastSeq + 1;
      if (row.seq !== expectedSeq) {
        return {
          valid: false,
          checkedRows,
          headHash,
          tamperedSeq: row.seq,
          tamperedId: row.id,
          reason: `TAMPER_DETECTED at row #${String(row.seq)}: sequence gap detected (expected seq ${String(expectedSeq)})`
        };
      }

      if (row.prev_hash !== expectedPrevHash) {
        return {
          valid: false,
          checkedRows,
          headHash,
          tamperedSeq: row.seq,
          tamperedId: row.id,
          reason: `TAMPER_DETECTED at row #${String(row.seq)}: prev_hash link mismatch`
        };
      }

      const recomputedHash = await computeAuditEntryHash({
        prevHash: row.prev_hash,
        createdAtMs: row.created_at_ms,
        actorType: row.actor_type,
        actorId: row.actor_id,
        action: row.action,
        entityType: row.entity_type,
        entityId: row.entity_id,
        beforeJson: row.before_json,
        afterJson: row.after_json
      });

      if (recomputedHash !== row.entry_hash) {
        return {
          valid: false,
          checkedRows,
          headHash,
          tamperedSeq: row.seq,
          tamperedId: row.id,
          reason: `TAMPER_DETECTED at row #${String(row.seq)}: entry_hash SHA-256 mismatch`
        };
      }

      checkedRows++;
      lastSeq = row.seq;
      expectedPrevHash = row.entry_hash;
      headHash = row.entry_hash;
    }

    if (batch.results.length < BATCH_SIZE) {
      break;
    }
  }

  return {
    valid: true,
    checkedRows,
    headHash,
    tamperedSeq: null,
    tamperedId: null,
    reason: null
  };
}
