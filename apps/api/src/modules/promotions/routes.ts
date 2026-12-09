import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { ActivePromotionsResponseSchema } from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { resolveWithEdgeSwr } from "../../lib/edge-cache";
import { validateResponseContract } from "../../middleware/response-contract";
import { getActiveStorefrontPromotions } from "./service";

export const listActivePromotionsRoute = createRoute({
  method: "get",
  path: "/v1/promotions/active",
  tags: ["Promotions"],
  summary:
    "List currently active Storefront promotions (Edge SWR cached, zero internal usage counters)",
  responses: {
    200: {
      description: "Active promotions",
      content: {
        "application/json": { schema: ActivePromotionsResponseSchema }
      }
    }
  }
});

export function registerPromotionsRoutes(app: OpenAPIHono<AppEnv>): void {
  app.openapi(listActivePromotionsRoute, async (c) => {
    const data = await resolveWithEdgeSwr(
      c,
      { namespace: "promotions", ttlSeconds: 60, swrSeconds: 300 },
      async () => {
        const db = createRequestCoreDb(c);
        const payload = await getActiveStorefrontPromotions(db, Date.now());
        return validateResponseContract(
          c,
          ActivePromotionsResponseSchema,
          payload
        );
      }
    );
    return c.json(data, 200);
  });
}
