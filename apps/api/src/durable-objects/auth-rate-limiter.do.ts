import { DurableObject } from "cloudflare:workers";
import type { WorkerBindings } from "../bindings";
import { constantTimeEqual } from "../lib/crypto-keyring";

export interface RateLimitStatus {
  readonly locked: boolean;
  readonly retryAfterSeconds: number;
  readonly recentFailures: number;
}

export interface RecordFailureOptions {
  readonly nowMs: number;
  readonly windowMs: number;
  readonly maxFailures: number;
  readonly lockoutMs: number;
}

export interface IssueOtpChallengeOptions {
  readonly challengeId: string;
  readonly otpHash: string;
  readonly nowMs: number;
  readonly ttlMs: number;
  readonly sendWindowMs: number;
  readonly maxSendsInWindow: number;
  readonly cooldownMs?: number;
}

export type IssueOtpChallengeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryAfterSeconds: number };

export interface VerifyOtpChallengeOptions {
  readonly challengeId: string;
  readonly candidateOtpHash: string;
  readonly nowMs: number;
  readonly windowMs: number;
  readonly maxFailures: number;
  readonly lockoutMs: number;
}

export type VerifyOtpChallengeResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "LOCKED" | "INVALID_OR_EXPIRED";
      readonly retryAfterSeconds: number;
      readonly recentFailures: number;
      readonly justLocked: boolean;
    };

const encoder = new TextEncoder();
const DUMMY_OTP_HASH_BYTES = encoder.encode(
  "0000000000000000000000000000000000000000000000000000000000000000"
);

/**
 * Per-identity / per-IP / per-terminal SQLite-backed sliding-window brute-force shield
 * and single-threaded atomic OTP challenge verifier.
 * Routed deterministically via `env.AUTH_RATE_LIMITER_DO.getByName(scopeKey)`.
 */
