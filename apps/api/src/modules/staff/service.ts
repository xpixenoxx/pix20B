import type {
  StaffAuthSessionResponse,
  StaffLoginRequest,
  StaffProfile,
  StaffStepUpResponse
} from "@silver/api-contracts";
import type { WorkerBindings } from "../../bindings";
import type { CoreDb } from "../../db/core-client";
import { appendAuditLog, sha256Hex } from "../../lib/audit-chain";
import {
  loadKeyring,
  signJwt,
  verifyPassword
} from "../../lib/crypto-keyring";
import { AppError } from "../../lib/errors";
import {
  issueRefreshTokenFamily,
  revokeRefreshFamilyByToken,
  rotateRefreshToken
} from "../../lib/refresh-tokens";
import { writeSecurityEvent } from "../../lib/security-events";
import { mapStaffProfile } from "./mapper";
import {
  findStaffByEmail,
  findStaffById,
  updateStaffStepUpTimestamp
} from "./repository";

const ACCESS_TOKEN_TTL_SECONDS = 900; // 15 minutes
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const STEP_UP_WINDOW_MS = 5 * 60 * 1000;

// Authentic 1000-iteration PBKDF2 dummy hash used when email does not exist so timing is indistinguishable
const DUMMY_TIMING_HASH =
  "pbkdf2_sha256$1000$qlWqVapVqlWqVapVqlWqVQ$Rwesg1s89vVh_vBTiZqztulodNHpjjWbDkQSn05-nEs";

export class RateLimitLockedError extends AppError {
  public readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super(
      429,
      "TOO_MANY_ATTEMPTS",
      "Too many failed authentication attempts; account temporarily locked"
    );
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export async function loginStaff(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly input: StaffLoginRequest;
  readonly requestId: string;
  readonly rawIp: string | null;
  readonly nowMs?: number;
}): Promise<StaffAuthSessionResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const normalizedEmail = args.input.email.trim().toLowerCase();
  const emailHash = (await sha256Hex(`silver:staff-email:${normalizedEmail}`)).slice(
    0,
    32
  );
  const limiterStub = args.env.AUTH_RATE_LIMITER_DO.getByName(
    `staff-login:${emailHash}`
  );
  const ipHash = args.rawIp?.trim()
    ? (await sha256Hex(`silver:ip:${args.rawIp.trim()}`)).slice(0, 32)
    : null;
  const ipLimiter = ipHash
    ? args.env.AUTH_RATE_LIMITER_DO.getByName(`ip-staff-login:${ipHash}`)
    : null;

  const [lockStatus, ipLockStatus] = await Promise.all([
    limiterStub.getLockStatus(nowMs),
    ipLimiter ? ipLimiter.getLockStatus(nowMs) : Promise.resolve(null)
  ]);
  if (lockStatus.locked) {
    throw new RateLimitLockedError(lockStatus.retryAfterSeconds);
  }
  if (ipLockStatus?.locked) {
    throw new RateLimitLockedError(ipLockStatus.retryAfterSeconds);
  }

  const staff = await findStaffByEmail(args.db, normalizedEmail);
  const targetHash =
    staff && staff.isActive === 1 ? staff.passwordHash : DUMMY_TIMING_HASH;
  const passwordMatches = await verifyPassword(args.input.password, targetHash);

  if (!staff || staff.isActive !== 1 || !passwordMatches) {
    const [afterFail, ipAfterFail] = await Promise.all([
      limiterStub.recordFailure({
        nowMs,
        windowMs: LOGIN_WINDOW_MS,
        maxFailures: LOGIN_MAX_FAILURES,
        lockoutMs: LOGIN_LOCKOUT_MS
      }),
      ipLimiter
        ? ipLimiter.recordFailure({
            nowMs,
            windowMs: LOGIN_WINDOW_MS,
            maxFailures: 20,
            lockoutMs: LOGIN_LOCKOUT_MS
          })
        : Promise.resolve(null)
    ]);

    if (afterFail.locked || ipAfterFail?.locked) {
      await writeSecurityEvent(args.env.DB_OPS_AUDIT, {
        eventKind: "BRUTE_FORCE_LOCKOUT",
        severity: "HIGH",
        actorId: staff?.id ?? null,
        rawIp: args.rawIp,
        route: "/v1/auth/staff/login",
        requestId: args.requestId,
        nowMs,
        details: {
          recentFailures: Math.max(
            afterFail.recentFailures,
            ipAfterFail?.recentFailures ?? 0
          )
        }
      });
    }

    throw new AppError(401, "UNAUTHORIZED", "Invalid email or password");
  }

  await limiterStub.reset();

  const keyring = await loadKeyring(args.env.KEYRING_JSON);
  const accessToken = await signJwt(keyring, {
    sub: staff.id,
    aud: "silver:staff",
    role: staff.role,
    ...(staff.assignedStoreId ? { storeId: staff.assignedStoreId } : {}),
    ttlSeconds: ACCESS_TOKEN_TTL_SECONDS,
    nowEpochSeconds: Math.floor(nowMs / 1000)
  });

  const refresh = await issueRefreshTokenFamily({
    coreD1: args.env.DB_CORE,
    actorType: "STAFF",
    actorId: staff.id,
    nowMs
  });

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: staff.id,
    action: "STAFF_LOGIN",
    entityType: "staff_users",
    entityId: staff.id,
    after: { role: staff.role, familyId: refresh.familyId },
    requestId: args.requestId,
    nowMs
  });

  return {
    accessToken,
    refreshToken: refresh.rawToken,
    expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
    staff: mapStaffProfile(staff, nowMs)
  };
}

