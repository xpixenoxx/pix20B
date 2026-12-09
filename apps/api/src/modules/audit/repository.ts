import { and, desc, eq, lt } from "drizzle-orm";
import type { OpsDb } from "../../db/ops-client";
import { auditLogs } from "../../db/schema-ops";

export type AuditLogRow = typeof auditLogs.$inferSelect;

export interface AuditKeysetFilter {
  readonly limitPlusOne: number;
  readonly entityType?: string;
  readonly entityId?: string;
  readonly beforeSeq?: number;
}

export async function listAuditLogsKeyset(
  opsDb: OpsDb,
  filter: AuditKeysetFilter
): Promise<AuditLogRow[]> {
  const conditions = [];
  if (filter.entityType) {
    conditions.push(eq(auditLogs.entityType, filter.entityType));
  }
  if (filter.entityId) {
    conditions.push(eq(auditLogs.entityId, filter.entityId));
  }
  if (filter.beforeSeq !== undefined) {
    conditions.push(lt(auditLogs.seq, filter.beforeSeq));
  }

  return opsDb
    .select()
    .from(auditLogs)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(auditLogs.seq))
    .limit(filter.limitPlusOne);
}
