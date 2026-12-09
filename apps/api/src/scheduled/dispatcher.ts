import type { WorkerBindings } from "../bindings";
import { reconcileStaleAwaitingCheckoutSessions } from "../modules/checkout/service";
import { processDueOutboxBatch } from "../modules/notifications/outbox.service";
import { syncMetalRatesFromEnv } from "../modules/pricing/rate-sync.service";
import { runArchivalCompaction } from "./archival-compactor";
import { runIntegrityAudit } from "./integrity-auditor";

// Single multiplexed every-5-minute cron dispatcher (< 3ms CPU budget).
// Domain jobs run with strict LIMIT 25 bounds and isolated error handling.
export async function dispatchScheduled(
  controller: ScheduledController,
  env: WorkerBindings,
  _ctx: ExecutionContext
): Promise<void> {
  const nowMs =
    typeof controller.scheduledTime === "number" && controller.scheduledTime > 0
      ? controller.scheduledTime
      : Date.now();
  if (env.ENVIRONMENT !== "test") {
    console.log(
      JSON.stringify({
        event: "scheduled.tick",
        cron: controller.cron,
        scheduledTime: controller.scheduledTime
      })
    );
  }

  // 1. Silver rate sync (throttled internally; no-op until METALPRICE_API_KEY is configured)
  try {
    const result = await syncMetalRatesFromEnv(env, nowMs);
    if (result && !result.skipped && env.ENVIRONMENT !== "test") {
      console.log(
        JSON.stringify({
          event: "rates.sync",
          published: result.published,
          snapshotId: result.snapshotId,
          anomalies: result.anomalyKinds
        })
      );
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "rates.sync.failed",
        errorName: err instanceof Error ? err.name : "UnknownError"
      })
    );
  }

  // 2. Bounded transactional notification outbox retry processor (LIMIT 25)
  try {
    await processDueOutboxBatch(env, nowMs, 25);
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "outbox.retry.failed",
        errorName: err instanceof Error ? err.name : "UnknownError"
      })
    );
  }

  // 3. Bounded stale AWAITING_PAYMENT Cashfree S2S reconciler (LIMIT 25)
  try {
    await reconcileStaleAwaitingCheckoutSessions(env, nowMs, 25);
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "checkout.reconcile.failed",
        errorName: err instanceof Error ? err.name : "UnknownError"
      })
    );
  }

  // 4. Bounded operational archival & idempotency pruning (LIMIT 25)
  try {
    await runArchivalCompaction(env, nowMs, 25);
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "archival.compact.failed",
        errorName: err instanceof Error ? err.name : "UnknownError"
      })
    );
  }

  // 5. Nightly Integrity Auditor at 03:30 IST (22:00-22:04 UTC)
  const d = new Date(nowMs);
  if (d.getUTCHours() === 22 && d.getUTCMinutes() < 5) {
    try {
      await runIntegrityAudit(env, nowMs);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "integrity.audit.failed",
          errorName: err instanceof Error ? err.name : "UnknownError"
        })
      );
    }
  }
}
