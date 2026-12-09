import type {
  AuditChainVerifyResponse,
  AuditLogPageResponse,
  AuditLogQuery
} from "@silver/api-contracts";
import type { WorkerBindings } from "../../bindings";
import { createOpsDb } from "../../db/ops-client";
import { verifyAuditChain } from "../../lib/audit-chain";
import { loadKeyring } from "../../lib/crypto-keyring";
import { decodeKeysetCursor, encodeKeysetCursor } from "../../lib/cursor";
import { mapAuditLogDto } from "./mapper";
import { listAuditLogsKeyset } from "./repository";

function buildAuditCursorScope(query: AuditLogQuery): string {
  return ["audit:logs", query.entityType ?? "*", query.entityId ?? "*"].join(
    "|"
  );
}

export async function getAdminAuditLogPage(
  env: Pick<WorkerBindings, "DB_OPS_AUDIT" | "KEYRING_JSON">,
  query: AuditLogQuery
): Promise<AuditLogPageResponse> {
  const keyring = await loadKeyring(env.KEYRING_JSON);
  const scope = buildAuditCursorScope(query);
  const decoded = query.cursor
    ? await decodeKeysetCursor(keyring, scope, query.cursor)
    : undefined;

  const opsDb = createOpsDb(env);
  const rows = await listAuditLogsKeyset(opsDb, {
    limitPlusOne: query.limit + 1,
    entityType: query.entityType,
    entityId: query.entityId,
    ...(decoded !== undefined ? { beforeSeq: decoded.sortMs } : {})
  });

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];

  const nextCursor =
    hasMore && lastRow
      ? await encodeKeysetCursor(keyring, scope, {
          sortMs: lastRow.seq,
          id: lastRow.id
        })
      : null;

  return {
    items: pageRows.map(mapAuditLogDto),
    nextCursor,
    hasMore
  };
}

export async function runAdminAuditChainVerification(
  env: Pick<WorkerBindings, "DB_OPS_AUDIT">
): Promise<AuditChainVerifyResponse> {
  return verifyAuditChain(env.DB_OPS_AUDIT);
}
