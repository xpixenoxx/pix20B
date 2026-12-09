import type { AuditLogEntryDto } from "@silver/api-contracts";
import type { AuditLogRow } from "./repository";

function parseJsonOrNull(raw: string | null): unknown {
  if (raw === null) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function mapAuditLogDto(row: AuditLogRow): AuditLogEntryDto {
  return {
    seq: row.seq,
    id: row.id,
    fiscalYear: row.fiscalYear,
    actorType: row.actorType,
    actorId: row.actorId,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    before: parseJsonOrNull(row.beforeJson),
    after: parseJsonOrNull(row.afterJson),
    requestId: row.requestId,
    prevHash: row.prevHash,
    entryHash: row.entryHash,
    createdAt: new Date(row.createdAtMs).toISOString()
  };
}
