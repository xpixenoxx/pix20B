import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import {
  AdminIbjaRateLockRequestSchema,
  AdminIbjaRateLockResponseSchema,
  CreateTaxScheduleRequestSchema,
  CurrentMetalRateResponseSchema,
  PricingQuoteRequestSchema,
  PricingQuoteResponseSchema,
  TaxScheduleDtoSchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { resolveWithEdgeSwr } from "../../lib/edge-cache";
import { AppError } from "../../lib/errors";
import { requireStaff } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  createAdminTaxSchedule,
  publishAdminIbjaRateLock
} from "./admin.service";
import { buildQuote, getCurrentRateForStorefront } from "./service";

const errorContent = {
  "application/json": { schema: WireApiErrorSchema }
};

export const currentMetalRateRoute = createRoute({
  method: "get",
  path: "/v1/pricing/rates/current",
  tags: ["Pricing"],
  summary:
    "Active Indian 999/990/925 silver rate snapshot per gram in paise (Edge SWR cached)",
  responses: {
    200: {
      description: "Active silver rate snapshot",
      content: {
        "application/json": { schema: CurrentMetalRateResponseSchema }
      }
    },
    503: { description: "Rate snapshot not initialised", content: errorContent }
  }
});

export const pricingQuoteRoute = createRoute({
  method: "post",
  path: "/v1/pricing/quote",
  tags: ["Pricing"],
  summary:
    "Stateless authoritative price quote (silver value, making, stone, promo, GST) in integer paise",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: PricingQuoteRequestSchema } }
    }
  },
  responses: {
    200: {
      description: "Authoritative quote with ordered adjustments[]",
      content: { "application/json": { schema: PricingQuoteResponseSchema } }
    },
    400: { description: "Validation error", content: errorContent },
    409: { description: "Rate snapshot expired", content: errorContent },
    422: {
      description: "Unavailable item or unserviceable pincode",
      content: errorContent
    },
    503: {
      description: "Pricing configuration unavailable",
      content: errorContent
    }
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
    summary:
      "Publish manual IBJA silver rate lock (OWNER/ADMIN; below cost floor requires OWNER + <5m step-up)",
    request: {
      body: {
        required: true,
        content: {
          "application/json": { schema: AdminIbjaRateLockRequestSchema }
        }
      }
    },
    responses: {
      201: {
        description: "Locked rate snapshot + audit hash",
        content: {
          "application/json": { schema: AdminIbjaRateLockResponseSchema }
        }
      },
      400: { description: "Validation error", content: errorContent },
      401: { description: "Unauthorized", content: errorContent },
      403: { description: "Forbidden or step-up required", content: errorContent }
    }
  });

  const adminTaxScheduleRoute = createRoute({
    method: "post",
    path: "/v1/admin/pricing/tax-schedules",
    tags: ["Admin Pricing"],
    summary: "Insert effective-dated GST schedule row (zero hardcoded tax %)",
    request: {
      body: {
        required: true,
        content: {
          "application/json": { schema: CreateTaxScheduleRequestSchema }
        }
      }
    },
    responses: {
      201: {
        description: "Created GST schedule",
        content: { "application/json": { schema: TaxScheduleDtoSchema } }
      },
      400: { description: "Validation error", content: errorContent },
      401: { description: "Unauthorized", content: errorContent },
      403: { description: "Forbidden", content: errorContent },
      422: { description: "Invalid effective date range", content: errorContent }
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
