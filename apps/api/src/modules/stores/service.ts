import type {
  CreateStoreRequest,
  CreateTerminalPairingRequest,
  CreateTerminalPairingResponse,
  PairPosTerminalRequest,
  PairPosTerminalResponse,
  PosTerminalIdentityResponse,
  StoreDto,
  StoreListResponse
} from "@silver/api-contracts";
import type { AuthenticatedStaffContext, WorkerBindings } from "../../bindings";
import type { CoreDb } from "../../db/core-client";
import { appendAuditLog, sha256Hex } from "../../lib/audit-chain";
import {
  constantTimeEqual,
  loadKeyring,
  signJwt
} from "../../lib/crypto-keyring";
import { AppError } from "../../lib/errors";
import { writeSecurityEvent } from "../../lib/security-events";
import { RateLimitLockedError } from "../staff/service";
import { mapStoreDto, mapTerminalIdentity } from "./mapper";
import {
  findStoreByCode,
  findStoreById,
  findTerminalById,
  findTerminalByStoreAndCode,
  insertStore,
  listAllStores
} from "./repository";

const PAIRING_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const PAIRING_CODE_LENGTH = 8;
const PAIRING_TTL_MS = 10 * 60 * 1000; // 10 minutes one-time window
const PAIRING_WINDOW_MS = 15 * 60 * 1000;
const PAIRING_MAX_FAILURES = 3;
const PAIRING_LOCKOUT_MS = 15 * 60 * 1000;
const TERMINAL_TOKEN_TTL_SECONDS = 12 * 60 * 60; // 12-hour shift token

const encoder = new TextEncoder();

function generateOneTimePairingCode(): string {
  const randomBytes = new Uint8Array(new ArrayBuffer(PAIRING_CODE_LENGTH));
  crypto.getRandomValues(randomBytes);
  let code = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    code += PAIRING_CODE_ALPHABET[randomBytes[i]! % PAIRING_CODE_ALPHABET.length]!;
  }
  return code;
}

async function hashPairingCode(pairingCode: string): Promise<string> {
  return sha256Hex(`silver:pos-pair:v1:${pairingCode.trim().toUpperCase()}`);
}

export async function getAdminStores(db: CoreDb): Promise<StoreListResponse> {
  const rows = await listAllStores(db);
  return { items: rows.map(mapStoreDto) };
}

export async function createAdminStore(args: {
  readonly env: Pick<WorkerBindings, "DB_OPS_AUDIT">;
  readonly db: CoreDb;
  readonly staff: AuthenticatedStaffContext;
  readonly input: CreateStoreRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<StoreDto> {
  const nowMs = args.nowMs ?? Date.now();
  const existing = await findStoreByCode(args.db, args.input.code);
  if (existing) {
    throw new AppError(
      409,
      "CONFLICT",
      `Store code '${args.input.code}' already exists`
    );
  }

  const id = `store_${crypto.randomUUID().slice(0, 12)}`;
  const addressJson = JSON.stringify(args.input.address);
  const row = {
    id,
    code: args.input.code,
    name: args.input.name,
    gstin: args.input.gstin,
    stateCode: args.input.stateCode,
    pincode: args.input.pincode,
    addressJson,
    isOnlineWarehouse: args.input.isOnlineWarehouse ? 1 : 0,
    isPosEnabled: args.input.isPosEnabled ? 1 : 0,
    isActive: 1,
    createdAtMs: nowMs,
    updatedAtMs: nowMs
  };

  await insertStore(args.db, row);

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "STORE_CREATED",
    entityType: "stores",
    entityId: id,
    after: {
      code: row.code,
      gstin: row.gstin,
      stateCode: row.stateCode,
      pincode: row.pincode
    },
    requestId: args.requestId,
    nowMs
  });

  return mapStoreDto(row);
}

