import type { WorkerBindings } from "../bindings";
import { computeIndianFiscalYear, sha256Hex } from "../lib/audit-chain";

const EIGHTEEN_MONTHS_MS = 547 * 86_400_000;

export interface CompactionResult {
  readonly prunedIdempotencyKeys: number;
  readonly archivedSecurityEvents: number;
  readonly archivedWebhookEvents: number;
  readonly archiveKeys: readonly string[];
}

async function putOpsArchiveWorm(
  env: Pick<WorkerBindings, "ARCHIVE_VAULT">,
  r2Key: string,
  ndjson: string,
  rowCount: number
): Promise<void> {
  const sha256 = await sha256Hex(ndjson);
  const res = await env.ARCHIVE_VAULT.put(r2Key, ndjson, {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/x-ndjson; charset=utf-8" },
    customMetadata: { sha256, rowCount: String(rowCount) }
  });
  if (!res) {
    throw new Error(`WORM conflict writing ops archive ${r2Key}`);
  }
}

export async function runArchivalCompaction(
  env: Pick<WorkerBindings, "DB_OPS_AUDIT" | "ARCHIVE_VAULT">,
  nowMs = Date.now(),
  limit = 25
): Promise<CompactionResult> {
  const boundedLimit = Math.max(1, Math.min(limit, 25));
  const archiveKeys: string[] = [];

  const idemDel = await env.DB_OPS_AUDIT.prepare(
    `DELETE FROM idempotency_keys
     WHERE rowid IN (
       SELECT rowid FROM idempotency_keys WHERE expires_at_ms < ? LIMIT ?
     )`
  )
    .bind(nowMs, boundedLimit)
    .run();

  const cutoff18m = nowMs - EIGHTEEN_MONTHS_MS;
  const fy = computeIndianFiscalYear(nowMs);

  const secRows = await env.DB_OPS_AUDIT.prepare(
    `SELECT id, event_kind, severity, actor_id, ip_hash, route, request_id, details_json, created_at_ms
     FROM security_events
     WHERE created_at_ms < ?
     ORDER BY created_at_ms ASC
     LIMIT ?`
  )
    .bind(cutoff18m, boundedLimit)
    .all<{
      id: string;
      event_kind: string;
      severity: string;
      actor_id: string | null;
      ip_hash: string | null;
      route: string | null;
      request_id: string;
      details_json: string;
      created_at_ms: number;
    }>();

  let archivedSecurityEvents = 0;
  if (secRows.results.length > 0) {
    const key = `ops-archive/fy-${fy}/security-events-${String(nowMs)}-${crypto.randomUUID().slice(0, 8)}.ndjson`;
    const ndjson = secRows.results.map((r) => JSON.stringify(r)).join("\n") + "\n";
    await putOpsArchiveWorm(env, key, ndjson, secRows.results.length);
    archiveKeys.push(key);
    await env.DB_OPS_AUDIT.batch(
      secRows.results.map((r) =>
        env.DB_OPS_AUDIT.prepare("DELETE FROM security_events WHERE id = ?").bind(
          r.id
        )
      )
    );
    archivedSecurityEvents = secRows.results.length;
  }

  const webhookRows = await env.DB_OPS_AUDIT.prepare(
    `SELECT cf_event_id, event_type, cf_order_id, signature_verified, payload_sha256, processed_status, received_at_ms
     FROM payment_webhook_events
     WHERE received_at_ms < ?
     ORDER BY received_at_ms ASC
     LIMIT ?`
  )
    .bind(cutoff18m, boundedLimit)
    .all<{
      cf_event_id: string;
      event_type: string;
      cf_order_id: string;
      signature_verified: number;
      payload_sha256: string;
      processed_status: string;
      received_at_ms: number;
    }>();

  let archivedWebhookEvents = 0;
  if (webhookRows.results.length > 0) {
    const key = `ops-archive/fy-${fy}/payment-webhooks-${String(nowMs)}-${crypto.randomUUID().slice(0, 8)}.ndjson`;
    const ndjson =
      webhookRows.results.map((r) => JSON.stringify(r)).join("\n") + "\n";
    await putOpsArchiveWorm(env, key, ndjson, webhookRows.results.length);
    archiveKeys.push(key);
    await env.DB_OPS_AUDIT.batch(
      webhookRows.results.map((r) =>
        env.DB_OPS_AUDIT.prepare(
          "DELETE FROM payment_webhook_events WHERE cf_event_id = ?"
        ).bind(r.cf_event_id)
      )
    );
    archivedWebhookEvents = webhookRows.results.length;
  }

  return {
    prunedIdempotencyKeys: idemDel.meta.changes ?? 0,
    archivedSecurityEvents,
    archivedWebhookEvents,
    archiveKeys
  };
}
