import { desc } from "drizzle-orm";
import type { WorkerBindings } from "../../bindings";
import { createCoreDb, type CoreDb } from "../../db/core-client";
import { createOpsDb, type OpsDb } from "../../db/ops-client";
import { metalRateSnapshots } from "../../db/schema-core";
import { rateFeedAnomalies } from "../../db/schema-ops";
import {
  RateFeedError,
  evaluateRateTick,
  type MetalRateFeedPort,
  type RateTick
} from "../../integrations/metal-rates/port";
import { MetalpriceApiAdapter } from "../../integrations/metal-rates/metalpriceapi.adapter";
import { SecondarySpotAdapter } from "../../integrations/metal-rates/secondary-spot.adapter";
import { getComplianceConfig, getLatestRateSnapshot } from "./repository";

/** Free tier MetalpriceAPI = 100 requests/month -> default 8h (~90 calls/month). */
const DEFAULT_MIN_INTERVAL_MS = 8 * 60 * 60 * 1000;

export interface RateSyncDeps {
  readonly core: CoreDb;
  readonly ops: OpsDb;
  readonly primary: MetalRateFeedPort | null;
  readonly secondary: MetalRateFeedPort | null;
  readonly nowMs: number;
  /** When set, skip the sync if the latest snapshot is younger than this. */
  readonly minIntervalMs?: number;
}

export interface RateSyncResult {
  readonly published: boolean;
  readonly skipped: boolean;
  readonly snapshotId: string | null;
  readonly anomalyKinds: readonly string[];
}

interface AnomalyDraft {
  readonly feedSource: string;
  readonly anomalyKind:
    | "BELOW_COST_FLOOR"
    | "MAX_STEP_EXCEEDED"
    | "FEED_DIVERGENCE"
    | "UPSTREAM_TIMEOUT"
    | "SCHEMA_INVALID";
  readonly observed: number | null;
  readonly reference: number | null;
  readonly deviationBps: number | null;
  readonly details: Record<string, unknown>;
  readonly quarantine: boolean;
}

async function settle(
  port: MetalRateFeedPort | null,
  nowMs: number
): Promise<RateTick | RateFeedError | null> {
  if (!port) {
    return null;
  }
  try {
    return await port.fetchTick(nowMs);
  } catch (err) {
    if (err instanceof RateFeedError) {
      return err;
    }
    return new RateFeedError(port.source, "UPSTREAM_TIMEOUT", "Unexpected feed failure");
  }
}

async function recordAnomalies(
  ops: OpsDb,
  drafts: readonly AnomalyDraft[],
  nowMs: number
): Promise<void> {
  if (drafts.length === 0) {
    return;
  }
  await ops.insert(rateFeedAnomalies).values(
    drafts.map((d) => ({
      id: `anom_${crypto.randomUUID()}`,
      feedSource: d.feedSource,
      anomalyKind: d.anomalyKind,
      observed999PaisePerGram: d.observed,
      reference999PaisePerGram: d.reference,
      deviationBps: d.deviationBps,
      detailsJson: JSON.stringify(d.details),
      quarantinedForAdmin: d.quarantine ? 1 : 0,
      createdAtMs: nowMs
    }))
  );
}

/**
 * Fetches silver ticks, runs the 3-switch circuit breaker and publishes a new
 * metal_rate_snapshots row ONLY when every switch passes. Rejected ticks are logged in
 * DB_OPS_AUDIT.rate_feed_anomalies and the last valid snapshot stays active.
 */
