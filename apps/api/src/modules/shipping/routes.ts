import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CreateShipmentRequestSchema,
  ManifestShipmentRequestSchema,
  RecordDispatchProofRequestSchema,
  ShipmentDtoSchema,
  ShippingServiceabilityQuerySchema,
  ShippingServiceabilityResponseSchema,
  TrackingWebhookAckSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { AppError } from "../../lib/errors";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";
import { requireCustomer, requireStaff } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  checkShippingServiceability,
  createOrderShipment,
  getCustomerOrderShipment,
  handleTrackingWebhook,
  manifestShipment,
  recordDispatchProof
} from "./service";

function tryExecCtx(c: {
  readonly executionCtx: Pick<ExecutionContext, "waitUntil">;
}): Pick<ExecutionContext, "waitUntil"> | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

export const getShippingServiceabilityRoute = createRoute({
  method: "get",
  path: "/v1/shipping/serviceability",
  tags: ["Shipping"],
  summary: "Check PIN serviceability",
  request: { query: ShippingServiceabilityQuerySchema },
  responses: {
    200: jsonRes(ShippingServiceabilityResponseSchema),
    400: errRes()
  }
});

export const createShipmentRoute = createRoute({
  method: "post",
  path: "/v1/shipping/shipments",
  tags: ["Shipping"],
  summary: "Create shipment",
  request: { body: jsonBody(CreateShipmentRequestSchema) },
  responses: {
    200: jsonRes(ShipmentDtoSchema),
    201: jsonRes(ShipmentDtoSchema),
    401: errRes(),
    403: errRes(),
    404: errRes(),
    422: errRes()
  }
});

export const recordDispatchProofRoute = createRoute({
  method: "patch",
  path: "/v1/shipping/shipments/{shipmentId}/dispatch-proof",
  tags: ["Shipping"],
  summary: "Attach dispatch proof",
  request: {
    params: z.strictObject({ shipmentId: z.string().min(1).max(96) }),
    body: jsonBody(RecordDispatchProofRequestSchema)
  },
  responses: {
    200: jsonRes(ShipmentDtoSchema),
    404: errRes(),
    409: errRes(),
    422: errRes()
  }
});

export const manifestShipmentRoute = createRoute({
  method: "post",
  path: "/v1/shipping/shipments/{shipmentId}/manifest",
  tags: ["Shipping"],
  summary: "Manifest shipment",
  request: {
    params: z.strictObject({ shipmentId: z.string().min(1).max(96) }),
    body: {
      required: false,
      content: { "application/json": { schema: ManifestShipmentRequestSchema } }
    }
  },
  responses: {
    200: jsonRes(ShipmentDtoSchema),
    404: errRes(),
    409: errRes(),
    422: errRes()
  }
});

export const trackingWebhookRoute = createRoute({
  method: "post",
  path: "/v1/shipping/webhooks/tracking",
  tags: ["Shipping"],
  summary: "Tracking webhook",
  responses: {
    200: jsonRes(TrackingWebhookAckSchema),
    400: errRes(),
    401: errRes(),
    404: errRes()
  }
});

export const getOrderShipmentRoute = createRoute({
  method: "get",
  path: "/v1/orders/{orderId}/shipment",
  tags: ["Shipping"],
  summary: "Get shipment tracking",
  request: {
    params: z.strictObject({ orderId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(ShipmentDtoSchema),
    401: errRes(),
    404: errRes()
  }
});

export function registerShippingRoutes(app: OpenAPIHono<AppEnv>): void {
  const dispatchRoles = [
    "OWNER",
    "ADMIN",
    "STORE_MANAGER",
    "DISPATCH_STAFF"
  ] as const;

  app.use("/v1/shipping/shipments", requireStaff({ allowedRoles: [...dispatchRoles] }));
  app.use("/v1/shipping/shipments/*", requireStaff({ allowedRoles: [...dispatchRoles] }));
  app.use("/v1/orders/:orderId/shipment", requireCustomer());

  app.openapi(getShippingServiceabilityRoute, async (c) => {
    const query = c.req.valid("query");
    const db = createRequestCoreDb(c);
    const response = await checkShippingServiceability({
      env: c.env,
      db,
      query
    });
    return c.json(
      validateResponseContract(
        c,
        ShippingServiceabilityResponseSchema,
        response
      ),
      200
    );
  });

  app.openapi(createShipmentRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    const { orderId } = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const { shipment, created } = await createOrderShipment({
      env: c.env,
      db,
      staff,
      orderId,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, ShipmentDtoSchema, shipment),
      created ? 201 : 200
    );
  });

  app.openapi(recordDispatchProofRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    const { shipmentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const shipment = await recordDispatchProof({
      env: c.env,
      db,
      staff,
      shipmentId,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, ShipmentDtoSchema, shipment),
      200
    );
  });

  app.openapi(manifestShipmentRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    const { shipmentId } = c.req.valid("param");
    let body: z.infer<typeof ManifestShipmentRequestSchema> = {};
    try {
      const parsed = await c.req.json();
      body = ManifestShipmentRequestSchema.parse(parsed);
    } catch (err) {
      if (err instanceof z.ZodError) {
        throw new AppError(400, "VALIDATION_ERROR", "Request validation failed");
      }
      body = {};
    }
    const db = createRequestCoreDb(c);
    const shipment = await manifestShipment({
      env: c.env,
      db,
      staff,
      shipmentId,
      input: body,
      requestId: c.get("requestId"),
      execCtx: tryExecCtx(c)
    });
    return c.json(
      validateResponseContract(c, ShipmentDtoSchema, shipment),
      200
    );
  });

  app.openapi(trackingWebhookRoute, async (c) => {
    const rawBody = await c.req.text();
    const db = createRequestCoreDb(c);
    const ack = await handleTrackingWebhook({
      env: c.env,
      db,
      rawBody,
      timestampHeader: c.req.header("x-shipping-timestamp"),
      signatureHeader: c.req.header("x-shipping-signature"),
      requestId: c.get("requestId"),
      rawIp: c.req.header("cf-connecting-ip") ?? null,
      execCtx: tryExecCtx(c)
    });
    return c.json(
      validateResponseContract(c, TrackingWebhookAckSchema, ack),
      200
    );
  });

  app.openapi(getOrderShipmentRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    const { orderId } = c.req.valid("param");
    const db = createRequestCoreDb(c);
    const shipment = await getCustomerOrderShipment({
      db,
      customerId: auth.customerId,
      orderId
    });
    return c.json(
      validateResponseContract(c, ShipmentDtoSchema, shipment),
      200
    );
  });
}
