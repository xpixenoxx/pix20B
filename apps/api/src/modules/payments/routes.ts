import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CashfreeWebhookAckResponseSchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { validateResponseContract } from "../../middleware/response-contract";
import { handleCashfreeWebhook } from "./service";

const errorContent = { "application/json": { schema: WireApiErrorSchema } };

function tryExecCtx(c: {
  readonly executionCtx: Pick<ExecutionContext, "waitUntil">;
}): Pick<ExecutionContext, "waitUntil"> | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

export const cashfreeWebhookRoute = createRoute({
  method: "post",
  path: "/v1/payments/webhooks/cashfree",
  tags: ["Payments"],
  summary:
    "Verified Cashfree PG webhook (raw-body WebCrypto HMAC-SHA256, <=5m replay guard, deduplicated & late-capture safe)",
  responses: {
    200: {
      description: "Webhook processed or safely deduplicated",
      content: {
        "application/json": { schema: CashfreeWebhookAckResponseSchema }
      }
    },
    400: {
      description: "Replay timestamp out of window or malformed JSON",
      content: errorContent
    },
    401: {
      description: "Invalid Cashfree HMAC webhook signature",
      content: errorContent
    }
  }
});

export function registerPaymentRoutes(app: OpenAPIHono<AppEnv>): void {
  app.openapi(cashfreeWebhookRoute, async (c) => {
    // CRITICAL: Always read raw text BEFORE any JSON parse so HMAC verifies exact signed bytes!
    const rawBody = await c.req.text();
    const db = createRequestCoreDb(c);
    const ack = await handleCashfreeWebhook({
      env: c.env,
      db,
      rawBody,
      timestampHeader: c.req.header("x-webhook-timestamp"),
      signatureHeader: c.req.header("x-webhook-signature"),
      requestId: c.get("requestId"),
      rawIp: c.req.header("cf-connecting-ip") ?? null,
      execCtx: tryExecCtx(c)
    });
    return c.json(
      validateResponseContract(c, CashfreeWebhookAckResponseSchema, ack),
      200
    );
  });
}
