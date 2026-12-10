import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  OrderDetailResponseSchema,
  OrderListQuerySchema,
  OrderPageResponseSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { AppError } from "../../lib/errors";
import { errRes, jsonRes } from "../../lib/openapi-helpers";
import { requireCustomer } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import { CanonicalInvoicePacketSchema } from "../invoicing/archive";
import {
  getCustomerOrderDetail,
  getCustomerOrderInvoicePacket,
  listCustomerOrders
} from "./service";

export const listCustomerOrdersRoute = createRoute({
  method: "get",
  path: "/v1/orders",
  tags: ["Orders"],
  summary: "List customer orders",
  request: { query: OrderListQuerySchema },
  responses: {
    200: jsonRes(OrderPageResponseSchema),
    400: errRes(),
    401: errRes(),
    403: errRes()
  }
});

export const getCustomerOrderDetailRoute = createRoute({
  method: "get",
  path: "/v1/orders/{orderId}",
  tags: ["Orders"],
  summary: "Get order detail",
  request: {
    params: z.strictObject({ orderId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(OrderDetailResponseSchema),
    401: errRes(),
    403: errRes(),
    404: errRes()
  }
});

export const getCustomerOrderInvoiceRoute = createRoute({
  method: "get",
  path: "/v1/orders/{orderId}/invoice",
  tags: ["Orders"],
  summary: "Get order invoice",
  request: {
    params: z.strictObject({ orderId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(CanonicalInvoicePacketSchema),
    401: errRes(),
    403: errRes(),
    404: errRes()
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