export async function refreshStaffSession(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly rawRefreshToken: string;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<StaffAuthSessionResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const rotated = await rotateRefreshToken({
    coreD1: args.env.DB_CORE,
    opsD1: args.env.DB_OPS_AUDIT,
    actorType: "STAFF",
    rawToken: args.rawRefreshToken,
    requestId: args.requestId,
    route: "/v1/auth/staff/refresh",
    nowMs
  });

  const staff = await findStaffById(args.db, rotated.actorId);
  if (!staff || staff.isActive !== 1) {
    throw new AppError(401, "UNAUTHORIZED", "Staff account is inactive");
  }

  const keyring = await loadKeyring(args.env.KEYRING_JSON);
  const accessToken = await signJwt(keyring, {
    sub: staff.id,
    aud: "silver:staff",
    role: staff.role,
    ...(staff.assignedStoreId ? { storeId: staff.assignedStoreId } : {}),
    ttlSeconds: ACCESS_TOKEN_TTL_SECONDS,
    nowEpochSeconds: Math.floor(nowMs / 1000)
  });

  return {
    accessToken,
    refreshToken: rotated.newRawToken,
    expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
    staff: mapStaffProfile(staff, nowMs)
  };
}

export async function logoutStaffSession(
  env: Pick<WorkerBindings, "DB_CORE">,
  rawRefreshToken: string | undefined
): Promise<void> {
  if (!rawRefreshToken) {
    return;
  }
  await revokeRefreshFamilyByToken(env.DB_CORE, rawRefreshToken);
}

export async function getStaffProfileById(
  db: CoreDb,
  staffId: string,
  nowMs = Date.now()
): Promise<StaffProfile> {
  const staff = await findStaffById(db, staffId);
  if (!staff || staff.isActive !== 1) {
    throw new AppError(401, "UNAUTHORIZED", "Staff account is inactive");
  }
  return mapStaffProfile(staff, nowMs);
}

export async function performStaffStepUp(args: {
  readonly env: Pick<WorkerBindings, "DB_OPS_AUDIT">;
  readonly db: CoreDb;
  readonly staffId: string;
  readonly password: string;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<StaffStepUpResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const staff = await findStaffById(args.db, args.staffId);
  const targetHash =
    staff && staff.isActive === 1 ? staff.passwordHash : DUMMY_TIMING_HASH;
  const ok = await verifyPassword(args.password, targetHash);

  if (!staff || staff.isActive !== 1 || !ok) {
    throw new AppError(401, "UNAUTHORIZED", "Invalid step-up password");
  }

  await updateStaffStepUpTimestamp(args.db, staff.id, nowMs);

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: staff.id,
    action: "STAFF_STEP_UP_VERIFIED",
    entityType: "staff_users",
    entityId: staff.id,
    after: { validUntilMs: nowMs + STEP_UP_WINDOW_MS },
    requestId: args.requestId,
    nowMs
  });

  return {
    stepUpVerified: true,
    validUntil: new Date(nowMs + STEP_UP_WINDOW_MS).toISOString()
  };
}
