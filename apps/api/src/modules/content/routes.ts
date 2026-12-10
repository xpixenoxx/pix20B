import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CmsBlocksQuerySchema,
  CmsContentBlockDtoSchema,
  CmsContentBlockListResponseSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { resolveWithEdgeSwr } from "../../lib/edge-cache";
import { errRes, jsonRes } from "../../lib/openapi-helpers";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  getStorefrontContentBlockBySlug,
  getStorefrontContentBlocks
} from "./service";

export const listContentBlocksRoute = createRoute({
  method: "get",
  path: "/v1/content/blocks",
  tags: ["Content"],
  summary: "List CMS blocks",
  request: { query: CmsBlocksQuerySchema },
  responses: {
    200: jsonRes(CmsContentBlockListResponseSchema),
    400: errRes()
  }
});

export const getContentBlockBySlugRoute = createRoute({
  method: "get",
  path: "/v1/content/blocks/{slug}",
  tags: ["Content"],
  summary: "Get CMS block",
  request: {
    params: z.strictObject({ slug: z.string().min(1).max(160) })
  },
  responses: {
    200: jsonRes(CmsContentBlockDtoSchema),
    404: errRes()
  }
});

export function registerContentRoutes(app: OpenAPIHono<AppEnv>): void {
  app.openapi(listContentBlocksRoute, async (c) => {
    const query = c.req.valid("query");
    const data = await resolveWithEdgeSwr(
      c,
      { namespace: "content", ttlSeconds: 60, swrSeconds: 300 },
      async () => {
        const db = createRequestCoreDb(c);
        const payload = await getStorefrontContentBlocks(db, query);
        return validateResponseContract(
          c,
          CmsContentBlockListResponseSchema,
          payload
        );
      }
    );
    return c.json(data, 200);
  });

  app.openapi(getContentBlockBySlugRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const data = await resolveWithEdgeSwr(
      c,
      { namespace: "content", ttlSeconds: 60, swrSeconds: 300 },
      async () => {
        const db = createRequestCoreDb(c);
        const block = await getStorefrontContentBlockBySlug(db, slug);
        return validateResponseContract(c, CmsContentBlockDtoSchema, block);
      }
    );
    return c.json(data, 200);
  });
}
