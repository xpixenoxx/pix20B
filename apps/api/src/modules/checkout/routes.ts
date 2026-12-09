import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CheckoutSessionResponseSchema,
  CheckoutSessionStatusResponseSchema,
  CreateCheckoutSessionRequestSchema,
  InitiateCheckoutPaymentResponseSchema,
  REQUEST_HEADERS,
  UpdateCheckoutSessionRequestSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { AppError } from "../../lib/errors";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";

function tryExecCtx(c: {
  readonly executionCtx: Pick<ExecutionContext, "waitUntil">;
}): Pick<ExecutionContext, "waitUntil"> | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}
import { requireCustomer } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  createCheckoutSession,
  getCheckoutSessionScoped,
  getCheckoutSessionStatusWithS2SFallback,
  initiateCheckoutPayment,
  updateCheckoutSession
} from "./service";

export const createCheckoutSessionRoute = createRoute({
  method: "post",
  path: "/v1/checkout/sessions",
  tags: ["Checkout"],
  summary: "Create checkout session",
  request: {
    body: {
      required: false,
      content: {
        "application/json": { schema: CreateCheckoutSessionRequestSchema }
      }
    }
  },
  responses: {
    201: jsonRes(CheckoutSessionResponseSchema),
    400: errRes(),
    401: errRes(),
    409: errRes(),
    422: errRes(),
    503: errRes()
  }
});

export const getCheckoutSessionRoute = createRoute({
  method: "get",
  path: "/v1/checkout/sessions/{sessionId}",
  tags: ["Checkout"],
  summary: "Get checkout session",
  request: {
    params: z.strictObject({ sessionId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(CheckoutSessionResponseSchema),
    401: errRes(),
    404: errRes()
  }
});

export const updateCheckoutSessionRoute = createRoute({
  method: "put",
  path: "/v1/checkout/sessions/{sessionId}",
  tags: ["Checkout"],
  summary: "Update checkout session",
  request: {
    params: z.strictObject({ sessionId: z.string().min(1).max(96) }),
    body: jsonBody(UpdateCheckoutSessionRequestSchema)
  },
  responses: {
    200: jsonRes(CheckoutSessionResponseSchema),
    400: errRes(),
    401: errRes(),
    404: errRes(),
    409: errRes(),
    422: errRes()
  }
});

export const payCheckoutSessionRoute = createRoute({
  method: "post",
  path: "/v1/checkout/sessions/{sessionId}/pay",
  tags: ["Checkout"],
  summary: "Initiate payment",
  request: {
    params: z.strictObject({ sessionId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(InitiateCheckoutPaymentResponseSchema),
    201: jsonRes(InitiateCheckoutPaymentResponseSchema),
    400: errRes(),
    401: errRes(),
    404: errRes(),
    409: errRes(),
    422: errRes(),
    503: errRes()
  }
});

export const getCheckoutSessionStatusRoute = createRoute({
  method: "get",
  path: "/v1/checkout/sessions/{sessionId}/status",
  tags: ["Checkout"],
  summary: "Check checkout status",
  request: {
    params: z.strictObject({ sessionId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(CheckoutSessionStatusResponseSchema),
    401: errRes(),
    404: errRes()
  }
});

export function registerCheckoutRoutes(app: OpenAPIHono<AppEnv>): void {
  app.use("/v1/checkout/sessions", requireCustomer());
  app.use("/v1/checkout/sessions/*", requireCustomer());

  app.openapi(createCheckoutSessionRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    let body: z.infer<typeof CreateCheckoutSessionRequestSchema> = {};
    try {
      const parsed = await c.req.json();
      body = CreateCheckoutSessionRequestSchema.parse(parsed);
    } catch (err) {
      if (err instanceof z.ZodError) {
        throw new AppError(400, "VALIDATION_ERROR", "Request validation failed");
      }
      body = {};
    }

    const db = createRequestCoreDb(c);
    const created = await createCheckoutSession({
      env: c.env,
      db,
      customerId: auth.customerId,
      input: body
    });
    return c.json(
      validateResponseContract(c, CheckoutSessionResponseSchema, created),
      201
    );
  });

  app.openapi(getCheckoutSessionRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { sessionId } = c.req.valid("param");
    const db = createRequestCoreDb(c);
    const session = await getCheckoutSessionScoped({
      env: c.env,
      db,
      customerId: auth.customerId,
      sessionId
    });
    return c.json(
      validateResponseContract(c, CheckoutSessionResponseSchema, session),
      200
    );
  });

  app.openapi(updateCheckoutSessionRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { sessionId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const updated = await updateCheckoutSession({
      env: c.env,
      db,
      customerId: auth.customerId,
      sessionId,
      input: body
    });
    return c.json(
      validateResponseContract(c, CheckoutSessionResponseSchema, updated),
      200
    );
  });

  app.openapi(payCheckoutSessionRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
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

    const { sessionId } = c.req.valid("param");
    const db = createRequestCoreDb(c);
    const originUrl = new URL(c.req.url).origin;
    const { statusCode, body } = await initiateCheckoutPayment({
      env: c.env,
      db,
      customerId: auth.customerId,
      sessionId,
      idempotencyKey,
      originUrl,
      requestId: c.get("requestId"),
      execCtx: tryExecCtx(c)
    });

    return c.json(
      validateResponseContract(c, InitiateCheckoutPaymentResponseSchema, body),
      statusCode
    );
  });

  app.openapi(getCheckoutSessionStatusRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { sessionId } = c.req.valid("param");
    const db = createRequestCoreDb(c);
    const status = await getCheckoutSessionStatusWithS2SFallback({
      env: c.env,
      db,
      customerId: auth.customerId,
      sessionId,
      requestId: c.get("requestId"),
      execCtx: tryExecCtx(c)
    });
    return c.json(
      validateResponseContract(c, CheckoutSessionStatusResponseSchema, status),
      200
    );
  });
}
