import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import {
  AuditChainVerifyResponseSchema,
  AuditLogPageResponseSchema,
  AuditLogQuerySchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { requireStaff } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  getAdminAuditLogPage,
  runAdminAuditChainVerification
} from "./service";

const errorContent = { "application/json": { schema: WireApiErrorSchema } };

export const listAdminAuditLogsRoute = createRoute({
  method: "get",
  path: "/v1/admin/audit/logs",
  tags: ["Audit Ledger"],
  summary:
    "Keyset-paginated SHA-256 hash-chained audit ledger (OWNER/ADMIN/AUDITOR)",
  request: {
    query: AuditLogQuerySchema
  },
  responses: {
    200: {
      description: "Audit log page",
      content: { "application/json": { schema: AuditLogPageResponseSchema } }
    },
    400: { description: "Invalid query or cursor", content: errorContent },
    401: { description: "Unauthorized", content: errorContent },
    403: { description: "Forbidden", content: errorContent }
  }
});

export const verifyAdminAuditChainRoute = createRoute({
  method: "get",
  path: "/v1/admin/audit/verify",
  tags: ["Audit Ledger"],
  summary:
    "Verify cryptographic SHA-256 prev_hash -> entry_hash integrity across DB_OPS_AUDIT.audit_logs",
  responses: {
    200: {
      description: "Chain integrity report",
      content: {
        "application/json": { schema: AuditChainVerifyResponseSchema }
      }
    },
    401: { description: "Unauthorized", content: errorContent },
    403: { description: "Forbidden", content: errorContent }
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
