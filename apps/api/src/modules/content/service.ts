import type {
  CmsBlocksQuery,
  CmsContentBlockDto,
  CmsContentBlockListResponse
} from "@silver/api-contracts";
import type { CoreDb } from "../../db/core-client";
import { AppError } from "../../lib/errors";
import { mapCmsContentBlock } from "./mapper";
import {
  findPublishedCmsBlockBySlug,
  listPublishedCmsBlocks
} from "./repository";

export async function getStorefrontContentBlocks(
  db: CoreDb,
  query: CmsBlocksQuery
): Promise<CmsContentBlockListResponse> {
  const rows = await listPublishedCmsBlocks(db, query.sectionType);
  return {
    items: rows.map(mapCmsContentBlock)
  };
}

export async function getStorefrontContentBlockBySlug(
  db: CoreDb,
  slug: string
): Promise<CmsContentBlockDto> {
  const row = await findPublishedCmsBlockBySlug(db, slug);
  if (!row) {
    throw new AppError(404, "NOT_FOUND", "Content block was not found");
  }
  return mapCmsContentBlock(row);
}
