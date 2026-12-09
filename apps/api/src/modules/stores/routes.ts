import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CreateStoreRequestSchema,
  CreateTerminalPairingRequestSchema,
  CreateTerminalPairingResponseSchema,
  PairPosTerminalRequestSchema,
  PairPosTerminalResponseSchema,
  PosTerminalIdentityResponseSchema,
  StoreDtoSchema,
  StoreListResponseSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { AppError } from "../../lib/errors";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";
import { requireStaff, requireTerminal } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import { RateLimitLockedError } from "../staff/service";
import {
  createAdminStore,
  getAdminStores,
  issueTerminalPairingCode,
  pairPosTerminalWithCode,
  retirePosTerminal
} from "./service";

export const listAdminStoresRoute = createRoute({
  method: "get",
  path: "/v1/admin/stores",
  tags: ["Stores & POS Terminals"],
  summary: "List stores",
  responses: {
    200: jsonRes(StoreListResponseSchema),
    401: errRes(),
    403: errRes()
  }
});

export const createAdminStoreRoute = createRoute({
  method: "post",
  path: "/v1/admin/stores",
  tags: ["Stores & POS Terminals"],
  summary: "Create store",
  request: { body: jsonBody(CreateStoreRequestSchema) },
  responses: {
    201: jsonRes(StoreDtoSchema),
    400: errRes(),
    401: errRes(),
    403: errRes(),
    409: errRes()
  }
});

export const issueTerminalPairingRoute = createRoute({
  method: "post",
  path: "/v1/admin/stores/{storeId}/terminals",
  tags: ["Stores & POS Terminals"],
  summary: "Issue pairing code",
  request: {
    params: z.strictObject({ storeId: z.string().min(1).max(96) }),
    body: jsonBody(CreateTerminalPairingRequestSchema)
  },
  responses: {
    201: jsonRes(CreateTerminalPairingResponseSchema),
    401: errRes(),
    403: errRes(),
    404: errRes(),
    409: errRes()
  }
});

export const retireTerminalRoute = createRoute({
  method: "post",
  path: "/v1/admin/terminals/{terminalId}/retire",
  tags: ["Stores & POS Terminals"],
  summary: "Retire terminal",
  request: {
    params: z.strictObject({ terminalId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(PosTerminalIdentityResponseSchema),
    401: errRes(),
    403: errRes(),
    404: errRes()
  }
});

export const pairTerminalRoute = createRoute({
  method: "post",
  path: "/v1/pos/terminals/pair",
  tags: ["Stores & POS Terminals"],
  summary: "Pair POS terminal",
  request: { body: jsonBody(PairPosTerminalRequestSchema) },
  responses: {
    200: jsonRes(PairPosTerminalResponseSchema),
    400: errRes(),
    401: errRes(),
    409: errRes(),
    429: errRes()
  }
});

export const posTerminalMeRoute = createRoute({
  method: "get",
  path: "/v1/pos/terminals/me",
  tags: ["Stores & POS Terminals"],
  summary: "Get terminal identity",
  responses: {
    200: jsonRes(PosTerminalIdentityResponseSchema),
    401: errRes(),
    403: errRes()
  }
});

export function registerStoresRoutes(app: OpenAPIHono<AppEnv>): void {
  app.on(
    "GET",
    "/v1/admin/stores",
    requireStaff({
      allowedRoles: ["OWNER", "ADMIN", "STORE_MANAGER", "AUDITOR"]
    })
  );
  app.on(
    "POST",
    "/v1/admin/stores",
    requireStaff({ allowedRoles: ["OWNER", "ADMIN"] })
  );
  app.use(
    "/v1/admin/stores/:storeId/terminals",
    requireStaff({ allowedRoles: ["OWNER", "ADMIN", "STORE_MANAGER"] })
  );
  app.use(
    "/v1/admin/terminals/:terminalId/retire",
    requireStaff({
      allowedRoles: ["OWNER", "ADMIN"],
      requireFreshStepUp: true
    })
  );
  app.use("/v1/pos/terminals/me", requireTerminal());

  app.openapi(listAdminStoresRoute, async (c) => {
    const db = createRequestCoreDb(c);
    const list = await getAdminStores(db);
    return c.json(
      validateResponseContract(c, StoreListResponseSchema, list),
      200
    );
  });

  app.openapi(createAdminStoreRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const created = await createAdminStore({
      env: c.env,
      db,
      staff,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(validateResponseContract(c, StoreDtoSchema, created), 201);
  });

  app.openapi(issueTerminalPairingRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { storeId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const issued = await issueTerminalPairingCode({
      env: c.env,
      db,
      staff,
      storeId,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, CreateTerminalPairingResponseSchema, issued),
      201
    );
  });

  app.openapi(retireTerminalRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { terminalId } = c.req.valid("param");
    const db = createRequestCoreDb(c);
    const retired = await retirePosTerminal({
      env: c.env,
      db,
      staff,
      terminalId,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, PosTerminalIdentityResponseSchema, retired),
      200
    );
  });

  app.openapi(pairTerminalRoute, async (c) => {
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    try {
      const paired = await pairPosTerminalWithCode({
        env: c.env,
        db,
        input: body,
        requestId: c.get("requestId"),
        rawIp: c.req.header("cf-connecting-ip") ?? null
      });
      return c.json(
        validateResponseContract(c, PairPosTerminalResponseSchema, paired),
        200
      );
    } catch (err) {
      if (err instanceof RateLimitLockedError) {
        c.header("Retry-After", String(err.retryAfterSeconds));
      }
      throw err;
    }
  });

  app.openapi(posTerminalMeRoute, (c) => {
    const term = c.get("authTerminal");
    if (!term) {
      throw new AppError(401, "UNAUTHORIZED", "Terminal authentication required");
    }
    const payload = {
      terminalId: term.terminalId,
      storeId: term.storeId,
      terminalCode: term.terminalCode,
      status: "ACTIVE" as const
    };
    return c.json(
      validateResponseContract(c, PosTerminalIdentityResponseSchema, payload),
      200
    );
  });
}
