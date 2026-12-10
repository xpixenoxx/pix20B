import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  CustomerAddressCreateRequestSchema,
  CustomerAddressListResponseSchema,
  CustomerAddressSchema,
  CustomerAddressUpdateRequestSchema,
  CustomerAuthSessionResponseSchema,
  CustomerOtpSendRequestSchema,
  CustomerOtpSendResponseSchema,
  CustomerOtpVerifyRequestSchema,
  CustomerPasswordLoginRequestSchema,
  CustomerProfileSchema,
  CustomerRefreshRequestSchema,
  CustomerUpdateProfileRequestSchema,
  WishlistAddRequestSchema,
  WishlistItemSchema,
  WishlistListQuerySchema,
  WishlistPageResponseSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { AppError } from "../../lib/errors";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";
import { requireCustomer } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import { GUEST_CART_COOKIE, GUEST_CART_HEADER } from "../cart/routes";
import { RateLimitLockedError } from "../staff/service";
import {
  addToWishlist,
  createCustomerAddress,
  deleteCustomerAddressScoped,
  getCustomerAddressScoped,
  getCustomerProfile,
  listCustomerAddresses,
  listCustomerWishlist,
  loginCustomerWithPassword,
  logoutCustomerSession,
  refreshCustomerSession,
  removeFromWishlist,
  sendCustomerOtp,
  updateCustomerAddressScoped,
  updateCustomerProfile,
  verifyCustomerOtp
} from "./service";

const CUSTOMER_REFRESH_COOKIE = "silver_customer_rt";

// ---------- Customer Auth Routes ----------

export const customerOtpSendRoute = createRoute({
  method: "post",
  path: "/v1/auth/customer/otp/send",
  tags: ["Customer Auth"],
  summary: "Send OTP",
  request: { body: jsonBody(CustomerOtpSendRequestSchema) },
  responses: {
    200: jsonRes(CustomerOtpSendResponseSchema),
    400: errRes(),
    429: errRes()
  }
});

export const customerOtpVerifyRoute = createRoute({
  method: "post",
  path: "/v1/auth/customer/otp/verify",
  tags: ["Customer Auth"],
  summary: "Verify OTP",
  request: { body: jsonBody(CustomerOtpVerifyRequestSchema) },
  responses: {
    200: jsonRes(CustomerAuthSessionResponseSchema),
    400: errRes(),
    401: errRes(),
    409: errRes(),
    429: errRes()
  }
});

export const customerPasswordLoginRoute = createRoute({
  method: "post",
  path: "/v1/auth/customer/password/login",
  tags: ["Customer Auth"],
  summary: "Customer password login",
  request: { body: jsonBody(CustomerPasswordLoginRequestSchema) },
  responses: {
    200: jsonRes(CustomerAuthSessionResponseSchema),
    400: errRes(),
    401: errRes(),
    429: errRes()
  }
});

export const customerRefreshRoute = createRoute({
  method: "post",
  path: "/v1/auth/customer/refresh",
  tags: ["Customer Auth"],
  summary: "Refresh session",
  request: {
    body: {
      required: false,
      content: { "application/json": { schema: CustomerRefreshRequestSchema } }
    }
  },
  responses: {
    200: jsonRes(CustomerAuthSessionResponseSchema),
    401: errRes()
  }
});

export const customerLogoutRoute = createRoute({
  method: "post",
  path: "/v1/auth/customer/logout",
  tags: ["Customer Auth"],
  summary: "Logout customer",
  responses: {
    200: jsonRes(z.strictObject({ loggedOut: z.literal(true) }))
  }
});

export const getCustomerMeRoute = createRoute({
  method: "get",
  path: "/v1/customers/me",
  tags: ["Customers"],
  summary: "Get profile",
  responses: {
    200: jsonRes(CustomerProfileSchema),
    401: errRes(),
    403: errRes()
  }
});

export const updateCustomerMeRoute = createRoute({
  method: "patch",
  path: "/v1/customers/me",
  tags: ["Customers"],
  summary: "Update profile",
  request: { body: jsonBody(CustomerUpdateProfileRequestSchema) },
  responses: {
    200: jsonRes(CustomerProfileSchema),
    400: errRes(),
    401: errRes(),
    409: errRes()
  }
});

export const listCustomerAddressesRoute = createRoute({
  method: "get",
  path: "/v1/customers/me/addresses",
  tags: ["Customers"],
  summary: "List addresses",
  responses: {
    200: jsonRes(CustomerAddressListResponseSchema),
    401: errRes()
  }
});

export const createCustomerAddressRoute = createRoute({
  method: "post",
  path: "/v1/customers/me/addresses",
  tags: ["Customers"],
  summary: "Create address",
  request: { body: jsonBody(CustomerAddressCreateRequestSchema) },
  responses: {
    201: jsonRes(CustomerAddressSchema),
    400: errRes(),
    401: errRes(),
    422: errRes()
  }
});

