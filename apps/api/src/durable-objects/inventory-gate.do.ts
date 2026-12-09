import { DurableObject } from "cloudflare:workers";
import type { WorkerBindings } from "../bindings";

/** Physical silver piece / SKU stock reservation window (Cashfree session expires earlier at 18 minutes). */
export const RESERVATION_TTL_MS = 20 * 60 * 1000;

export type ReservationFailureCode =
  | "PIECE_UNAVAILABLE"
  | "RESERVATION_NOT_FOUND"
  | "RESERVATION_EXPIRED";

export type ReserveResult =
  | {
      readonly ok: true;
      readonly reservationId: string;
      readonly expiresAtMs: number;
    }
  | {
      readonly ok: false;
      readonly code: ReservationFailureCode;
      readonly message: string;
    };

export type ReservationActionResult =
  | { readonly ok: true; readonly affectedItems: number }
  | {
      readonly ok: false;
      readonly code: ReservationFailureCode;
      readonly message: string;
    };

export interface ReservePieceInput {
  readonly reservationId: string;
  readonly pieceId: string;
  readonly ownerRef: string;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}

export interface ReserveSkuInput {
  readonly reservationId: string;
  readonly variantId: string;
  readonly storeId: string;
  readonly qty: number;
  readonly ownerRef: string;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}

interface ClaimRow {
  readonly reservation_id: string;
  readonly item_key: string;
  readonly kind: "PIECE" | "SKU";
  readonly variant_id: string;
  readonly store_id: string;
  readonly qty: number;
  readonly expires_at_ms: number;
  readonly state: "ACTIVE" | "RELEASING";
  [column: string]: SqlStorageValue;
}

function unavailable(message: string): ReserveResult {
  return { ok: false, code: "PIECE_UNAVAILABLE", message };
}

/**
 * Single-threaded reservation gate, one instance per product variant
 * (`env.INVENTORY_GATE_DO.getByName(variantId)`).
 *
 * Concurrency model: the claim row is written with synchronous SQLite BEFORE any await,
 * so concurrent callers can never both claim the same piece, even while D1 I/O is in flight.
 * D1 `RAISE(ABORT)` triggers + conditional UPDATEs remain the final database-level guard.
 */
