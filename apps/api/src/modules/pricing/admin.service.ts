import { eq } from "drizzle-orm";
import type {
  AdminIbjaRateLockRequest,
  AdminIbjaRateLockResponse,
  CreateTaxScheduleRequest,
  TaxScheduleDto
} from "@silver/api-contracts";
import type { AuthenticatedStaffContext, WorkerBindings } from "../../bindings";
import type { CoreDb } from "../../db/core-client";
import {
  metalRateSnapshots,
  staffUsers,
  taxRateSchedules
} from "../../db/schema-core";
import { appendAuditLog } from "../../lib/audit-chain";
import { purgeEdgeAndNotifyStorefront } from "../../lib/edge-cache";
import { AppError } from "../../lib/errors";
import { mulDivRound } from "./engine";
import { mapCurrentMetalRate } from "./mapper";
import { getComplianceConfig } from "./repository";

const STEP_UP_MAX_AGE_MS = 5 * 60 * 1000;
const TROY_OZ_GRAMS_SCALED = 311_035; // approx 31.1035 * 10_000 for derived nominal oz snapshot

export async function publishAdminIbjaRateLock(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly executionCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly staff: AuthenticatedStaffContext;
  readonly input: AdminIbjaRateLockRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<AdminIbjaRateLockResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const config = await getComplianceConfig(args.db);
  if (!config) {
    throw new AppError(
      503,
      "SERVICE_UNAVAILABLE",
      "Compliance configuration is not initialised"
    );
  }

  // Maker-Checker rule: locking a 999 rate below min_cost_floor requires OWNER + fresh < 5m step-up!
  if (args.input.silver999PaisePerGram < config.minCostFloor999PaisePerGram) {
    if (args.staff.role !== "OWNER") {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Only OWNER can lock a silver rate below the configured cost floor"
      );
    }
    const [staffRow] = await args.db
      .select({ lastStepUpAuthMs: staffUsers.lastStepUpAuthMs })
      .from(staffUsers)
      .where(eq(staffUsers.id, args.staff.staffId))
      .limit(1);

    if (
      !staffRow?.lastStepUpAuthMs ||
      nowMs - staffRow.lastStepUpAuthMs > STEP_UP_MAX_AGE_MS
    ) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Fresh step-up authentication (< 5 minutes) is required to lock a rate below cost floor"
      );
    }
  }

  const p999 = args.input.silver999PaisePerGram;
  const p990 =
    args.input.silver990PaisePerGram ?? mulDivRound(p999, 990, 1000);
  const p925 =
    args.input.silver925PaisePerGram ?? mulDivRound(p999, 925, 1000);
  const nominalOzPaise = mulDivRound(p999, TROY_OZ_GRAMS_SCALED, 10_000);
  const validUntilMs = nowMs + args.input.ttlMinutes * 60_000;
  const snapshotId = `rate_ibja_${String(nowMs)}_${crypto.randomUUID().slice(0, 8)}`;

  const row = {
    id: snapshotId,
    source: "ADMIN_IBJA_LOCK" as const,
    spotXagInrPaisePerTroyOz: nominalOzPaise,
    appliedDutyBps: config.indiaDutyBps,
    appliedSpreadBps: config.localBullionSpreadBps,
    silver999PaisePerGram: p999,
    silver990PaisePerGram: p990,
    silver925PaisePerGram: p925,
    isManualLock: 1,
    lockedByStaffId: args.staff.staffId,
    effectiveFromMs: nowMs,
    validUntilMs,
    createdAtMs: nowMs
  };

  await args.db.insert(metalRateSnapshots).values(row);

  const audit = await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "IBJA_RATE_LOCKED",
    entityType: "metal_rate_snapshots",
    entityId: snapshotId,
    after: {
      silver999PaisePerGram: p999,
      silver990PaisePerGram: p990,
      silver925PaisePerGram: p925,
      validUntilMs
    },
    requestId: args.requestId,
    nowMs
  });

  await purgeEdgeAndNotifyStorefront({
    env: args.env,
    executionCtx: args.executionCtx,
    namespaces: ["rates", "catalogue"],
    revalidate: {
      tags: ["pricing:metal-rate", "catalogue:products"]
    },
    nowMs
  });

  return {
    rate: mapCurrentMetalRate(row),
    auditEntryHash: audit.entryHash
  };
}

export async function createAdminTaxSchedule(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly executionCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly staff: AuthenticatedStaffContext;
  readonly input: CreateTaxScheduleRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<TaxScheduleDto> {
  const nowMs = args.nowMs ?? Date.now();
  const effectiveFromMs = Date.parse(args.input.effectiveFrom);
  const effectiveUntilMs =
    args.input.effectiveUntil !== null
      ? Date.parse(args.input.effectiveUntil)
      : null;

  if (
    effectiveUntilMs !== null &&
    effectiveUntilMs <= effectiveFromMs
  ) {
    throw new AppError(
      422,
      "UNPROCESSABLE_ENTITY",
      "effectiveUntil must be strictly after effectiveFrom"
    );
  }

  const id = `tax_${args.input.hsnCode}_${String(effectiveFromMs)}_${crypto.randomUUID().slice(0, 6)}`;
  await args.db.insert(taxRateSchedules).values({
    id,
    hsnCode: args.input.hsnCode,
    supplyKind: args.input.supplyKind,
    cgstBps: args.input.cgstBps,
    sgstBps: args.input.sgstBps,
    igstBps: args.input.igstBps,
    effectiveFromMs,
    effectiveUntilMs,
    description: args.input.description,
    createdAtMs: nowMs
  });

  const audit = await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "TAX_SCHEDULE_CREATED",
    entityType: "tax_rate_schedules",
    entityId: id,
    after: {
      hsnCode: args.input.hsnCode,
      supplyKind: args.input.supplyKind,
      cgstBps: args.input.cgstBps,
      sgstBps: args.input.sgstBps,
      igstBps: args.input.igstBps,
      effectiveFromMs
    },
    requestId: args.requestId,
    nowMs
  });

  await purgeEdgeAndNotifyStorefront({
    env: args.env,
    executionCtx: args.executionCtx,
    namespaces: ["catalogue"],
    revalidate: {
      tags: ["catalogue:products"]
    },
    nowMs
  });

  return {
    id,
    hsnCode: args.input.hsnCode,
    supplyKind: args.input.supplyKind,
    cgstBps: args.input.cgstBps,
    sgstBps: args.input.sgstBps,
    igstBps: args.input.igstBps,
    effectiveFrom: new Date(effectiveFromMs).toISOString(),
    effectiveUntil:
      effectiveUntilMs !== null ? new Date(effectiveUntilMs).toISOString() : null,
    description: args.input.description,
    auditEntryHash: audit.entryHash
  };
}