export async function issueTerminalPairingCode(args: {
  readonly env: Pick<WorkerBindings, "DB_CORE" | "DB_OPS_AUDIT">;
  readonly db: CoreDb;
  readonly staff: AuthenticatedStaffContext;
  readonly storeId: string;
  readonly input: CreateTerminalPairingRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<CreateTerminalPairingResponse> {
  const nowMs = args.nowMs ?? Date.now();

  if (
    args.staff.role === "STORE_MANAGER" &&
    args.staff.assignedStoreId !== args.storeId
  ) {
    throw new AppError(
      403,
      "FORBIDDEN",
      "Store Manager can only provision terminals for their assigned store"
    );
  }

  const store = await findStoreById(args.db, args.storeId);
  if (!store || store.isActive !== 1 || store.isPosEnabled !== 1) {
    throw new AppError(
      404,
      "NOT_FOUND",
      "POS-enabled active store was not found"
    );
  }

  const existing = await findTerminalByStoreAndCode(
    args.db,
    args.storeId,
    args.input.terminalCode
  );
  if (existing && existing.status === "ACTIVE") {
    throw new AppError(
      409,
      "CONFLICT",
      "Terminal is already active; retire it first before re-pairing"
    );
  }

  const pairingCode = generateOneTimePairingCode();
  const pairingCodeHash = await hashPairingCode(pairingCode);
  const pairingExpiresAtMs = nowMs + PAIRING_TTL_MS;
  const terminalId = existing?.id ?? `term_${crypto.randomUUID().slice(0, 12)}`;

  if (existing) {
    await args.env.DB_CORE.prepare(
      `UPDATE pos_terminals
       SET status = 'PENDING_PAIRING',
           fingerprint_hash = NULL,
           pairing_code_hash = ?,
           pairing_expires_at_ms = ?,
           paired_at_ms = NULL
       WHERE id = ?`
    )
      .bind(pairingCodeHash, pairingExpiresAtMs, terminalId)
      .run();
  } else {
    await args.env.DB_CORE.prepare(
      `INSERT INTO pos_terminals (
        id, store_id, terminal_code, fingerprint_hash, pairing_code_hash,
        pairing_expires_at_ms, status, paired_at_ms, created_at_ms
      ) VALUES (?, ?, ?, NULL, ?, ?, 'PENDING_PAIRING', NULL, ?)`
    )
      .bind(
        terminalId,
        args.storeId,
        args.input.terminalCode,
        pairingCodeHash,
        pairingExpiresAtMs,
        nowMs
      )
      .run();
  }

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "POS_TERMINAL_PAIRING_ISSUED",
    entityType: "pos_terminals",
    entityId: terminalId,
    after: {
      storeId: args.storeId,
      terminalCode: args.input.terminalCode,
      pairingExpiresAtMs
    },
    requestId: args.requestId,
    nowMs
  });

  return {
    terminalId,
    storeId: args.storeId,
    terminalCode: args.input.terminalCode,
    pairingCode,
    pairingExpiresAt: new Date(pairingExpiresAtMs).toISOString()
  };
}

