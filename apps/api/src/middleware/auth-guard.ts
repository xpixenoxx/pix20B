import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { eq } from "drizzle-orm";
import { StaffRoleSchema, type StaffRoleDto } from "@silver/api-contracts";
import type { AppEnv } from "../bindings";
import { createRequestCoreDb } from "../db/core-client";
import { posTerminals, staffUsers } from "../db/schema-core";
import { sha256Hex } from "../lib/audit-chain";
import {
  constantTimeEqual,
  loadKeyring,
  verifyJwt,
  type ActorAudience,
  type JwtClaims
} from "../lib/crypto-keyring";
import { AppError } from "../lib/errors";
import { dispatchSecurityEvent } from "../lib/security-events";

const STEP_UP_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes fresh step-up window
const encoder = new TextEncoder();

function extractBearerToken(c: Context<AppEnv>): string {
  const header = c.req.header("authorization");
  if (!header) {
    throw new AppError(401, "UNAUTHORIZED", "Missing Authorization header");
  }
  const match = /^Bearer\s+([A-Za-z0-9._-]+)$/i.exec(header.trim());
  if (!match?.[1]) {
    throw new AppError(
      401,
      "UNAUTHORIZED",
      "Malformed Bearer Authorization header"
    );
  }
  return match[1];
}

async function verifyTokenForAudience(
  c: Context<AppEnv>,
  token: string,
  expectedAudience: ActorAudience
): Promise<JwtClaims> {
  const keyring = await loadKeyring(c.env.KEYRING_JSON);
  try {
    return await verifyJwt(keyring, token, expectedAudience);
  } catch (err) {
    if (err instanceof AppError && err.code === "ACTOR_MISMATCH") {
      let execCtx: Pick<ExecutionContext, "waitUntil"> | undefined;
      try {
        execCtx = c.executionCtx;
      } catch {
        execCtx = undefined;
      }
      dispatchSecurityEvent(c.env, execCtx, {
        eventKind: "ACTOR_MISMATCH",
        severity: "HIGH",
        rawIp: c.req.header("cf-connecting-ip") ?? null,
        route: new URL(c.req.url).pathname,
        requestId: c.get("requestId"),
        details: { expectedAudience }
      });
    }
    throw err;
  }
}

async function verifyBearerForAudience(
  c: Context<AppEnv>,
  expectedAudience: ActorAudience
): Promise<JwtClaims> {
  return verifyTokenForAudience(c, extractBearerToken(c), expectedAudience);
}

/**
 * Customer-only guard (`aud: "silver:customer"`).
 * Immediately rejects Staff or POS Terminal tokens with `403 ACTOR_MISMATCH`.
 */
export function requireCustomer() {
  return createMiddleware<AppEnv>(async (c, next) => {
    const claims = await verifyBearerForAudience(c, "silver:customer");
    c.set("authCustomer", {
      customerId: claims.sub,
      tokenJti: claims.jti
    });
    await next();
  });
}

export interface RequireStaffOptions {
  readonly allowedRoles?: readonly StaffRoleDto[];
  readonly requireFreshStepUp?: boolean;
}

/**
 * Staff RBAC & optional Maker-Checker `< 5m` Step-Up Guard (`aud: "silver:staff"`).
 * Immediately rejects Customer or POS Terminal tokens with `403 ACTOR_MISMATCH`.
 */
export function requireStaff(options: RequireStaffOptions = {}) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const claims = await verifyBearerForAudience(c, "silver:staff");
    const parsedRole = StaffRoleSchema.safeParse(claims.role);
    if (!parsedRole.success) {
      throw new AppError(403, "FORBIDDEN", "Invalid staff role claim");
    }

    if (
      options.allowedRoles &&
      options.allowedRoles.length > 0 &&
      !options.allowedRoles.includes(parsedRole.data)
    ) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Insufficient staff role permissions for this operation"
      );
    }

    const db = createRequestCoreDb(c);
    const [staffRow] = await db
      .select({
        id: staffUsers.id,
        role: staffUsers.role,
        assignedStoreId: staffUsers.assignedStoreId,
        isActive: staffUsers.isActive,
        lastStepUpAuthMs: staffUsers.lastStepUpAuthMs
      })
      .from(staffUsers)
      .where(eq(staffUsers.id, claims.sub))
      .limit(1);

    if (!staffRow || staffRow.isActive !== 1) {
      throw new AppError(401, "UNAUTHORIZED", "Staff account is inactive");
    }

    // Always enforce live DB role in case role was downgraded since JWT issuance
    if (
      options.allowedRoles &&
      options.allowedRoles.length > 0 &&
      !options.allowedRoles.includes(staffRow.role)
    ) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Insufficient staff role permissions for this operation"
      );
    }

    if (options.requireFreshStepUp) {
      const nowMs = Date.now();
      if (
        staffRow.lastStepUpAuthMs === null ||
        nowMs - staffRow.lastStepUpAuthMs > STEP_UP_MAX_AGE_MS
      ) {
        let execCtx: Pick<ExecutionContext, "waitUntil"> | undefined;
        try {
          execCtx = c.executionCtx;
        } catch {
          execCtx = undefined;
        }
        dispatchSecurityEvent(c.env, execCtx, {
          eventKind: "STEP_UP_REQUIRED",
          severity: "WARN",
          actorId: staffRow.id,
          route: new URL(c.req.url).pathname,
          requestId: c.get("requestId")
        });
        throw new AppError(
          403,
          "FORBIDDEN",
          "Fresh step-up authentication (< 5 minutes) is required for this high-risk action"
        );
      }
    }

    c.set("authStaff", {
      staffId: staffRow.id,
      role: staffRow.role,
      assignedStoreId: staffRow.assignedStoreId,
      tokenJti: claims.jti
    });
    await next();
  });
}

