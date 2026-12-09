import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CmsBlocksQuerySchema,
  CmsContentBlockDtoSchema,
  CmsContentBlockListResponseSchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { resolveWithEdgeSwr } from "../../lib/edge-cache";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  getStorefrontContentBlockBySlug,
  getStorefrontContentBlocks
} from "./service";

const errorContent = {
  "application/json": { schema: WireApiErrorSchema }
};

export const listContentBlocksRoute = createRoute({
  method: "get",
  path: "/v1/content/blocks",
  tags: ["Content"],
  summary:
    "List published headless CMS blocks (banners, purity guides, policies — Edge SWR cached)",
  request: {
    query: CmsBlocksQuerySchema
  },
  responses: {
    200: {
      description: "Published CMS blocks",
      content: {
        "application/json": { schema: CmsContentBlockListResponseSchema }
      }
    },
    400: { description: "Invalid query parameters", content: errorContent }
  }
});

export const getContentBlockBySlugRoute = createRoute({
  method: "get",
  path: "/v1/content/blocks/{slug}",
  tags: ["Content"],
  summary: "Fetch a single published headless CMS block by slug",
  request: {
    params: z.strictObject({
      slug: z.string().min(1).max(160)
    })
  },
  responses: {
    200: {
      description: "Published CMS block",
      content: { "application/json": { schema: CmsContentBlockDtoSchema } }
    },
    404: { description: "Content block not found", content: errorContent }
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