export const getCustomerAddressRoute = createRoute({
  method: "get",
  path: "/v1/customers/me/addresses/{addressId}",
  tags: ["Customers"],
  summary: "Get address",
  request: {
    params: z.strictObject({ addressId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(CustomerAddressSchema),
    401: errRes(),
    404: errRes()
  }
});

export const updateCustomerAddressRoute = createRoute({
  method: "patch",
  path: "/v1/customers/me/addresses/{addressId}",
  tags: ["Customers"],
  summary: "Update address",
  request: {
    params: z.strictObject({ addressId: z.string().min(1).max(96) }),
    body: jsonBody(CustomerAddressUpdateRequestSchema)
  },
  responses: {
    200: jsonRes(CustomerAddressSchema),
    400: errRes(),
    401: errRes(),
    404: errRes()
  }
});

export const deleteCustomerAddressRoute = createRoute({
  method: "delete",
  path: "/v1/customers/me/addresses/{addressId}",
  tags: ["Customers"],
  summary: "Delete address",
  request: {
    params: z.strictObject({ addressId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(z.strictObject({ deleted: z.literal(true) })),
    401: errRes(),
    404: errRes()
  }
});

export const listWishlistRoute = createRoute({
  method: "get",
  path: "/v1/customers/me/wishlist",
  tags: ["Customers"],
  summary: "List wishlist",
  request: { query: WishlistListQuerySchema },
  responses: {
    200: jsonRes(WishlistPageResponseSchema),
    400: errRes(),
    401: errRes()
  }
});

export const addWishlistRoute = createRoute({
  method: "post",
  path: "/v1/customers/me/wishlist",
  tags: ["Customers"],
  summary: "Add wishlist item",
  request: { body: jsonBody(WishlistAddRequestSchema) },
  responses: {
    200: jsonRes(WishlistItemSchema),
    400: errRes(),
    401: errRes(),
    404: errRes()
  }
});

export const removeWishlistRoute = createRoute({
  method: "delete",
  path: "/v1/customers/me/wishlist/{productId}",
  tags: ["Customers"],
  summary: "Remove wishlist item",
  request: {
    params: z.strictObject({ productId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(z.strictObject({ deleted: z.literal(true) })),
    401: errRes(),
    404: errRes()
  }
});

export function registerCustomerRoutes(app: OpenAPIHono<AppEnv>): void {
  app.use("/v1/customers/me", requireCustomer());
  app.use("/v1/customers/me/*", requireCustomer());

  app.openapi(customerOtpSendRoute, async (c) => {
    const body = c.req.valid("json");
    try {
      const res = await sendCustomerOtp({
        env: c.env,
        input: body,
        rawIp: c.req.header("cf-connecting-ip") ?? null
      });
      return c.json(
        validateResponseContract(c, CustomerOtpSendResponseSchema, res),
        200
      );
    } catch (err) {
      if (err instanceof RateLimitLockedError) {
        c.header("Retry-After", String(err.retryAfterSeconds));
      }
      throw err;
    }
  });

  app.openapi(customerOtpVerifyRoute, async (c) => {
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const fallbackGuest =
      c.req.header(GUEST_CART_HEADER)?.trim() ||
      getCookie(c, GUEST_CART_COOKIE)?.trim();
    try {
      const session = await verifyCustomerOtp({
        env: c.env,
        db,
        input: body,
        ...(fallbackGuest ? { fallbackGuestCartToken: fallbackGuest } : {}),
        requestId: c.get("requestId"),
        rawIp: c.req.header("cf-connecting-ip") ?? null
      });

      setCookie(c, CUSTOMER_REFRESH_COOKIE, session.refreshToken, {
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
        path: "/v1/auth",
        maxAge: 30 * 24 * 60 * 60
      });
      if (session.cartMerge.merged) {
        deleteCookie(c, GUEST_CART_COOKIE, { path: "/" });
      }

      return c.json(
        validateResponseContract(
          c,
          CustomerAuthSessionResponseSchema,
          session
        ),
        200
      );
    } catch (err) {
      if (err instanceof RateLimitLockedError) {
        c.header("Retry-After", String(err.retryAfterSeconds));
      }
      throw err;
    }
  });

  app.openapi(customerPasswordLoginRoute, async (c) => {
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const fallbackGuest =
      c.req.header(GUEST_CART_HEADER)?.trim() ||
      getCookie(c, GUEST_CART_COOKIE)?.trim();
    try {
      const session = await loginCustomerWithPassword({
        env: c.env,
        db,
        input: body,
        ...(fallbackGuest ? { fallbackGuestCartToken: fallbackGuest } : {}),
        requestId: c.get("requestId"),
        rawIp: c.req.header("cf-connecting-ip") ?? null
      });

      setCookie(c, CUSTOMER_REFRESH_COOKIE, session.refreshToken, {
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
        path: "/v1/auth",
        maxAge: 30 * 24 * 60 * 60
      });
      if (session.cartMerge.merged) {
        deleteCookie(c, GUEST_CART_COOKIE, { path: "/" });
      }

      return c.json(
        validateResponseContract(
          c,
          CustomerAuthSessionResponseSchema,
          session
        ),
        200
      );
    } catch (err) {
      if (err instanceof RateLimitLockedError) {
        c.header("Retry-After", String(err.retryAfterSeconds));
      }
      throw err;
    }
  });

  app.openapi(customerRefreshRoute, async (c) => {
    const cookieToken = getCookie(c, CUSTOMER_REFRESH_COOKIE);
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
      const session = await refreshCustomerSession({
        env: c.env,
        db,
        rawRefreshToken: rawToken,
        requestId: c.get("requestId")
      });

      setCookie(c, CUSTOMER_REFRESH_COOKIE, session.refreshToken, {
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
        path: "/v1/auth",
        maxAge: 30 * 24 * 60 * 60
      });

      return c.json(
        validateResponseContract(
          c,
          CustomerAuthSessionResponseSchema,
          session
        ),
        200
      );
    } catch (err) {
      if (err instanceof AppError && err.code === "SESSION_COMPROMISED") {
        deleteCookie(c, CUSTOMER_REFRESH_COOKIE, { path: "/v1/auth" });
      }
      throw err;
    }
  });

  app.openapi(customerLogoutRoute, async (c) => {
    const cookieToken = getCookie(c, CUSTOMER_REFRESH_COOKIE);
    await logoutCustomerSession(c.env, cookieToken);
    deleteCookie(c, CUSTOMER_REFRESH_COOKIE, { path: "/v1/auth" });
    return c.json({ loggedOut: true as const }, 200);
  });

  app.openapi(getCustomerMeRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const db = createRequestCoreDb(c);
    const profile = await getCustomerProfile({
      env: c.env,
      db,
      customerId: auth.customerId
    });
    return c.json(
      validateResponseContract(c, CustomerProfileSchema, profile),
      200
    );
  });

  app.openapi(updateCustomerMeRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const profile = await updateCustomerProfile({
      env: c.env,
      db,
      customerId: auth.customerId,
      input: body
    });
    return c.json(
      validateResponseContract(c, CustomerProfileSchema, profile),
      200
    );
  });

  app.openapi(listCustomerAddressesRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const db = createRequestCoreDb(c);
    const list = await listCustomerAddresses({
      env: c.env,
      db,
      customerId: auth.customerId
    });
    return c.json(
      validateResponseContract(c, CustomerAddressListResponseSchema, list),
      200
    );
  });

  app.openapi(createCustomerAddressRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const created = await createCustomerAddress({
      env: c.env,
      db,
      customerId: auth.customerId,
      input: body
    });
    return c.json(
      validateResponseContract(c, CustomerAddressSchema, created),
      201
    );
  });

  app.openapi(getCustomerAddressRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { addressId } = c.req.valid("param");
    const db = createRequestCoreDb(c);
    const addr = await getCustomerAddressScoped({
      env: c.env,
      db,
      customerId: auth.customerId,
      addressId
    });
    return c.json(
      validateResponseContract(c, CustomerAddressSchema, addr),
      200
    );
  });

  app.openapi(updateCustomerAddressRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { addressId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const updated = await updateCustomerAddressScoped({
      env: c.env,
      db,
      customerId: auth.customerId,
      addressId,
      input: body
    });
    return c.json(
      validateResponseContract(c, CustomerAddressSchema, updated),
      200
    );
  });

  app.openapi(deleteCustomerAddressRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { addressId } = c.req.valid("param");
    await deleteCustomerAddressScoped({
      env: c.env,
      customerId: auth.customerId,
      addressId
    });
    return c.json({ deleted: true as const }, 200);
  });

  app.openapi(listWishlistRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const query = c.req.valid("query");
    const db = createRequestCoreDb(c);
    const page = await listCustomerWishlist({
      env: c.env,
      db,
      customerId: auth.customerId,
      query
    });
    return c.json(
      validateResponseContract(c, WishlistPageResponseSchema, page),
      200
    );
  });

  app.openapi(addWishlistRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const item = await addToWishlist({
      env: c.env,
      db,
      customerId: auth.customerId,
      input: body
    });
    return c.json(
      validateResponseContract(c, WishlistItemSchema, item),
      200
    );
  });

  app.openapi(removeWishlistRoute, async (c) => {
    const auth = c.get("authCustomer");
    if (!auth) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { productId } = c.req.valid("param");
    await removeFromWishlist({
      env: c.env,
      customerId: auth.customerId,
      productId
    });
    return c.json({ deleted: true as const }, 200);
  });
}
