import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import {
  AdminIbjaRateLockRequestSchema,
  AdminIbjaRateLockResponseSchema,
  CreateTaxScheduleRequestSchema,
  CurrentMetalRateResponseSchema,
  PricingQuoteRequestSchema,
  PricingQuoteResponseSchema,
  TaxScheduleDtoSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { resolveWithEdgeSwr } from "../../lib/edge-cache";
import { AppError } from "../../lib/errors";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";
import { requireStaff } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  createAdminTaxSchedule,
  publishAdminIbjaRateLock
} from "./admin.service";
import { buildQuote, getCurrentRateForStorefront } from "./service";

export const currentMetalRateRoute = createRoute({
  method: "get",
  path: "/v1/pricing/rates/current",
  tags: ["Pricing"],
  summary: "Get silver rate",
  responses: {
    200: jsonRes(CurrentMetalRateResponseSchema),
    503: errRes()
  }
});

export const pricingQuoteRoute = createRoute({
  method: "post",
  path: "/v1/pricing/quote",
  tags: ["Pricing"],
  summary: "Compute quote",
  request: { body: jsonBody(PricingQuoteRequestSchema) },
  responses: {
    200: jsonRes(PricingQuoteResponseSchema),
    400: errRes(),
    409: errRes(),
    422: errRes(),
    503: errRes()
  }
});

export function registerPricingRoutes(app: OpenAPIHono<AppEnv>): void {
  app.openapi(currentMetalRateRoute, async (c) => {
    const data = await resolveWithEdgeSwr(
      c,
      { namespace: "rates", ttlSeconds: 30, swrSeconds: 120 },
      async () => {
        const db = createRequestCoreDb(c);
        const rate = await getCurrentRateForStorefront(db, Date.now());
        return validateResponseContract(c, CurrentMetalRateResponseSchema, rate);
      }
    );
    return c.json(data, 200);
  });

  app.openapi(pricingQuoteRoute, async (c) => {
    const body = c.req.valid("json");
    const quote = await buildQuote(c.env, body, Date.now());
    return c.json(
      validateResponseContract(c, PricingQuoteResponseSchema, quote),
      200
    );
  });

  // ---- GATE-06 Admin Pricing Rules & IBJA Rate Lock ----
  const adminIbjaLockRoute = createRoute({
    method: "post",
    path: "/v1/admin/pricing/rates/ibja-lock",
    tags: ["Admin Pricing"],
    summary: "Lock IBJA rate",
    request: { body: jsonBody(AdminIbjaRateLockRequestSchema) },
    responses: {
      201: jsonRes(AdminIbjaRateLockResponseSchema),
      400: errRes(),
      401: errRes(),
      403: errRes()
    }
  });

  const adminTaxScheduleRoute = createRoute({
    method: "post",
    path: "/v1/admin/pricing/tax-schedules",
    tags: ["Admin Pricing"],
    summary: "Create tax schedule",
    request: { body: jsonBody(CreateTaxScheduleRequestSchema) },
    responses: {
      201: jsonRes(TaxScheduleDtoSchema),
      400: errRes(),
      401: errRes(),
      403: errRes(),
      422: errRes()
    }
  });

  app.use(
    "/v1/admin/pricing/*",
    requireStaff({ allowedRoles: ["OWNER", "ADMIN"] })
  );

  app.openapi(adminIbjaLockRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    let execCtx: Pick<ExecutionContext, "waitUntil"> | undefined;
    try {
      execCtx = c.executionCtx;
    } catch {
      execCtx = undefined;
    }
    const locked = await publishAdminIbjaRateLock({
      env: c.env,
      db,
      executionCtx: execCtx,
      staff,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, AdminIbjaRateLockResponseSchema, locked),
      201
    );
  });

  app.openapi(adminTaxScheduleRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    let execCtx: Pick<ExecutionContext, "waitUntil"> | undefined;
    try {
      execCtx = c.executionCtx;
    } catch {
      execCtx = undefined;
    }
    const created = await createAdminTaxSchedule({
      env: c.env,
      db,
      executionCtx: execCtx,
      staff,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, TaxScheduleDtoSchema, created),
      201
    );
  });
}