export class InventoryGateDO extends DurableObject<WorkerBindings> {
  constructor(ctx: DurableObjectState, env: WorkerBindings) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS claims (
          reservation_id TEXT NOT NULL,
          item_key TEXT NOT NULL,
          kind TEXT NOT NULL,
          variant_id TEXT NOT NULL,
          store_id TEXT NOT NULL,
          qty INTEGER NOT NULL,
          owner_ref TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          state TEXT NOT NULL,
          PRIMARY KEY (reservation_id, item_key)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS uq_piece_claim
          ON claims (item_key) WHERE kind = 'PIECE';
        CREATE INDEX IF NOT EXISTS idx_claims_expiry
          ON claims (state, expires_at_ms);
      `);
    });
  }

  public ping(): string {
    return "inventory-gate:ready";
  }

  // ---------- Reserve ----------

  public async reservePiece(input: ReservePieceInput): Promise<ReserveResult> {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = input.ttlMs ?? RESERVATION_TTL_MS;
    const expiresAtMs = nowMs + ttlMs;

    await this.releaseExpired(nowMs);

    const piece = await this.env.DB_CORE.prepare(
      "SELECT id, variant_id, store_id, status FROM pieces WHERE id = ? LIMIT 1"
    )
      .bind(input.pieceId)
      .first<{
        id: string;
        variant_id: string;
        store_id: string;
        status: string;
      }>();

    if (!piece || piece.status !== "available") {
      return unavailable("Silver piece is no longer available");
    }

    // Synchronous atomic claim (no await between check and insert).
    try {
      this.ctx.storage.sql.exec(
        `INSERT INTO claims (
          reservation_id, item_key, kind, variant_id, store_id, qty,
          owner_ref, expires_at_ms, state
        ) VALUES (?, ?, 'PIECE', ?, ?, 1, ?, ?, 'ACTIVE')`,
        input.reservationId,
        piece.id,
        piece.variant_id,
        piece.store_id,
        input.ownerRef,
        expiresAtMs
      );
    } catch {
      return unavailable("Silver piece is already reserved by another buyer");
    }

    try {
      const results = await this.env.DB_CORE.batch([
        this.env.DB_CORE.prepare(
          `UPDATE pieces
           SET status = 'reserved', reservation_id = ?, reserved_until_ms = ?, updated_at_ms = ?
           WHERE id = ? AND status = 'available'`
        ).bind(input.reservationId, expiresAtMs, nowMs, piece.id),
        this.env.DB_CORE.prepare(
          `UPDATE inventory_balances
           SET available_qty = available_qty - 1, reserved_qty = reserved_qty + 1, updated_at_ms = ?
           WHERE variant_id = ? AND store_id = ?
             AND EXISTS (
               SELECT 1 FROM pieces
               WHERE id = ? AND reservation_id = ? AND status = 'reserved'
             )`
        ).bind(
          nowMs,
          piece.variant_id,
          piece.store_id,
          piece.id,
          input.reservationId
        )
      ]);

      if (results[0]?.meta.changes !== 1) {
        this.deleteClaim(input.reservationId, piece.id);
        return unavailable("Silver piece is no longer available");
      }
      if (results[1]?.meta.changes !== 1) {
        await this.env.DB_CORE.prepare(
          `UPDATE pieces
           SET status = 'available', reservation_id = NULL, reserved_until_ms = NULL, updated_at_ms = ?
           WHERE id = ? AND reservation_id = ? AND status = 'reserved'`
        )
          .bind(nowMs, piece.id, input.reservationId)
          .run();
        this.deleteClaim(input.reservationId, piece.id);
        return unavailable("Inventory balance is inconsistent for this piece");
      }
    } catch {
      this.deleteClaim(input.reservationId, piece.id);
      return unavailable("Silver piece could not be reserved");
    }

    await this.scheduleNextAlarm();
    return { ok: true, reservationId: input.reservationId, expiresAtMs };
  }

  public async reserveSku(input: ReserveSkuInput): Promise<ReserveResult> {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = input.ttlMs ?? RESERVATION_TTL_MS;
    const expiresAtMs = nowMs + ttlMs;

    if (!Number.isSafeInteger(input.qty) || input.qty < 1 || input.qty > 50) {
      return unavailable("Invalid reservation quantity");
    }

    await this.releaseExpired(nowMs);

    const itemKey = `SKU:${input.storeId}`;
    try {
      this.ctx.storage.sql.exec(
        `INSERT INTO claims (
          reservation_id, item_key, kind, variant_id, store_id, qty,
          owner_ref, expires_at_ms, state
        ) VALUES (?, ?, 'SKU', ?, ?, ?, ?, ?, 'ACTIVE')`,
        input.reservationId,
        itemKey,
        input.variantId,
        input.storeId,
        input.qty,
        input.ownerRef,
        expiresAtMs
      );
    } catch {
      return unavailable("This reservation already holds stock for the store");
    }

    try {
      const res = await this.env.DB_CORE.prepare(
        `UPDATE inventory_balances
         SET available_qty = available_qty - ?, reserved_qty = reserved_qty + ?, updated_at_ms = ?
         WHERE variant_id = ? AND store_id = ? AND available_qty >= ?`
      )
        .bind(
          input.qty,
          input.qty,
          nowMs,
          input.variantId,
          input.storeId,
          input.qty
        )
        .run();
      if (res.meta.changes !== 1) {
        this.deleteClaim(input.reservationId, itemKey);
        return unavailable("Insufficient stock available");
      }
    } catch {
      this.deleteClaim(input.reservationId, itemKey);
      return unavailable("Stock could not be reserved");
    }

    await this.scheduleNextAlarm();
    return { ok: true, reservationId: input.reservationId, expiresAtMs };
  }

  // ---------- Release / Consume ----------

  public async releaseReservation(
    reservationId: string
  ): Promise<ReservationActionResult> {
    const claims = this.markClaims(
      "SELECT * FROM claims WHERE reservation_id = ? AND state = 'ACTIVE'",
      reservationId
    );
    if (claims.length === 0) {
      return {
        ok: false,
        code: "RESERVATION_NOT_FOUND",
        message: "No active reservation found"
      };
    }
    await this.releaseClaims(claims, Date.now());
    await this.scheduleNextAlarm();
    return { ok: true, affectedItems: claims.length };
  }

  /** Converts an active reservation into a sale (called when payment is confirmed). */
  public async consumeReservation(
    reservationId: string,
    orderId: string,
    nowMs: number = Date.now()
  ): Promise<ReservationActionResult> {
    const rows = this.ctx.storage.sql
      .exec<ClaimRow>(
        "SELECT * FROM claims WHERE reservation_id = ? AND state = 'ACTIVE'",
        reservationId
      )
      .toArray();

    if (rows.length === 0) {
      return {
        ok: false,
        code: "RESERVATION_NOT_FOUND",
        message: "No active reservation found"
      };
    }
    if (rows.some((r) => r.expires_at_ms <= nowMs)) {
      return {
        ok: false,
        code: "RESERVATION_EXPIRED",
        message: "Reservation has expired"
      };
    }

    const statements: D1PreparedStatement[] = [];
    for (const row of rows) {
      if (row.kind === "PIECE") {
        statements.push(
          this.env.DB_CORE.prepare(
            `UPDATE inventory_balances
             SET reserved_qty = reserved_qty - 1, updated_at_ms = ?
             WHERE variant_id = ? AND store_id = ?
               AND EXISTS (
                 SELECT 1 FROM pieces
                 WHERE id = ? AND reservation_id = ? AND status = 'reserved'
               )`
          ).bind(nowMs, row.variant_id, row.store_id, row.item_key, reservationId),
          this.env.DB_CORE.prepare(
            `UPDATE pieces
             SET status = 'sold', sold_order_id = ?, reservation_id = NULL,
                 reserved_until_ms = NULL, updated_at_ms = ?
             WHERE id = ? AND reservation_id = ? AND status = 'reserved'`
          ).bind(orderId, nowMs, row.item_key, reservationId)
        );
      } else {
        statements.push(
          this.env.DB_CORE.prepare(
            `UPDATE inventory_balances
             SET reserved_qty = reserved_qty - ?, updated_at_ms = ?
             WHERE variant_id = ? AND store_id = ? AND reserved_qty >= ?`
          ).bind(row.qty, nowMs, row.variant_id, row.store_id, row.qty)
        );
      }
    }

    const results = await this.env.DB_CORE.batch(statements);
    if (results.some((r) => r.meta.changes !== 1)) {
      return {
        ok: false,
        code: "PIECE_UNAVAILABLE",
        message: "Reserved stock could not be converted into a sale"
      };
    }

    this.ctx.storage.sql.exec(
      "DELETE FROM claims WHERE reservation_id = ?",
      reservationId
    );
    await this.scheduleNextAlarm();
    return { ok: true, affectedItems: rows.length };
  }

  // ---------- Alarm ----------

  public override async alarm(): Promise<void> {
    await this.releaseExpired(Date.now());
    await this.scheduleNextAlarm();
  }

  public async countActiveClaims(): Promise<number> {
    const rows = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM claims")
      .toArray();
    return rows[0]?.cnt ?? 0;
  }

  // ---------- Internals ----------

  private deleteClaim(reservationId: string, itemKey: string): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM claims WHERE reservation_id = ? AND item_key = ?",
      reservationId,
      itemKey
    );
  }

  /** Atomically flips matching ACTIVE claims to RELEASING (synchronous, so no double release). */
  private markClaims(selectSql: string, ...bindings: SqlStorageValue[]): ClaimRow[] {
    return this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql
        .exec<ClaimRow>(selectSql, ...bindings)
        .toArray();
      for (const row of rows) {
        this.ctx.storage.sql.exec(
          "UPDATE claims SET state = 'RELEASING' WHERE reservation_id = ? AND item_key = ?",
          row.reservation_id,
          row.item_key
        );
      }
      return rows;
    });
  }

  private async releaseExpired(nowMs: number): Promise<void> {
    const claims = this.markClaims(
      "SELECT * FROM claims WHERE state = 'ACTIVE' AND expires_at_ms <= ?",
      nowMs
    );
    if (claims.length > 0) {
      await this.releaseClaims(claims, nowMs);
    }
  }

  private async releaseClaims(
    claims: readonly ClaimRow[],
    nowMs: number
  ): Promise<void> {
    const statements: D1PreparedStatement[] = [];
    for (const claim of claims) {
      if (claim.kind === "PIECE") {
        statements.push(
          this.env.DB_CORE.prepare(
            `UPDATE inventory_balances
             SET available_qty = available_qty + 1, reserved_qty = reserved_qty - 1, updated_at_ms = ?
             WHERE variant_id = ? AND store_id = ?
               AND EXISTS (
                 SELECT 1 FROM pieces
                 WHERE id = ? AND reservation_id = ? AND status = 'reserved'
               )`
          ).bind(
            nowMs,
            claim.variant_id,
            claim.store_id,
            claim.item_key,
            claim.reservation_id
          ),
          this.env.DB_CORE.prepare(
            `UPDATE pieces
             SET status = 'available', reservation_id = NULL, reserved_until_ms = NULL, updated_at_ms = ?
             WHERE id = ? AND reservation_id = ? AND status = 'reserved'`
          ).bind(nowMs, claim.item_key, claim.reservation_id)
        );
      } else {
        statements.push(
          this.env.DB_CORE.prepare(
            `UPDATE inventory_balances
             SET available_qty = available_qty + ?, reserved_qty = reserved_qty - ?, updated_at_ms = ?
             WHERE variant_id = ? AND store_id = ? AND reserved_qty >= ?`
          ).bind(
            claim.qty,
            claim.qty,
            nowMs,
            claim.variant_id,
            claim.store_id,
            claim.qty
          )
        );
      }
    }

    try {
      await this.env.DB_CORE.batch(statements);
    } catch (err) {
      // Put claims back to ACTIVE so the next alarm retries the release.
      for (const claim of claims) {
        this.ctx.storage.sql.exec(
          "UPDATE claims SET state = 'ACTIVE' WHERE reservation_id = ? AND item_key = ?",
          claim.reservation_id,
          claim.item_key
        );
      }
      throw err;
    }

    for (const claim of claims) {
      this.deleteClaim(claim.reservation_id, claim.item_key);
    }
  }

  private async scheduleNextAlarm(): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec<{ next_expiry: number | null }>(
        "SELECT MIN(expires_at_ms) AS next_expiry FROM claims WHERE state = 'ACTIVE'"
      )
      .toArray();
    const next = rows[0]?.next_expiry ?? null;
    if (next === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(next);
  }
}
