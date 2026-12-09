import type { WorkerBindings } from "../bindings";
import {
  appendAuditLog,
  computeIndianFiscalYear,
  verifyAuditChain
} from "../lib/audit-chain";
import { writeSecurityEvent } from "../lib/security-events";
import { getGstSeriesIntegrity } from "../modules/invoicing/sequence.service";

const D1_SOFT_CAP_BYTES = 350 * 1024 * 1024; // 350 MB alert before 500 MB cap

export interface IntegrityAuditResult {
  readonly ok: boolean;
  readonly alerts: readonly string[];
  readonly coreBytes: number;
  readonly opsBytes: number;
  readonly auditChainValid: boolean;
  readonly auditTotalEntries: number;
  readonly gstGapCount: number;
  readonly staleAwaitingCount: number;
}

async function measureDbBytes(db: D1Database): Promise<number> {
  const res = await db.prepare("SELECT 1").run();
  const meta = res.meta as { size_after?: number } | undefined;
  return typeof meta?.size_after === "number" ? meta.size_after : 0;
}

export async function runIntegrityAudit(
  env: Pick<
    WorkerBindings,
    "DB_CORE" | "DB_OPS_AUDIT" | "INVOICE_SEQUENCE_DO"
  >,
  nowMs = Date.now()
): Promise<IntegrityAuditResult> {
  const alerts: string[] = [];

  const chain = await verifyAuditChain(env.DB_OPS_AUDIT);
  if (!chain.valid) {
    alerts.push(
      `AUDIT_CHAIN_BROKEN_AT_SEQ_${String(chain.tamperedSeq ?? 0)}:${chain.reason ?? "invalid"}`
    );
  }

  const [coreBytes, opsBytes] = await Promise.all([
    measureDbBytes(env.DB_CORE),
    measureDbBytes(env.DB_OPS_AUDIT)
  ]);
  if (coreBytes >= D1_SOFT_CAP_BYTES) {
    alerts.push(`DB_CORE_CAPACITY_ALERT:${String(coreBytes)}`);
  }
  if (opsBytes >= D1_SOFT_CAP_BYTES) {
    alerts.push(`DB_OPS_CAPACITY_ALERT:${String(opsBytes)}`);
  }

  const fy = computeIndianFiscalYear(nowMs);
  const storeRows = await env.DB_CORE.prepare(
    "SELECT DISTINCT gstin FROM stores WHERE is_active = 1"
  ).all<{ gstin: string }>();

  let gstGapCount = 0;
  for (const s of storeRows.results) {
    for (const kind of ["INVOICE", "CREDIT_NOTE"] as const) {
      const integrity = await getGstSeriesIntegrity(env, {
        kind,
        gstin: s.gstin,
        fiscalYear: fy
      });
      if (integrity.gaps.length > 0) {
        gstGapCount += integrity.gaps.length;
        alerts.push(
          `GST_SERIES_GAP:${s.gstin}:${kind}:${integrity.gaps.join(",")}`
        );
      }
    }
  }

  const staleRow = await env.DB_CORE.prepare(
    `SELECT COUNT(*) AS cnt FROM checkout_sessions
     WHERE status = 'AWAITING_PAYMENT' AND payment_expires_at_ms < ?`
  )
    .bind(nowMs - 15 * 60_000)
    .first<{ cnt: number }>();
  const staleAwaitingCount = staleRow?.cnt ?? 0;
  if (staleAwaitingCount > 0) {
    alerts.push(`STALE_AWAITING_SESSIONS:${String(staleAwaitingCount)}`);
  }

  if (alerts.length > 0) {
    await writeSecurityEvent(env.DB_OPS_AUDIT, {
      eventKind: "INTEGRITY_AUDIT_ALERT",
      severity: "HIGH",
      route: "/cron/integrity-audit",
      requestId: `audit_${String(nowMs)}`,
      nowMs,
      details: {
        alerts,
        coreBytes,
        opsBytes,
        auditChainValid: chain.valid,
        gstGapCount,
        staleAwaitingCount
      }
    });
  }

  await appendAuditLog(env.DB_OPS_AUDIT, {
    actorType: "SYSTEM",
    actorId: "integrity_auditor",
    action: "cron.integrity_audit",
    entityType: "system",
    entityId: "nightly_integrity",
    after: {
      ok: alerts.length === 0,
      alertCount: alerts.length,
      coreBytes,
      opsBytes,
      gstGapCount
    },
    requestId: `audit_${String(nowMs)}`,
    nowMs
  });

  return {
    ok: alerts.length === 0,
    alerts,
    coreBytes,
    opsBytes,
    auditChainValid: chain.valid,
    auditTotalEntries: chain.checkedRows,
    gstGapCount,
    staleAwaitingCount
  };
}
