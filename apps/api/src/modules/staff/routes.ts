import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  StaffAuthSessionResponseSchema,
  StaffLoginRequestSchema,
  StaffProfileSchema,
  StaffRefreshRequestSchema,
  StaffStepUpRequestSchema,
  StaffStepUpResponseSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { AppError } from "../../lib/errors";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";
import { requireStaff } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  RateLimitLockedError,
  getStaffProfileById,
  loginStaff,
  logoutStaffSession,
  performStaffStepUp,
  refreshStaffSession
} from "./service";

const STAFF_REFRESH_COOKIE = "silver_staff_rt";

export const staffLoginRoute = createRoute({
  method: "post",
  path: "/v1/auth/staff/login",
  tags: ["Staff Auth"],
  summary: "Staff login",
  request: { body: jsonBody(StaffLoginRequestSchema) },
  responses: {
    200: jsonRes(StaffAuthSessionResponseSchema),
    400: errRes(),
    401: errRes(),
    429: errRes()
  }
});

export const staffRefreshRoute = createRoute({
  method: "post",
  path: "/v1/auth/staff/refresh",
  tags: ["Staff Auth"],
  summary: "Refresh staff session",
  request: {
    body: {
      required: false,
      content: { "application/json": { schema: StaffRefreshRequestSchema } }
    }
  },
  responses: {
    200: jsonRes(StaffAuthSessionResponseSchema),
    401: errRes()
  }
});

export const staffLogoutRoute = createRoute({
  method: "post",
  path: "/v1/auth/staff/logout",
  tags: ["Staff Auth"],
  summary: "Logout staff",
  responses: {
    200: jsonRes(z.strictObject({ loggedOut: z.literal(true) }))
  }
});

export const staffMeRoute = createRoute({
  method: "get",
  path: "/v1/auth/staff/me",
  tags: ["Staff Auth"],
  summary: "Get staff profile",
  responses: {
    200: jsonRes(StaffProfileSchema),
    401: errRes(),
    403: errRes()
  }
});

export const staffStepUpRoute = createRoute({
  method: "post",
  path: "/v1/auth/staff/step-up",
  tags: ["Staff Auth"],
  summary: "Verify staff step-up",
  request: { body: jsonBody(StaffStepUpRequestSchema) },
  responses: {
    200: jsonRes(StaffStepUpResponseSchema),
    401: errRes(),
    403: errRes()
  }
});

export function registerStaffRoutes(app: OpenAPIHono<AppEnv>): void {
  app.use("/v1/auth/staff/me", requireStaff());
  app.use("/v1/auth/staff/step-up", requireStaff());

  app.openapi(staffLoginRoute, async (c) => {
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    try {
      const session = await loginStaff({
        env: c.env,
        db,
        input: body,
        requestId: c.get("requestId"),
        rawIp: c.req.header("cf-connecting-ip") ?? null
      });

      setCookie(c, STAFF_REFRESH_COOKIE, session.refreshToken, {
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
        path: "/v1/auth",
        maxAge: 30 * 24 * 60 * 60
      });

      return c.json(
        validateResponseContract(c, StaffAuthSessionResponseSchema, session),
        200
      );
    } catch (err) {
      if (err instanceof RateLimitLockedError) {
        c.header("Retry-After", String(err.retryAfterSeconds));
      }
      throw err;
    }
  });

  app.openapi(staffRefreshRoute, async (c) => {
    const cookieToken = getCookie(c, STAFF_REFRESH_COOKIE);
    let bodyToken: string | undefined;
    try {
      const parsed = await c.req.json<{ refreshToken?: string }>();
      bodyToken = parsed?.refreshToken;
    } catch {
      bodyToken = undefined;
    }

    const rawToken = bodyToken?.trim() || cookieToken?.trim();
    if (!rawToken) {
      throw new AppError(401, "UNAUTHORIZED", "Missing refresh token");
    }

    const db = createRequestCoreDb(c);
    try {
      const session = await refreshStaffSession({
        env: c.env,
        db,
        rawRefreshToken: rawToken,
        requestId: c.get("requestId")
      });

      setCookie(c, STAFF_REFRESH_COOKIE, session.refreshToken, {
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
        path: "/v1/auth",
        maxAge: 30 * 24 * 60 * 60
      });

      return c.json(
        validateResponseContract(c, StaffAuthSessionResponseSchema, session),
        200
      );
    } catch (err) {
      if (err instanceof AppError && err.code === "SESSION_COMPROMISED") {
        deleteCookie(c, STAFF_REFRESH_COOKIE, { path: "/v1/auth" });
      }
      throw err;
    }
  });

  app.openapi(staffLogoutRoute, async (c) => {
    const cookieToken = getCookie(c, STAFF_REFRESH_COOKIE);
    await logoutStaffSession(c.env, cookieToken);
    deleteCookie(c, STAFF_REFRESH_COOKIE, { path: "/v1/auth" });
    return c.json({ loggedOut: true as const }, 200);
  });

  app.openapi(staffMeRoute, async (c) => {
    const authStaff = c.get("authStaff");
    if (!authStaff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const db = createRequestCoreDb(c);
    const profile = await getStaffProfileById(db, authStaff.staffId);
    return c.json(
      validateResponseContract(c, StaffProfileSchema, profile),
      200
    );
  });

  app.openapi(staffStepUpRoute, async (c) => {
    const authStaff = c.get("authStaff");
    if (!authStaff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { password } = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const res = await performStaffStepUp({
      env: c.env,
      db,
      staffId: authStaff.staffId,
      password,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, StaffStepUpResponseSchema, res),
      200
    );
  });
}
