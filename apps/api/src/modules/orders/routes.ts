import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  OrderDetailResponseSchema,
  OrderListQuerySchema,
  OrderPageResponseSchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { AppError } from "../../lib/errors";
import { requireCustomer } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import { CanonicalInvoicePacketSchema } from "../invoicing/archive";
import {
  getCustomerOrderDetail,
  getCustomerOrderInvoicePacket,
  listCustomerOrders
} from "./service";

const errorContent = { "application/json": { schema: WireApiErrorSchema } };

export const listCustomerOrdersRoute = createRoute({
  method: "get",
  path: "/v1/orders",
  tags: ["Orders"],
  summary:
    "Keyset-paginated authenticated customer order history (zero OFFSET, SQL Anti-IDOR)",
  request: {
    query: OrderListQuerySchema
  },
  responses: {
    200: {
      description: "Order summary page",
      content: { "application/json": { schema: OrderPageResponseSchema } }
    },
    400: { description: "Invalid query or cursor", content: errorContent },
    401: { description: "Unauthorized", content: errorContent },
    403: { description: "Actor mismatch", content: errorContent }
  }
});

export const getCustomerOrderDetailRoute = createRoute({
  method: "get",
  path: "/v1/orders/{orderId}",
  tags: ["Orders"],
  summary:
    "Order detail with frozen GST snapshot, encrypted address & WORM R2 references (Anti-IDOR)",
  request: {
    params: z.strictObject({ orderId: z.string().min(1).max(96) })
  },
  responses: {
    200: {
      description: "Full order detail",
      content: { "application/json": { schema: OrderDetailResponseSchema } }
    },
    401: { description: "Unauthorized", content: errorContent },
    403: { description: "Actor mismatch", content: errorContent },
    404: { description: "Order not found", content: errorContent }
  }
});

export const getCustomerOrderInvoiceRoute = createRoute({
  method: "get",
  path: "/v1/orders/{orderId}/invoice",
  tags: ["Orders"],
  summary:
    "Retrieve and SHA-256 verify canonical WORM GST Tax Invoice packet from R2 ARCHIVE_VAULT",
  request: {
    params: z.strictObject({ orderId: z.string().min(1).max(96) })
  },
  responses: {
    200: {
      description: "Verified CanonicalInvoicePacket JSON",
      content: { "application/json": { schema: CanonicalInvoicePacketSchema } }
    },
    401: { description: "Unauthorized", content: errorContent },
    403: { description: "Actor mismatch", content: errorContent },
    404: { description: "Order not found", content: errorContent }
  }
});

export function registerOrderRoutes(app: OpenAPIHono<AppEnv>): void {
  app.use("/v1/orders", requireCustomer());
  app.use("/v1/orders/*", requireCustomer());

  app.openapi(listCustomerOrdersRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const query = c.req.valid("query");
    const db = createRequestCoreDb(c);
    const page = await listCustomerOrders({
      env: c.env,
      db,
      customerId: auth.customerId,
      query
    });
    return c.json(
      validateResponseContract(c, OrderPageResponseSchema, page),
      200
    );
  });

  app.openapi(getCustomerOrderDetailRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { orderId } = c.req.valid("param");
    const db = createRequestCoreDb(c);
    const detail = await getCustomerOrderDetail({
      env: c.env,
      db,
      customerId: auth.customerId,
      orderId
    });
    return c.json(
      validateResponseContract(c, OrderDetailResponseSchema, detail),
      200
    );
  });

  app.openapi(getCustomerOrderInvoiceRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { orderId } = c.req.valid("param");
    const db = createRequestCoreDb(c);
    const packet = await getCustomerOrderInvoicePacket({
      env: c.env,
      db,
      customerId: auth.customerId,
      orderId
    });
    return c.json(
      validateResponseContract(c, CanonicalInvoicePacketSchema, packet),
      200
    );
  });
}
