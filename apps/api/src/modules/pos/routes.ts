import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  ClosePosShiftRequestSchema,
  CreatePosBillRequestSchema,
  OpenPosShiftRequestSchema,
  PosBillResponseSchema,
  PosCashMovementDtoSchema,
  PosScanResponseSchema,
  PosShiftDtoSchema,
  REQUEST_HEADERS,
  RecordCashMovementRequestSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { AppError } from "../../lib/errors";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";
import {
  requirePosOperator,
  requireTerminal
} from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  closePosShift,
  createPosBill,
  getCurrentPosShift,
  openPosShift,
  recordPosCashMovement,
  scanPosBarcode
} from "./service";

export const openPosShiftRoute = createRoute({
  method: "post",
  path: "/v1/pos/shifts/open",
  tags: ["POS"],
  summary: "Open POS shift",
  request: { body: jsonBody(OpenPosShiftRequestSchema) },
  responses: {
    201: jsonRes(PosShiftDtoSchema),
    401: errRes(),
    403: errRes(),
    409: errRes()
  }
});

export const currentPosShiftRoute = createRoute({
  method: "get",
  path: "/v1/pos/shifts/current",
  tags: ["POS"],
  summary: "Get active shift",
  responses: {
    200: jsonRes(PosShiftDtoSchema),
    404: errRes()
  }
});

export const recordCashMovementRoute = createRoute({
  method: "post",
  path: "/v1/pos/shifts/{shiftId}/cash-movements",
  tags: ["POS"],
  summary: "Record cash movement",
  request: {
    params: z.strictObject({ shiftId: z.string().min(1).max(96) }),
    body: jsonBody(RecordCashMovementRequestSchema)
  },
  responses: {
    201: jsonRes(PosCashMovementDtoSchema),
    409: errRes(),
    422: errRes()
  }
});

export const closePosShiftRoute = createRoute({
  method: "post",
  path: "/v1/pos/shifts/{shiftId}/close",
  tags: ["POS"],
  summary: "Close POS shift",
  request: {
    params: z.strictObject({ shiftId: z.string().min(1).max(96) }),
    body: jsonBody(ClosePosShiftRequestSchema)
  },
  responses: {
    200: jsonRes(PosShiftDtoSchema),
    409: errRes()
  }
});

export const scanPosBarcodeRoute = createRoute({
  method: "get",
  path: "/v1/pos/scan/{code}",
  tags: ["POS"],
  summary: "Scan POS barcode",
  request: {
    params: z.strictObject({ code: z.string().min(1).max(64) })
  },
  responses: {
    200: jsonRes(PosScanResponseSchema),
    404: errRes(),
    409: errRes()
  }
});

export const createPosBillRoute = createRoute({
  method: "post",
  path: "/v1/pos/bills",
  tags: ["POS"],
  summary: "Create POS bill",
  request: { body: jsonBody(CreatePosBillRequestSchema) },
  responses: {
    201: jsonRes(PosBillResponseSchema),
    400: errRes(),
    409: errRes(),
    422: errRes()
  }
});

export function registerPosRoutes(app: OpenAPIHono<AppEnv>): void {
  const posPaths = [
    "/v1/pos/shifts",
    "/v1/pos/shifts/*",
    "/v1/pos/scan/*",
    "/v1/pos/bills"
  ];
  for (const p of posPaths) {
    app.use(p, requireTerminal());
    app.use(p, requirePosOperator());
  }

  app.openapi(openPosShiftRoute, async (c) => {
    const terminal = c.get("authTerminal");
    const staff = c.get("authStaff");
    if (!terminal || !staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const shift = await openPosShift({
      env: c.env,
      db,
      terminal,
      staff,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(validateResponseContract(c, PosShiftDtoSchema, shift), 201);
  });

  app.openapi(currentPosShiftRoute, async (c) => {
    const terminal = c.get("authTerminal");
    if (!terminal) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const db = createRequestCoreDb(c);
    const shift = await getCurrentPosShift(db, terminal.terminalId);
    return c.json(validateResponseContract(c, PosShiftDtoSchema, shift), 200);
  });

  app.openapi(recordCashMovementRoute, async (c) => {
    const terminal = c.get("authTerminal");
    const staff = c.get("authStaff");
    if (!terminal || !staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { shiftId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const move = await recordPosCashMovement({
      env: c.env,
      db,
      terminal,
      staff,
      shiftId,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, PosCashMovementDtoSchema, move),
      201
    );
  });

  app.openapi(closePosShiftRoute, async (c) => {
    const terminal = c.get("authTerminal");
    const staff = c.get("authStaff");
    if (!terminal || !staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { shiftId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const shift = await closePosShift({
      env: c.env,
      db,
      terminal,
      staff,
      shiftId,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(validateResponseContract(c, PosShiftDtoSchema, shift), 200);
  });

  app.openapi(scanPosBarcodeRoute, async (c) => {
    const terminal = c.get("authTerminal");
    if (!terminal) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { code } = c.req.valid("param");
    const db = createRequestCoreDb(c);
    const result = await scanPosBarcode({ db, terminal, code });
    return c.json(
      validateResponseContract(c, PosScanResponseSchema, result),
      200
    );
  });

  app.openapi(createPosBillRoute, async (c) => {
    const terminal = c.get("authTerminal");
    const staff = c.get("authStaff");
    if (!terminal || !staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const idempotencyKey = c.req.header(REQUEST_HEADERS.IDEMPOTENCY_KEY)?.trim();
    if (!idempotencyKey) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        "Idempotency-Key header is required",
        [{ path: "idempotency-key", message: "Missing Idempotency-Key header" }]
      );
    }
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const bill = await createPosBill({
      env: c.env,
      db,
      terminal,
      staff,
      headerShiftId: c.get("shiftId"),
      idempotencyKey,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, PosBillResponseSchema, bill.body),
      bill.statusCode
    );
  });
}
