import type { ContentfulStatusCode } from "hono/utils/http-status";
import { sha256Hex } from "./audit-chain";
import { AppError } from "./errors";

const IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface IdempotencyRow {
  readonly request_hash: string;
  readonly response_status: number | null;
  readonly response_body_json: string | null;
  readonly status: "IN_PROGRESS" | "COMPLETED";
  readonly expires_at_ms: number;
}

export interface IdempotentResult<T> {
  readonly status: ContentfulStatusCode;
  readonly body: T;
  readonly replayed: boolean;
}

/**
 * 7-day DB_OPS_AUDIT `Idempotency-Key` guard for payment, POS billing, and return mutations.
 * Replaying the same key with the same payload returns the stored response without re-running side effects;
 * reusing the same key with a different payload fails deterministically with `409 CONFLICT`.
 */
export async function executeIdempotent<T>(args: {
  readonly opsD1: D1Database;
  readonly actorScope: string;
  readonly idempotencyKey: string;
  readonly route: string;
  readonly requestPayload: unknown;
  readonly nowMs?: number;
  readonly handler: () => Promise<{
    readonly status: ContentfulStatusCode;
    readonly body: T;
  }>;
}): Promise<IdempotentResult<T>> {
  const nowMs = args.nowMs ?? Date.now();
  const key = args.idempotencyKey.trim();
  if (key.length < 1 || key.length > 128) {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      "Idempotency-Key header must be between 1 and 128 characters",
      [{ path: "idempotency-key", message: "Invalid Idempotency-Key header" }]
    );
  }

  const requestHash = await sha256Hex(
    `${args.route}:${JSON.stringify(args.requestPayload)}`
  );

  const existing = await args.opsD1
    .prepare(
      `SELECT request_hash, response_status, response_body_json, status, expires_at_ms
       FROM idempotency_keys
       WHERE actor_scope = ? AND key = ?
       LIMIT 1`
    )
    .bind(args.actorScope, key)
    .first<IdempotencyRow>();

  if (existing && existing.expires_at_ms > nowMs) {
    if (existing.request_hash !== requestHash) {
      throw new AppError(
        409,
        "CONFLICT",
        "Idempotency-Key was already used with a different request payload"
      );
    }
    if (
      existing.status === "COMPLETED" &&
      existing.response_status !== null &&
      existing.response_body_json !== null
    ) {
      return {
        status: existing.response_status as ContentfulStatusCode,
        body: JSON.parse(existing.response_body_json) as T,
        replayed: true
      };
    }
    throw new AppError(
      409,
      "CONFLICT",
      "A request with this Idempotency-Key is already in progress"
    );
  }

  if (existing) {
    await args.opsD1
      .prepare("DELETE FROM idempotency_keys WHERE actor_scope = ? AND key = ?")
      .bind(args.actorScope, key)
      .run();
  }

  try {
    await args.opsD1
      .prepare(
        `INSERT INTO idempotency_keys (
          actor_scope, key, route, request_hash,
          response_status, response_body_json, status, expires_at_ms, created_at_ms
        ) VALUES (?, ?, ?, ?, NULL, NULL, 'IN_PROGRESS', ?, ?)`
      )
      .bind(
        args.actorScope,
        key,
        args.route,
        requestHash,
        nowMs + IDEMPOTENCY_TTL_MS,
        nowMs
      )
      .run();
  } catch {
    throw new AppError(
      409,
      "CONFLICT",
      "A concurrent request with this Idempotency-Key is already in progress"
    );
  }

  try {
    const result = await args.handler();
    await args.opsD1
      .prepare(
        `UPDATE idempotency_keys
         SET status = 'COMPLETED', response_status = ?, response_body_json = ?
         WHERE actor_scope = ? AND key = ?`
      )
      .bind(
        result.status,
        JSON.stringify(result.body),
        args.actorScope,
        key
      )
      .run();
    return { status: result.status, body: result.body, replayed: false };
  } catch (err) {
    await args.opsD1
      .prepare("DELETE FROM idempotency_keys WHERE actor_scope = ? AND key = ?")
      .bind(args.actorScope, key)
      .run();
    throw err;
  }
}
