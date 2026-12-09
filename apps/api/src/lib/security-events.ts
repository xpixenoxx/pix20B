import type { WorkerBindings } from "../bindings";
import type { SecurityEventKind, SecuritySeverity } from "../db/schema-ops";
import { sha256Hex } from "./audit-chain";

export interface RecordSecurityEventInput {
  readonly eventKind: SecurityEventKind;
  readonly severity: SecuritySeverity;
  readonly actorId?: string | null;
  readonly rawIp?: string | null;
  readonly route?: string | null;
  readonly requestId: string;
  readonly details?: Record<string, unknown>;
  readonly nowMs?: number;
}

export async function writeSecurityEvent(
  opsD1: D1Database,
  input: RecordSecurityEventInput
): Promise<void> {
  const nowMs = input.nowMs ?? Date.now();
  const ipHash =
    input.rawIp && input.rawIp.trim().length > 0
      ? (await sha256Hex(`silver:ip:${input.rawIp.trim()}`)).slice(0, 32)
      : null;

  await opsD1
    .prepare(
      `INSERT INTO security_events (
        id, event_kind, severity, actor_id, ip_hash, route, request_id, details_json, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      `sec_${String(nowMs)}_${crypto.randomUUID().slice(0, 8)}`,
      input.eventKind,
      input.severity,
      input.actorId ?? null,
      ipHash,
      input.route ?? null,
      input.requestId,
      JSON.stringify(input.details ?? {}),
      nowMs
    )
    .run();
}

export function dispatchSecurityEvent(
  env: Pick<WorkerBindings, "DB_OPS_AUDIT">,
  executionCtx: Pick<ExecutionContext, "waitUntil"> | undefined,
  input: RecordSecurityEventInput
): void {
  const promise = writeSecurityEvent(env.DB_OPS_AUDIT, input).catch(
    () => undefined
  );
  if (executionCtx) {
    try {
      executionCtx.waitUntil(promise);
      return;
    } catch {
      // Ignore missing execution context in isolated unit calls
    }
  }
}
