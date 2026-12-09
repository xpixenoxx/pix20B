import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  AdminTaggedPieceDtoSchema,
  HallmarkRecordInputSchema,
  InventoryBalanceDtoSchema,
  ProductAvailabilityQuerySchema,
  ProductAvailabilityResponseSchema,
  RegisterTaggedPieceRequestSchema,
  SetInventoryBalanceRequestSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { resolveWithEdgeSwr } from "../../lib/edge-cache";
import { AppError } from "../../lib/errors";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";
import { requireStaff } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  attachPieceHallmarkRecord,
  registerAdminTaggedPiece,
  setAdminInventoryBalance
} from "./admin.service";
import { getProductAvailabilityBySlug } from "./service";

export const getProductAvailabilityRoute = createRoute({
  method: "get",
  path: "/v1/inventory/availability",
  tags: ["Inventory"],
  summary: "Get stock availability",
  request: { query: ProductAvailabilityQuerySchema },
  responses: {
    200: jsonRes(ProductAvailabilityResponseSchema),
    400: errRes(),
    404: errRes(),
    503: errRes()
  }
});

export function registerInventoryRoutes(app: OpenAPIHono<AppEnv>): void {
  app.openapi(getProductAvailabilityRoute, async (c) => {
    const { productSlug } = c.req.valid("query");
    const data = await resolveWithEdgeSwr(
      c,
      { namespace: "catalogue", ttlSeconds: 15, swrSeconds: 45 },
      async () => {
        const db = createRequestCoreDb(c);
        const availability = await getProductAvailabilityBySlug(
          db,
          productSlug,
          Date.now()
        );
        return validateResponseContract(
          c,
          ProductAvailabilityResponseSchema,
          availability
        );
      }
    );
    return c.json(data, 200);
  });

  // ---- GATE-06 Admin Inventory Balances, Barcoded Pieces & BIS Hallmarks ----
  const setBalanceRoute = createRoute({
    method: "post",
    path: "/v1/admin/inventory/balances",
    tags: ["Admin Inventory & Hallmarks"],
    summary: "Set inventory balance",
    request: { body: jsonBody(SetInventoryBalanceRequestSchema) },
    responses: {
      200: jsonRes(InventoryBalanceDtoSchema),
      401: errRes(),
      403: errRes(),
      404: errRes()
    }
  });

  const registerPieceRoute = createRoute({
    method: "post",
    path: "/v1/admin/inventory/pieces",
    tags: ["Admin Inventory & Hallmarks"],
    summary: "Register tagged piece",
    request: { body: jsonBody(RegisterTaggedPieceRequestSchema) },
    responses: {
      201: jsonRes(AdminTaggedPieceDtoSchema),
      400: errRes(),
      401: errRes(),
      403: errRes(),
      404: errRes(),
      409: errRes(),
      422: errRes()
    }
  });

  const attachHallmarkRoute = createRoute({
    method: "post",
    path: "/v1/admin/inventory/pieces/{pieceId}/hallmark",
    tags: ["Admin Inventory & Hallmarks"],
    summary: "Attach piece hallmark",
    request: {
      params: z.strictObject({ pieceId: z.string().min(1).max(96) }),
      body: jsonBody(HallmarkRecordInputSchema)
    },
    responses: {
      201: jsonRes(AdminTaggedPieceDtoSchema),
      401: errRes(),
      403: errRes(),
      404: errRes(),
      409: errRes()
    }
  });

  app.use(
    "/v1/admin/inventory/balances",
    requireStaff({
      allowedRoles: ["OWNER", "ADMIN", "CATALOGUE_MANAGER", "STORE_MANAGER"]
    })
  );
  app.on(
    "POST",
    "/v1/admin/inventory/pieces",
    requireStaff({
      allowedRoles: ["OWNER", "ADMIN", "CATALOGUE_MANAGER", "STORE_MANAGER"]
    })
  );
  app.use(
    "/v1/admin/inventory/pieces/:pieceId/hallmark",
    requireStaff({
      allowedRoles: ["OWNER", "ADMIN", "CATALOGUE_MANAGER"]
    })
  );

  app.openapi(setBalanceRoute, async (c) => {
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
    const updated = await setAdminInventoryBalance({
      env: c.env,
      db,
      executionCtx: execCtx,
      staff,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, InventoryBalanceDtoSchema, updated),
      200
    );
  });

  app.openapi(registerPieceRoute, async (c) => {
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
    const registered = await registerAdminTaggedPiece({
      env: c.env,
      db,
      executionCtx: execCtx,
      staff,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, AdminTaggedPieceDtoSchema, registered),
      201
    );
  });

  app.openapi(attachHallmarkRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { pieceId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    let execCtx: Pick<ExecutionContext, "waitUntil"> | undefined;
    try {
      execCtx = c.executionCtx;
    } catch {
      execCtx = undefined;
    }
    const updated = await attachPieceHallmarkRecord({
      env: c.env,
      db,
      executionCtx: execCtx,
      staff,
      pieceId,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, AdminTaggedPieceDtoSchema, updated),
      201
    );
  });
}
