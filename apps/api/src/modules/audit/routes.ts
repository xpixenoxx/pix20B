import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import {
  AuditChainVerifyResponseSchema,
  AuditLogPageResponseSchema,
  AuditLogQuerySchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { errRes, jsonRes } from "../../lib/openapi-helpers";
import { requireStaff } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  getAdminAuditLogPage,
  runAdminAuditChainVerification
} from "./service";

export const listAdminAuditLogsRoute = createRoute({
  method: "get",
  path: "/v1/admin/audit/logs",
  tags: ["Audit Ledger"],
  summary: "List audit logs",
  request: { query: AuditLogQuerySchema },
  responses: {
    200: jsonRes(AuditLogPageResponseSchema),
    400: errRes(),
    401: errRes(),
    403: errRes()
  }
});

export const verifyAdminAuditChainRoute = createRoute({
  method: "get",
  path: "/v1/admin/audit/verify",
  tags: ["Audit Ledger"],
  summary: "Verify audit chain",
  responses: {
    200: jsonRes(AuditChainVerifyResponseSchema),
    401: errRes(),
    403: errRes()
  }
});

export function registerAuditRoutes(app: OpenAPIHono<AppEnv>): void {
  app.use(
    "/v1/admin/audit/*",
    requireStaff({ allowedRoles: ["OWNER", "ADMIN", "AUDITOR"] })
  );

  app.openapi(listAdminAuditLogsRoute, async (c) => {
    const query = c.req.valid("query");
    const page = await getAdminAuditLogPage(c.env, query);
    return c.json(
      validateResponseContract(c, AuditLogPageResponseSchema, page),
      200
    );
  });

  app.openapi(verifyAdminAuditChainRoute, async (c) => {
    const report = await runAdminAuditChainVerification(c.env);
    return c.json(
      validateResponseContract(c, AuditChainVerifyResponseSchema, report),
      200
    );
  });
}
