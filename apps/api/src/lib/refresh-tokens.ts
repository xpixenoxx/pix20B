import type { RefreshActorType } from "../db/schema-core";
import { sha256Hex } from "./audit-chain";
import { base64UrlEncode } from "./crypto-keyring";
import { AppError } from "./errors";
import { writeSecurityEvent } from "./security-events";

const REFRESH_TOKEN_BYTES = 32;
const DEFAULT_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

interface RefreshSessionRow {
  readonly id: string;
  readonly family_id: string;
  readonly actor_type: RefreshActorType;
  readonly actor_id: string;
  readonly replaced_by_id: string | null;
  readonly is_revoked: number;
  readonly expires_at_ms: number;
}

function generateRawRefreshToken(): string {
  const bytes = new Uint8Array(new ArrayBuffer(REFRESH_TOKEN_BYTES));
  crypto.getRandomValues(bytes);
  return `rt_${base64UrlEncode(bytes)}`;
}

export async function hashRefreshToken(rawToken: string): Promise<string> {
  return sha256Hex(`silver:refresh:v1:${rawToken}`);
}

export async function issueRefreshTokenFamily(args: {
  readonly coreD1: D1Database;
  readonly actorType: RefreshActorType;
  readonly actorId: string;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}): Promise<{ rawToken: string; sessionId: string; familyId: string }> {
  const nowMs = args.nowMs ?? Date.now();
  const ttlMs = args.ttlMs ?? DEFAULT_REFRESH_TTL_MS;
  const rawToken = generateRawRefreshToken();
  const tokenHash = await hashRefreshToken(rawToken);
  const sessionId = `rts_${crypto.randomUUID()}`;
  const familyId = `rtf_${crypto.randomUUID()}`;

  await args.coreD1
    .prepare(
      `INSERT INTO auth_refresh_sessions (
        id, family_id, actor_type, actor_id, token_hash,
        replaced_by_id, is_revoked, revoked_reason, expires_at_ms, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?)`
    )
    .bind(
      sessionId,
      familyId,
      args.actorType,
      args.actorId,
      tokenHash,
      nowMs + ttlMs,
      nowMs
    )
    .run();

  return { rawToken, sessionId, familyId };
}

/**
 * Rotates a refresh token within its session family.
 * If an already-rotated or revoked token is replayed, immediately revokes the ENTIRE family in D1,
 * logs a CRITICAL `REFRESH_TOKEN_REUSE` security event, and throws `401 SESSION_COMPROMISED`.
 */
export async function rotateRefreshToken(args: {
  readonly coreD1: D1Database;
  readonly opsD1: D1Database;
  readonly actorType: RefreshActorType;
  readonly rawToken: string;
  readonly requestId: string;
  readonly route: string;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}): Promise<{
  actorId: string;
  newRawToken: string;
  newSessionId: string;
  familyId: string;
}> {
  const nowMs = args.nowMs ?? Date.now();
  const ttlMs = args.ttlMs ?? DEFAULT_REFRESH_TTL_MS;
  const tokenHash = await hashRefreshToken(args.rawToken);

  const session = await args.coreD1
    .prepare(
      `SELECT id, family_id, actor_type, actor_id, replaced_by_id, is_revoked, expires_at_ms
       FROM auth_refresh_sessions
       WHERE token_hash = ? AND actor_type = ?
       LIMIT 1`
    )
    .bind(tokenHash, args.actorType)
    .first<RefreshSessionRow>();

  if (!session) {
    throw new AppError(401, "UNAUTHORIZED", "Invalid refresh token");
  }

  // Family Reuse Detection: token was already rotated or revoked!
  if (session.replaced_by_id !== null || session.is_revoked === 1) {
    await args.coreD1
      .prepare(
        `UPDATE auth_refresh_sessions
         SET is_revoked = 1, revoked_reason = 'FAMILY_COMPROMISED_REUSE'
         WHERE family_id = ?`
      )
      .bind(session.family_id)
      .run();

    await writeSecurityEvent(args.opsD1, {
      eventKind: "REFRESH_TOKEN_REUSE",
      severity: "CRITICAL",
      actorId: session.actor_id,
      route: args.route,
      requestId: args.requestId,
      nowMs,
      details: {
        actorType: args.actorType,
        familyId: session.family_id,
        replayedSessionId: session.id
      }
    });

    throw new AppError(
      401,
      "SESSION_COMPROMISED",
      "Refresh token reuse detected; session family has been revoked"
    );
  }

  if (session.expires_at_ms <= nowMs) {
    throw new AppError(401, "UNAUTHORIZED", "Refresh token has expired");
  }

  const newRawToken = generateRawRefreshToken();
  const newTokenHash = await hashRefreshToken(newRawToken);
  const newSessionId = `rts_${crypto.randomUUID()}`;

  await args.coreD1.batch([
    args.coreD1
      .prepare(
        `UPDATE auth_refresh_sessions
         SET replaced_by_id = ?
         WHERE id = ? AND replaced_by_id IS NULL AND is_revoked = 0`
      )
      .bind(newSessionId, session.id),
    args.coreD1
      .prepare(
        `INSERT INTO auth_refresh_sessions (
          id, family_id, actor_type, actor_id, token_hash,
          replaced_by_id, is_revoked, revoked_reason, expires_at_ms, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?)`
      )
      .bind(
        newSessionId,
        session.family_id,
        args.actorType,
        session.actor_id,
        newTokenHash,
        nowMs + ttlMs,
        nowMs
      )
  ]);

  return {
    actorId: session.actor_id,
    newRawToken,
    newSessionId,
    familyId: session.family_id
  };
}

export async function revokeRefreshFamilyByToken(
  coreD1: D1Database,
  rawToken: string
): Promise<void> {
  const tokenHash = await hashRefreshToken(rawToken);
  const row = await coreD1
    .prepare(
      "SELECT family_id FROM auth_refresh_sessions WHERE token_hash = ? LIMIT 1"
    )
    .bind(tokenHash)
    .first<{ family_id: string }>();

  if (!row) {
    return;
  }

  await coreD1
    .prepare(
      `UPDATE auth_refresh_sessions
       SET is_revoked = 1, revoked_reason = 'LOGOUT'
       WHERE family_id = ?`
    )
    .bind(row.family_id)
    .run();
}