/**
 * Physical POS Terminal guard (`aud: "silver:terminal"`).
 * Verifies storeId + hardware fingerprint hash binding and active terminal status.
 */
export function requireTerminal() {
  return createMiddleware<AppEnv>(async (c, next) => {
    const claims = await verifyBearerForAudience(c, "silver:terminal");
    if (!claims.storeId || !claims.fingerprintHash) {
      throw new AppError(
        401,
        "UNAUTHORIZED",
        "Incomplete terminal identity claims"
      );
    }

    const rawFingerprint = c.req.header("x-terminal-fingerprint")?.trim();
    if (!rawFingerprint) {
      throw new AppError(
        401,
        "UNAUTHORIZED",
        "Missing X-Terminal-Fingerprint header"
      );
    }

    const presentedHash = await sha256Hex(`silver:hw:${rawFingerprint}`);
    const matchesJwtFp = constantTimeEqual(
      encoder.encode(presentedHash),
      encoder.encode(claims.fingerprintHash)
    );
    if (!matchesJwtFp) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Hardware fingerprint does not match paired terminal"
      );
    }

    const headerStoreId = c.get("storeId");
    if (headerStoreId && headerStoreId !== claims.storeId) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "X-Store-Id does not match paired terminal store"
      );
    }

    const db = createRequestCoreDb(c);
    const [terminal] = await db
      .select({
        id: posTerminals.id,
        storeId: posTerminals.storeId,
        terminalCode: posTerminals.terminalCode,
        fingerprintHash: posTerminals.fingerprintHash,
        status: posTerminals.status
      })
      .from(posTerminals)
      .where(eq(posTerminals.id, claims.sub))
      .limit(1);

    if (
      !terminal ||
      terminal.status !== "ACTIVE" ||
      terminal.storeId !== claims.storeId ||
      terminal.fingerprintHash !== claims.fingerprintHash
    ) {
      throw new AppError(
        401,
        "UNAUTHORIZED",
        "POS terminal is retired or no longer paired"
      );
    }

    c.set("authTerminal", {
      terminalId: terminal.id,
      storeId: terminal.storeId,
      terminalCode: terminal.terminalCode,
      fingerprintHash: claims.fingerprintHash,
      tokenJti: claims.jti
    });
    await next();
  });
}

const POS_OPERATOR_ROLES: ReadonlySet<StaffRoleDto> = new Set([
  "OWNER",
  "ADMIN",
  "STORE_MANAGER",
  "CASHIER"
]);

/**
 * Dual-factor POS Operator guard (runs AFTER `requireTerminal()`):
 * verifies staff JWT from `X-Staff-Token` (`aud: "silver:staff"`), role, and store assignment.
 */
export function requirePosOperator() {
  return createMiddleware<AppEnv>(async (c, next) => {
    const terminal = c.get("authTerminal");
    if (!terminal) {
      throw new AppError(401, "UNAUTHORIZED", "Terminal authentication required");
    }

    const rawStaffHeader =
      c.req.header("x-staff-token")?.trim() ??
      c.req.header("x-staff-authorization")?.trim();
    if (!rawStaffHeader) {
      throw new AppError(401, "UNAUTHORIZED", "Missing X-Staff-Token header");
    }
    const tokenMatch = /^(?:Bearer\s+)?([A-Za-z0-9._-]+)$/i.exec(
      rawStaffHeader
    );
    if (!tokenMatch?.[1]) {
      throw new AppError(401, "UNAUTHORIZED", "Malformed X-Staff-Token header");
    }

    const claims = await verifyTokenForAudience(
      c,
      tokenMatch[1],
      "silver:staff"
    );
    const parsedRole = StaffRoleSchema.safeParse(claims.role);
    if (!parsedRole.success || !POS_OPERATOR_ROLES.has(parsedRole.data)) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Insufficient staff role permissions for POS operations"
      );
    }

    const db = createRequestCoreDb(c);
    const [staffRow] = await db
      .select({
        id: staffUsers.id,
        role: staffUsers.role,
        assignedStoreId: staffUsers.assignedStoreId,
        isActive: staffUsers.isActive
      })
      .from(staffUsers)
      .where(eq(staffUsers.id, claims.sub))
      .limit(1);

    if (!staffRow || staffRow.isActive !== 1) {
      throw new AppError(401, "UNAUTHORIZED", "Staff account is inactive");
    }
    if (!POS_OPERATOR_ROLES.has(staffRow.role)) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Insufficient staff role permissions for POS operations"
      );
    }
    if (
      staffRow.assignedStoreId !== null &&
      staffRow.assignedStoreId !== terminal.storeId
    ) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Staff account is not assigned to this POS terminal's store"
      );
    }

    c.set("authStaff", {
      staffId: staffRow.id,
      role: staffRow.role,
      assignedStoreId: staffRow.assignedStoreId,
      tokenJti: claims.jti
    });
    await next();
  });
}