export async function pairPosTerminalWithCode(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly input: PairPosTerminalRequest;
  readonly requestId: string;
  readonly rawIp: string | null;
  readonly nowMs?: number;
}): Promise<PairPosTerminalResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const scopeKey = `pos-pair:${args.input.storeId}:${args.input.terminalCode}`;
  const limiter = args.env.AUTH_RATE_LIMITER_DO.getByName(scopeKey);

  const lockStatus = await limiter.getLockStatus(nowMs);
  if (lockStatus.locked) {
    throw new RateLimitLockedError(lockStatus.retryAfterSeconds);
  }

  const terminal = await findTerminalByStoreAndCode(
    args.db,
    args.input.storeId,
    args.input.terminalCode
  );

  const presentedCodeHash = await hashPairingCode(args.input.pairingCode);
  const storedCodeHash =
    terminal?.pairingCodeHash ??
    "0000000000000000000000000000000000000000000000000000000000000000";

  const hashMatches = constantTimeEqual(
    encoder.encode(presentedCodeHash),
    encoder.encode(storedCodeHash)
  );

  const isEligible =
    terminal !== undefined &&
    terminal.status === "PENDING_PAIRING" &&
    terminal.pairingCodeHash !== null &&
    terminal.pairingExpiresAtMs !== null &&
    terminal.pairingExpiresAtMs > nowMs &&
    hashMatches;

  if (!isEligible || !terminal) {
    const afterFail = await limiter.recordFailure({
      nowMs,
      windowMs: PAIRING_WINDOW_MS,
      maxFailures: PAIRING_MAX_FAILURES,
      lockoutMs: PAIRING_LOCKOUT_MS
    });

    if (afterFail.locked) {
      await writeSecurityEvent(args.env.DB_OPS_AUDIT, {
        eventKind: "BRUTE_FORCE_LOCKOUT",
        severity: "HIGH",
        actorId: terminal?.id ?? null,
        rawIp: args.rawIp,
        route: "/v1/pos/terminals/pair",
        requestId: args.requestId,
        nowMs,
        details: {
          storeId: args.input.storeId,
          terminalCode: args.input.terminalCode,
          recentFailures: afterFail.recentFailures
        }
      });
    }

    throw new AppError(
      401,
      "UNAUTHORIZED",
      "Invalid, expired, or already-consumed POS pairing code"
    );
  }

  const fingerprintHash = await sha256Hex(
    `silver:hw:${args.input.hardwareFingerprint.trim()}`
  );

  // Atomic single-use consumption: clears pairing_code_hash = NULL so replay is impossible!
  const updateRes = await args.env.DB_CORE.prepare(
    `UPDATE pos_terminals
     SET status = 'ACTIVE',
         fingerprint_hash = ?,
         pairing_code_hash = NULL,
         pairing_expires_at_ms = NULL,
         paired_at_ms = ?
     WHERE id = ?
       AND status = 'PENDING_PAIRING'
       AND pairing_code_hash = ?`
  )
    .bind(fingerprintHash, nowMs, terminal.id, presentedCodeHash)
    .run();

  if (updateRes.meta.changes !== 1) {
    throw new AppError(
      409,
      "CONFLICT",
      "POS pairing code has already been consumed"
    );
  }

  await limiter.reset();

  const keyring = await loadKeyring(args.env.KEYRING_JSON);
  const terminalToken = await signJwt(keyring, {
    sub: terminal.id,
    aud: "silver:terminal",
    storeId: terminal.storeId,
    fingerprintHash,
    ttlSeconds: TERMINAL_TOKEN_TTL_SECONDS,
    nowEpochSeconds: Math.floor(nowMs / 1000)
  });

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "TERMINAL",
    actorId: terminal.id,
    action: "POS_TERMINAL_PAIRED",
    entityType: "pos_terminals",
    entityId: terminal.id,
    before: { status: "PENDING_PAIRING" },
    after: {
      status: "ACTIVE",
      storeId: terminal.storeId,
      terminalCode: terminal.terminalCode
    },
    requestId: args.requestId,
    nowMs
  });

  return {
    terminalId: terminal.id,
    storeId: terminal.storeId,
    terminalCode: terminal.terminalCode,
    terminalToken,
    expiresInSeconds: TERMINAL_TOKEN_TTL_SECONDS
  };
}

export async function retirePosTerminal(args: {
  readonly env: Pick<WorkerBindings, "DB_CORE" | "DB_OPS_AUDIT">;
  readonly db: CoreDb;
  readonly staff: AuthenticatedStaffContext;
  readonly terminalId: string;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<PosTerminalIdentityResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const terminal = await findTerminalById(args.db, args.terminalId);
  if (!terminal) {
    throw new AppError(404, "NOT_FOUND", "POS terminal was not found");
  }

  await args.env.DB_CORE.prepare(
    `UPDATE pos_terminals
     SET status = 'RETIRED',
         fingerprint_hash = NULL,
         pairing_code_hash = NULL,
         pairing_expires_at_ms = NULL
     WHERE id = ?`
  )
    .bind(terminal.id)
    .run();

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "POS_TERMINAL_RETIRED",
    entityType: "pos_terminals",
    entityId: terminal.id,
    before: { status: terminal.status },
    after: { status: "RETIRED" },
    requestId: args.requestId,
    nowMs
  });

  return mapTerminalIdentity({
    ...terminal,
    status: "RETIRED",
    fingerprintHash: null,
    pairingCodeHash: null,
    pairingExpiresAtMs: null
  });
}