export class AuthRateLimiterDO extends DurableObject<WorkerBindings> {
  constructor(ctx: DurableObjectState, env: WorkerBindings) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS failure_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          attempted_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_failure_events_time
          ON failure_events (attempted_at_ms);
        CREATE TABLE IF NOT EXISTS lockout_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          locked_until_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS otp_challenges (
          challenge_id TEXT PRIMARY KEY,
          otp_hash TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_otp_challenges_created
          ON otp_challenges (created_at_ms);
      `);
    });
  }

  public ping(): string {
    return "auth-rate-limiter:ready";
  }

  private readLockedUntil(nowMs: number): number {
    const rows = this.ctx.storage.sql
      .exec<{ locked_until_ms: number }>(
        "SELECT locked_until_ms FROM lockout_state WHERE id = 1"
      )
      .toArray();
    const lockedUntil = rows[0]?.locked_until_ms ?? 0;
    if (lockedUntil > 0 && lockedUntil <= nowMs) {
      this.ctx.storage.sql.exec("DELETE FROM lockout_state WHERE id = 1");
      return 0;
    }
    return lockedUntil;
  }

  public async getLockStatus(nowMs: number): Promise<RateLimitStatus> {
    const lockedUntil = this.readLockedUntil(nowMs);
    const countRows = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM failure_events")
      .toArray();
    const recentFailures = countRows[0]?.cnt ?? 0;

    if (lockedUntil > nowMs) {
      return {
        locked: true,
        retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil - nowMs) / 1000)),
        recentFailures
      };
    }

    return {
      locked: false,
      retryAfterSeconds: 0,
      recentFailures
    };
  }

  public async recordFailure(
    options: RecordFailureOptions
  ): Promise<RateLimitStatus> {
    const { nowMs, windowMs, maxFailures, lockoutMs } = options;
    const cutoffMs = nowMs - windowMs;

    this.ctx.storage.sql.exec(
      "DELETE FROM failure_events WHERE attempted_at_ms <= ?",
      cutoffMs
    );
    this.ctx.storage.sql.exec(
      "INSERT INTO failure_events (attempted_at_ms) VALUES (?)",
      nowMs
    );

    const countRows = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM failure_events")
      .toArray();
    const recentFailures = countRows[0]?.cnt ?? 0;

    let lockedUntil = this.readLockedUntil(nowMs);
    if (recentFailures >= maxFailures && lockedUntil <= nowMs) {
      lockedUntil = nowMs + lockoutMs;
      this.ctx.storage.sql.exec(
        `INSERT INTO lockout_state (id, locked_until_ms)
         VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET locked_until_ms = excluded.locked_until_ms`,
        lockedUntil
      );
      await this.ctx.storage.setAlarm(lockedUntil + 1000);
    } else if (lockedUntil <= nowMs) {
      await this.ctx.storage.setAlarm(nowMs + windowMs + 1000);
    }

    if (lockedUntil > nowMs) {
      return {
        locked: true,
        retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil - nowMs) / 1000)),
        recentFailures
      };
    }

    return {
      locked: false,
      retryAfterSeconds: 0,
      recentFailures
    };
  }

  public async issueOtpChallenge(
    options: IssueOtpChallengeOptions
  ): Promise<IssueOtpChallengeResult> {
    const {
      challengeId,
      otpHash,
      nowMs,
      ttlMs,
      sendWindowMs,
      maxSendsInWindow,
      cooldownMs
    } = options;

    const lockedUntil = this.readLockedUntil(nowMs);
    if (lockedUntil > nowMs) {
      return {
        ok: false,
        retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil - nowMs) / 1000))
      };
    }

    if (cooldownMs && cooldownMs > 0) {
      const latestCreated =
        this.ctx.storage.sql
          .exec<{ latest: number | null }>(
            "SELECT MAX(created_at_ms) AS latest FROM otp_challenges"
          )
          .toArray()[0]?.latest ?? null;
      if (latestCreated !== null && nowMs - latestCreated < cooldownMs) {
        return {
          ok: false,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((cooldownMs - (nowMs - latestCreated)) / 1000)
          )
        };
      }
    }

    const sendCutoff = nowMs - sendWindowMs;
    this.ctx.storage.sql.exec(
      "DELETE FROM otp_challenges WHERE created_at_ms <= ? AND expires_at_ms <= ?",
      sendCutoff,
      nowMs
    );

    const recentSends =
      this.ctx.storage.sql
        .exec<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM otp_challenges WHERE created_at_ms > ?",
          sendCutoff
        )
        .toArray()[0]?.cnt ?? 0;

    if (recentSends >= maxSendsInWindow) {
      return {
        ok: false,
        retryAfterSeconds: Math.max(1, Math.ceil(sendWindowMs / 1000))
      };
    }

    const expiresAtMs = nowMs + ttlMs;
    this.ctx.storage.sql.exec(
      `INSERT INTO otp_challenges (challenge_id, otp_hash, expires_at_ms, created_at_ms)
       VALUES (?, ?, ?, ?)`,
      challengeId,
      otpHash,
      expiresAtMs,
      nowMs
    );
    await this.ctx.storage.setAlarm(expiresAtMs + 1000);

    return { ok: true };
  }

  public async consumeRateBudget(options: {
    readonly nowMs: number;
    readonly windowMs: number;
    readonly maxRequests: number;
  }): Promise<IssueOtpChallengeResult> {
    const cutoffMs = options.nowMs - options.windowMs;
    this.ctx.storage.sql.exec(
      "DELETE FROM failure_events WHERE attempted_at_ms <= ?",
      cutoffMs
    );
    const cnt =
      this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM failure_events")
        .toArray()[0]?.cnt ?? 0;
    if (cnt >= options.maxRequests) {
      return {
        ok: false,
        retryAfterSeconds: Math.max(1, Math.ceil(options.windowMs / 1000))
      };
    }
    this.ctx.storage.sql.exec(
      "INSERT INTO failure_events (attempted_at_ms) VALUES (?)",
      options.nowMs
    );
    await this.ctx.storage.setAlarm(options.nowMs + options.windowMs + 1000);
    return { ok: true };
  }

  public async verifyOtpChallenge(
    options: VerifyOtpChallengeOptions
  ): Promise<VerifyOtpChallengeResult> {
    const {
      challengeId,
      candidateOtpHash,
      nowMs,
      windowMs,
      maxFailures,
      lockoutMs
    } = options;

    const lockedBefore = this.readLockedUntil(nowMs);
    if (lockedBefore > nowMs) {
      const countRows = this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM failure_events")
        .toArray();
      return {
        ok: false,
        reason: "LOCKED",
        retryAfterSeconds: Math.max(1, Math.ceil((lockedBefore - nowMs) / 1000)),
        recentFailures: countRows[0]?.cnt ?? 0,
        justLocked: false
      };
    }

    const row = this.ctx.storage.sql
      .exec<{ otp_hash: string; expires_at_ms: number }>(
        "SELECT otp_hash, expires_at_ms FROM otp_challenges WHERE challenge_id = ?",
        challengeId
      )
      .toArray()[0];

    const expectedBytes = row
      ? encoder.encode(row.otp_hash)
      : DUMMY_OTP_HASH_BYTES;
    const candidateBytes = encoder.encode(candidateOtpHash);
    const hashMatches = constantTimeEqual(candidateBytes, expectedBytes);
    const notExpired = row !== undefined && row.expires_at_ms > nowMs;

    if (!row || !notExpired || !hashMatches) {
      const status = await this.recordFailure({
        nowMs,
        windowMs,
        maxFailures,
        lockoutMs
      });
      return {
        ok: false,
        reason: status.locked ? "LOCKED" : "INVALID_OR_EXPIRED",
        retryAfterSeconds: status.retryAfterSeconds,
        recentFailures: status.recentFailures,
        justLocked: status.locked
      };
    }

    this.ctx.storage.sql.exec("DELETE FROM otp_challenges");
    this.ctx.storage.sql.exec("DELETE FROM failure_events");
    this.ctx.storage.sql.exec("DELETE FROM lockout_state");
    await this.ctx.storage.deleteAlarm();

    return { ok: true };
  }

  public async reset(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM failure_events");
    this.ctx.storage.sql.exec("DELETE FROM lockout_state");
    this.ctx.storage.sql.exec("DELETE FROM otp_challenges");
    await this.ctx.storage.deleteAlarm();
  }

  public override async alarm(): Promise<void> {
    const nowMs = Date.now();
    this.ctx.storage.sql.exec(
      "DELETE FROM otp_challenges WHERE expires_at_ms <= ?",
      nowMs
    );
    const lockedUntil = this.readLockedUntil(nowMs);
    if (lockedUntil <= nowMs) {
      this.ctx.storage.sql.exec("DELETE FROM failure_events");
      this.ctx.storage.sql.exec("DELETE FROM lockout_state");
    }
  }
}
