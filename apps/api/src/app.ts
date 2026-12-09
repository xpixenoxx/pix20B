import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import {
  HealthResponseSchema,
  WireApiErrorSchema,
  type HealthResponse,
  type WireApiError
} from "@silver/api-contracts";
import type { AppEnv } from "./bindings";
import { loadKeyring } from "./lib/crypto-keyring";
import { resolveSystemFlags } from "./lib/system-flags";
import {
  apiErrorHandler,
  apiNotFoundHandler,
  formatZodIssues
} from "./middleware/error-handler";
import { requestContextMiddleware } from "./middleware/request-context";
import { registerAuditRoutes } from "./modules/audit/routes";
import { registerCartRoutes } from "./modules/cart/routes";
import { registerCatalogueRoutes } from "./modules/catalogue/routes";
import { registerCheckoutRoutes } from "./modules/checkout/routes";
import { registerContentRoutes } from "./modules/content/routes";
import { registerCustomerRoutes } from "./modules/customers/routes";
import { registerInventoryRoutes } from "./modules/inventory/routes";
import { registerOrderRoutes } from "./modules/orders/routes";
import { registerPaymentRoutes } from "./modules/payments/routes";
import { registerPosRoutes } from "./modules/pos/routes";
import { registerPricingRoutes } from "./modules/pricing/routes";
import { registerRefundRoutes } from "./modules/refunds/routes";
import { registerReturnRoutes } from "./modules/returns/routes";
import { registerPromotionsRoutes } from "./modules/promotions/routes";
import { registerShippingRoutes } from "./modules/shipping/routes";
import { registerStaffRoutes } from "./modules/staff/routes";
import { registerStoresRoutes } from "./modules/stores/routes";
import { validateResponseContract } from "./middleware/response-contract";
import { securityHeadersMiddleware } from "./middleware/security-headers";

function normalizeEnvironment(
  raw: string | undefined
): HealthResponse["environment"] {
  if (
    raw === "development" ||
    raw === "test" ||
    raw === "staging" ||
    raw === "production"
  ) {
    return raw;
  }
  return "development";
}

export function createApp(): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        const requestId = c.get("requestId") || crypto.randomUUID();
        c.header("X-Request-Id", requestId);
        const body: WireApiError = {
          error: {
            code: "VALIDATION_ERROR",
            message: "Request validation failed",
            requestId,
            issues: formatZodIssues(result.error)
          }
        };
        return c.json(body, 400);
      }
      return undefined;
    }
  });

  app.use("*", requestContextMiddleware);
  app.use("*", securityHeadersMiddleware);

  app.onError(apiErrorHandler);
  app.notFound(apiNotFoundHandler);

  const healthRoute = createRoute({
    method: "get",
    path: "/health",
    tags: ["System"],
    summary: "Edge runtime health, keyring activeKid, and system flags check",
    responses: {
      200: {
        description: "Platform health and active system flags",
        content: {
          "application/json": {
            schema: HealthResponseSchema
          }
        }
      },
      500: {
        description: "Unexpected internal error",
        content: {
          "application/json": {
            schema: WireApiErrorSchema
          }
        }
      }
    }
  });

  const handleHealth = async (
    c: Parameters<Parameters<typeof app.openapi<typeof healthRoute>>[1]>[0]
  ) => {
    const keyring = await loadKeyring(c.env.KEYRING_JSON);
    const flags = resolveSystemFlags(c.env);
    const payload: HealthResponse = {
      status: flags.maintenanceMode ? "maintenance" : "ok",
      service: "silver-jewellery-api",
      version: "v1",
      environment: normalizeEnvironment(c.env.ENVIRONMENT),
      timestamp: new Date().toISOString(),
      requestId: c.get("requestId"),
      activeKid: keyring.activeKid,
      flags
    };
    const verified = validateResponseContract(c, HealthResponseSchema, payload);
    return c.json(verified, 200);
  };

  app.openapi(healthRoute, handleHealth);

  const v1HealthRoute = createRoute({
    ...healthRoute,
    path: "/v1/health"
  });
  app.openapi(v1HealthRoute, handleHealth);

  registerPricingRoutes(app);
  registerCatalogueRoutes(app);
  registerInventoryRoutes(app);
  registerPromotionsRoutes(app);
  registerContentRoutes(app);
  registerStaffRoutes(app);
  registerStoresRoutes(app);
  registerAuditRoutes(app);
  registerCustomerRoutes(app);
  registerCartRoutes(app);
  registerShippingRoutes(app);
  registerCheckoutRoutes(app);
  registerPaymentRoutes(app);
  registerOrderRoutes(app);
  registerPosRoutes(app);
  registerReturnRoutes(app);
  registerRefundRoutes(app);

  app.get("/openapi.json", (c) => {
    if (c.env.DOCS_ENABLED !== "true") {
      return apiNotFoundHandler(c);
    }
    const doc = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: {
        title: "Silver Jewellery Platform API",
        version: "1.0.0",
        description:
          "Sub-15ms Cloudflare Workers + Dual-D1 + SQLite Durable Objects + R2 Commerce Backend"
      }
    });
    return c.json(doc, 200);
  });

  app.use("/docs", async (c, next) => {
    if (c.env.DOCS_ENABLED !== "true") {
      return apiNotFoundHandler(c);
    }
    await next();
    return undefined;
  });

  app.get("/docs", (c) => {
    const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Silver Jewellery API Reference</title>
  </head>
  <body>
    <script id="api-reference" data-url="/openapi.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>`;
    return c.html(html, 200);
  });

  return app;
}

export const app = createApp();
