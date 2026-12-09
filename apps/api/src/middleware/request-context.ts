import { createMiddleware } from "hono/factory";
import {
  ChannelHeaderSchema,
  REQUEST_HEADERS,
  SurfaceHeaderSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../bindings";

const SAFE_REQUEST_ID_REGEX = /^[A-Za-z0-9._-]{4,128}$/;
const SAFE_ENTITY_ID_REGEX = /^[A-Za-z0-9._:-]{1,96}$/;

function sanitizeHeaderId(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  return SAFE_ENTITY_ID_REGEX.test(trimmed) ? trimmed : null;
}

export const requestContextMiddleware = createMiddleware<AppEnv>(
  async (c, next) => {
    const startMs = performance.now();
    const incomingRequestId = c.req.header(REQUEST_HEADERS.REQUEST_ID)?.trim();
    const requestId =
      incomingRequestId && SAFE_REQUEST_ID_REGEX.test(incomingRequestId)
        ? incomingRequestId
        : crypto.randomUUID();

    const parsedSurface = SurfaceHeaderSchema.safeParse(
      c.req.header(REQUEST_HEADERS.SURFACE)?.trim().toLowerCase()
    );
    const parsedChannel = ChannelHeaderSchema.safeParse(
      c.req.header(REQUEST_HEADERS.CHANNEL)?.trim().toLowerCase()
    );

    c.set("requestId", requestId);
    c.set("requestStartMs", startMs);
    c.set("surface", parsedSurface.success ? parsedSurface.data : "storefront");
    c.set("channel", parsedChannel.success ? parsedChannel.data : null);
    c.set("storeId", sanitizeHeaderId(c.req.header(REQUEST_HEADERS.STORE_ID)));
    c.set(
      "terminalId",
      sanitizeHeaderId(c.req.header(REQUEST_HEADERS.TERMINAL_ID))
    );
    c.set("shiftId", sanitizeHeaderId(c.req.header(REQUEST_HEADERS.SHIFT_ID)));
    c.set("d1CoreRowsRead", 0);
    c.set("d1CoreRowsWritten", 0);
    c.set("cacheStatus", "BYPASS");

    try {
      await next();
    } finally {
      c.header("X-Request-Id", requestId);
      if (c.env.ENVIRONMENT !== "production") {
        c.header("X-D1-Rows-Read", String(c.get("d1CoreRowsRead")));
      }
      const durationMs = Number((performance.now() - startMs).toFixed(3));
      const url = new URL(c.req.url);

      if (c.env.ENVIRONMENT !== "test") {
        console.log(
          JSON.stringify({
            requestId,
            method: c.req.method,
            route: url.pathname,
            surface: c.get("surface"),
            status: c.res.status,
            durationMs,
            d1CoreRowsRead: c.get("d1CoreRowsRead"),
            d1CoreRowsWritten: c.get("d1CoreRowsWritten"),
            cacheStatus: c.get("cacheStatus")
          })
        );
      }
    }
  }
);