export async function syncMetalRates(deps: RateSyncDeps): Promise<RateSyncResult> {
  const { core, ops, nowMs } = deps;
  const config = await getComplianceConfig(core);
  if (!config) {
    throw new Error("compliance_config is not initialised");
  }
  const last = await getLatestRateSnapshot(core);
  const [lastAnom] = await ops
    .select({ createdAtMs: rateFeedAnomalies.createdAtMs })
    .from(rateFeedAnomalies)
    .orderBy(desc(rateFeedAnomalies.createdAtMs))
    .limit(1);
  const lastAttemptMs = Math.max(
    last?.createdAtMs ?? 0,
    lastAnom?.createdAtMs ?? 0
  );

  if (
    deps.minIntervalMs !== undefined &&
    lastAttemptMs > 0 &&
    nowMs - lastAttemptMs < deps.minIntervalMs
  ) {
    return { published: false, skipped: true, snapshotId: null, anomalyKinds: [] };
  }

  const [primaryResult, secondaryResult] = await Promise.all([
    settle(deps.primary, nowMs),
    settle(deps.secondary, nowMs)
  ]);

  const drafts: AnomalyDraft[] = [];
  for (const result of [primaryResult, secondaryResult]) {
    if (result instanceof RateFeedError) {
      drafts.push({
        feedSource: result.source,
        anomalyKind: result.kind,
        observed: null,
        reference: null,
        deviationBps: null,
        details: { message: result.message },
        quarantine: false
      });
    }
  }

  const primaryTick = primaryResult && !(primaryResult instanceof RateFeedError) ? primaryResult : null;
  const secondaryTick = secondaryResult && !(secondaryResult instanceof RateFeedError) ? secondaryResult : null;

  // Failover: if the primary is down, a healthy secondary feed may publish on its own.
  const chosen = primaryTick ?? secondaryTick;
  if (!chosen) {
    await recordAnomalies(ops, drafts, nowMs);
    return { published: false, skipped: false, snapshotId: null, anomalyKinds: drafts.map((d) => d.anomalyKind) };
  }

  const decision = evaluateRateTick({
    primarySpotPaisePerOz: chosen.spotXagInrPaisePerTroyOz,
    secondarySpotPaisePerOz:
      primaryTick && secondaryTick ? secondaryTick.spotXagInrPaisePerTroyOz : null,
    last999PaisePerGram: last ? last.silver999PaisePerGram : null,
    config: {
      indiaDutyBps: config.indiaDutyBps,
      localBullionSpreadBps: config.localBullionSpreadBps,
      minCostFloor999PaisePerGram: config.minCostFloor999PaisePerGram,
      maxStepChangeBps: config.maxStepChangeBps,
      maxFeedDivergenceBps: config.maxFeedDivergenceBps
    }
  });

  if (!decision.approved) {
    for (const v of decision.violations) {
      drafts.push({
        feedSource: chosen.source,
        anomalyKind: v.kind,
        observed: v.observed999PaisePerGram,
        reference: v.reference999PaisePerGram,
        deviationBps: v.deviationBps,
        details: { spotXagInrPaisePerTroyOz: chosen.spotXagInrPaisePerTroyOz },
        quarantine: true
      });
    }
    await recordAnomalies(ops, drafts, nowMs);
    return { published: false, skipped: false, snapshotId: null, anomalyKinds: drafts.map((d) => d.anomalyKind) };
  }

  await recordAnomalies(ops, drafts, nowMs);
  const snapshotId = `rate_${String(nowMs)}_${crypto.randomUUID().slice(0, 8)}`;
  await core.insert(metalRateSnapshots).values({
    id: snapshotId,
    source: chosen.source,
    spotXagInrPaisePerTroyOz: chosen.spotXagInrPaisePerTroyOz,
    appliedDutyBps: config.indiaDutyBps,
    appliedSpreadBps: config.localBullionSpreadBps,
    silver999PaisePerGram: decision.rates.silver999PaisePerGram,
    silver990PaisePerGram: decision.rates.silver990PaisePerGram,
    silver925PaisePerGram: decision.rates.silver925PaisePerGram,
    isManualLock: 0,
    lockedByStaffId: null,
    effectiveFromMs: nowMs,
    validUntilMs: nowMs + config.rateSnapshotTtlMs,
    createdAtMs: nowMs
  });

  return {
    published: true,
    skipped: false,
    snapshotId,
    anomalyKinds: drafts.map((d) => d.anomalyKind)
  };
}

/** Cron entry point: builds real adapters from env. No-op when no API key is configured. */
export async function syncMetalRatesFromEnv(
  env: WorkerBindings,
  nowMs: number
): Promise<RateSyncResult | null> {
  if (!env.METALPRICE_API_KEY) {
    return null;
  }
  const parsedInterval = Number.parseInt(env.RATE_SYNC_MIN_INTERVAL_MS ?? "", 10);
  return syncMetalRates({
    core: createCoreDb(env),
    ops: createOpsDb(env),
    primary: new MetalpriceApiAdapter(env.METALPRICE_API_KEY),
    secondary: new SecondarySpotAdapter(),
    nowMs,
    minIntervalMs: Number.isSafeInteger(parsedInterval) && parsedInterval > 0
      ? parsedInterval
      : DEFAULT_MIN_INTERVAL_MS
  });
}
