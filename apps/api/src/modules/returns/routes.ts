import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CreateReturnRequestSchema,
  QcDecisionRequestSchema,
  ReceiveQuarantineRequestSchema,
  ReturnItemSchema,
  ReturnListResponseSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";
import { requireCustomer, requireStaff } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  decideReturnQc,
  listCustomerReturns,
  receiveReturnIntoQuarantine,
  requestReturn
} from "./service";

const ReturnParamSchema = z.strictObject({ returnId: z.string().min(1) });
const ListReturnsQuerySchema = z.strictObject({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20)
});

export const customerCreateReturnRoute = createRoute({
  method: "post",
  path: "/v1/returns",
  tags: ["Returns"],
  summary: "Create return",
  request: { body: jsonBody(CreateReturnRequestSchema) },
  responses: {
    201: jsonRes(ReturnItemSchema),
    401: errRes(),
    404: errRes(),
    422: errRes()
  }
});

export const customerListReturnsRoute = createRoute({
  method: "get",
  path: "/v1/returns",
  tags: ["Returns"],
  summary: "List returns",
  request: { query: ListReturnsQuerySchema },
  responses: {
    200: jsonRes(ReturnListResponseSchema),
    401: errRes()
  }
});

export const adminCreateReturnRoute = createRoute({
  method: "post",
  path: "/v1/admin/returns",
  tags: ["Admin", "Returns"],
  summary: "Staff create return",
  request: { body: jsonBody(CreateReturnRequestSchema) },
  responses: {
    201: jsonRes(ReturnItemSchema),
    401: errRes(),
    403: errRes()
  }
});

export const adminReceiveQuarantineRoute = createRoute({
  method: "post",
  path: "/v1/admin/returns/{returnId}/receive-quarantine",
  tags: ["Admin", "Returns"],
  summary: "Receive return quarantine",
  request: {
    params: ReturnParamSchema,
    body: jsonBody(ReceiveQuarantineRequestSchema)
  },
  responses: {
    200: jsonRes(ReturnItemSchema),
    422: errRes()
  }
});

export const adminQcDecisionRoute = createRoute({
  method: "post",
  path: "/v1/admin/returns/{returnId}/qc",
  tags: ["Admin", "Returns"],
  summary: "Record QC decision",
  request: {
    params: ReturnParamSchema,
    body: jsonBody(QcDecisionRequestSchema)
  },
  responses: {
    200: jsonRes(ReturnItemSchema),
    409: errRes()
  }
});

export function registerReturnRoutes(app: OpenAPIHono<AppEnv>): void {
  app.use("/v1/returns", requireCustomer());
  app.use(
    "/v1/admin/returns",
    requireStaff({ allowedRoles: ["OWNER", "ADMIN", "STORE_MANAGER", "CASHIER"] })
  );
  app.use(
    "/v1/admin/returns/:returnId/receive-quarantine",
    requireStaff({ allowedRoles: ["OWNER", "ADMIN", "STORE_MANAGER", "CASHIER"] })
  );
  app.use(
    "/v1/admin/returns/:returnId/qc",
    requireStaff({ allowedRoles: ["OWNER", "ADMIN", "STORE_MANAGER"] })
  );

  app.openapi(customerCreateReturnRoute, async (c) => {
    const auth = c.get("authCustomer")!;
    const out = await requestReturn({
      env: c.env,
      actorType: "CUSTOMER",
      actorId: auth.customerId,
      input: c.req.valid("json"),
      requestId: c.get("requestId")
    });
    return c.json(validateResponseContract(c, ReturnItemSchema, out), 201);
  });

  app.openapi(customerListReturnsRoute, async (c) => {
    const auth = c.get("authCustomer")!;
    const q = c.req.valid("query");
    const out = await listCustomerReturns({
      env: c.env,
      customerId: auth.customerId,
      cursor: q.cursor,
      limit: q.limit
    });
    return c.json(validateResponseContract(c, ReturnListResponseSchema, out), 200);
  });

  app.openapi(adminCreateReturnRoute, async (c) => {
    const staff = c.get("authStaff")!;
    const out = await requestReturn({
      env: c.env,
      actorType: "STAFF",
      actorId: staff.staffId,
      input: c.req.valid("json"),
      requestId: c.get("requestId")
    });
    return c.json(validateResponseContract(c, ReturnItemSchema, out), 201);
  });

  app.openapi(adminReceiveQuarantineRoute, async (c) => {
    const staff = c.get("authStaff")!;
    const { returnId } = c.req.valid("param");
    const out = await receiveReturnIntoQuarantine({
      env: c.env,
      staffId: staff.staffId,
      returnId,
      input: c.req.valid("json"),
      requestId: c.get("requestId")
    });
    return c.json(validateResponseContract(c, ReturnItemSchema, out), 200);
  });

  app.openapi(adminQcDecisionRoute, async (c) => {
    const staff = c.get("authStaff")!;
    const { returnId } = c.req.valid("param");
    const out = await decideReturnQc({
      env: c.env,
      staffId: staff.staffId,
      returnId,
      input: c.req.valid("json"),
      requestId: c.get("requestId")
    });
    return c.json(validateResponseContract(c, ReturnItemSchema, out), 200);
  });
}
