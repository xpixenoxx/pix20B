import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import {
  IssueRefundRequestSchema,
  IssueRefundResponseSchema,
  REQUEST_HEADERS
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { AppError } from "../../lib/errors";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";
import { requireStaff } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import { issueRefundForReturn } from "./service";

export const adminIssueRefundRoute = createRoute({
  method: "post",
  path: "/v1/admin/refunds",
  tags: ["Admin", "Refunds"],
  summary: "Issue refund & credit note",
  request: {
    body: jsonBody(IssueRefundRequestSchema)
  },
  responses: {
    201: jsonRes(IssueRefundResponseSchema),
    401: errRes(),
    403: errRes(),
    409: errRes()
  }
});

export function registerRefundRoutes(app: OpenAPIHono<AppEnv>): void {
  app.use(
    "/v1/admin/refunds",
    requireStaff({ allowedRoles: ["OWNER", "ADMIN", "STORE_MANAGER"] })
  );

  app.openapi(adminIssueRefundRoute, async (c) => {
    const idempotencyKey = c.req.header(REQUEST_HEADERS.IDEMPOTENCY_KEY);
    if (!idempotencyKey || idempotencyKey.trim().length < 8) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        "Idempotency-Key header is required"
      );
    }
    const staff = c.get("authStaff")!;
    const out = await issueRefundForReturn({
      env: c.env,
      staffId: staff.staffId,
      staffRole: staff.role,
      idempotencyKey: idempotencyKey.trim(),
      input: c.req.valid("json"),
      requestId: c.get("requestId"),
      rawIp: c.req.header("cf-connecting-ip") ?? null
    });
    return c.json(validateResponseContract(c, IssueRefundResponseSchema, out), 201);
  });
}
