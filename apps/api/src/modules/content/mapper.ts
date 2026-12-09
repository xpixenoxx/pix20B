import type { CmsContentBlockDto } from "@silver/api-contracts";
import type { CmsBlockRow } from "./repository";

function parseJsonRecord(rawJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function mapCmsContentBlock(row: CmsBlockRow): CmsContentBlockDto {
  return {
    id: row.id,
    slug: row.slug,
    sectionType: row.sectionType,
    title: row.title,
    payload: parseJsonRecord(row.payloadJson),
    updatedAt: new Date(row.updatedAtMs).toISOString()
  };
}
