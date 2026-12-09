import type { Context, ErrorHandler, NotFoundHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { ZodError } from "zod";
import type { WireApiError, WireValidationIssue } from "@silver/api-contracts";
import type { AppEnv } from "../bindings";
import { redactSensitiveText } from "../lib/crypto-keyring";
import { AppError } from "../lib/errors";

export function formatZodIssues(error: ZodError): WireValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join(".") : "$root",
    message: issue.message
  }));
}

function getSafeRequestId(c: Context<AppEnv>): string {
  const existing = c.get("requestId");
  if (typeof existing === "string" && existing.length > 0) {
    return existing;
  }
  const fallback = crypto.randomUUID();
  c.set("requestId", fallback);
  return fallback;
}

export const apiErrorHandler: ErrorHandler<AppEnv> = (err, c) => {
  const requestId = getSafeRequestId(c);
  c.header("X-Request-Id", requestId);

  if (err instanceof AppError) {
    const body: WireApiError = {
      error: {
        code: err.code,
        message: err.message,
        requestId,
        ...(err.issues && err.issues.length > 0
          ? { issues: [...err.issues] }
          : {})
      }
    };
    return c.json(body, err.statusCode);
  }

  if (err instanceof ZodError) {
    const body: WireApiError = {
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed",
        requestId,
        issues: formatZodIssues(err)
      }
    };
    return c.json(body, 400);
  }

  if (err instanceof SyntaxError) {
    const body: WireApiError = {
      error: {
        code: "VALIDATION_ERROR",
        message: "Malformed JSON request body",
        requestId
      }
    };
    return c.json(body, 400);
  }

  if (err instanceof HTTPException) {
    if (err.status === 400) {
      const body: WireApiError = {
        error: {
          code: "VALIDATION_ERROR",
          message: "Malformed request payload",
          requestId
        }
      };
      return c.json(body, 400);
    }
    if (err.status === 401) {
      const body: WireApiError = {
        error: {
          code: "UNAUTHORIZED",
          message: "Authentication required",
          requestId
        }
      };
      return c.json(body, 401);
    }
    if (err.status === 403) {
      const body: WireApiError = {
        error: {
          code: "FORBIDDEN",
          message: "Access denied",
          requestId
        }
      };
      return c.json(body, 403);
    }
    if (err.status === 413) {
      const body: WireApiError = {
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: "Request payload exceeds maximum allowed size",
          requestId
        }
      };
      return c.json(body, 413);
    }
  }

  // Unexpected internal failure: log scrubbed summary internally, NEVER leak SQL/stack/PII on wire!
  const rawMessage = err instanceof Error ? err.message : String(err);
  console.error(
    JSON.stringify({
      level: "error",
      requestId,
      route: new URL(c.req.url).pathname,
      errorName: err instanceof Error ? err.name : "UnknownError",
      scrubbedMessage: redactSensitiveText(rawMessage)
    })
  );

  const safeBody: WireApiError = {
    error: {
      code: "INTERNAL_ERROR",
      message: "Unexpected error",
      requestId
    }
  };
  return c.json(safeBody, 500);
};

export const apiNotFoundHandler: NotFoundHandler<AppEnv> = (c) => {
  const requestId = getSafeRequestId(c);
  c.header("X-Request-Id", requestId);
  const body: WireApiError = {
    error: {
      code: "NOT_FOUND",
      message: "Requested resource was not found",
      requestId
    }
  };
  return c.json(body, 404);
};
