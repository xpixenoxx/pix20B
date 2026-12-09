import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import {
  CartAddItemRequestSchema,
  CartUpdateItemRequestSchema,
  CartUpdateMetaRequestSchema,
  CartViewResponseSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { loadKeyring, verifyJwt } from "../../lib/crypto-keyring";
import { AppError } from "../../lib/errors";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  addItemToCart,
  getActiveCartView,
  getCartByIdScoped,
  removeCartItemScoped,
  updateCartItemScoped,
  updateCartMetadata,
  verifySignedGuestCartToken,
  type CartActor
} from "./service";

export const GUEST_CART_COOKIE = "guest_cart_token";
export const GUEST_CART_HEADER = "x-guest-cart-token";

async function resolveCartActor(c: Context<AppEnv>): Promise<CartActor> {
  const authHeader = c.req.header("authorization");
  if (authHeader) {
    const match = /^Bearer\s+([A-Za-z0-9._-]+)$/i.exec(authHeader.trim());
    if (!match?.[1]) {
      throw new AppError(
        401,
        "UNAUTHORIZED",
        "Malformed Bearer Authorization header"
      );
    }
    const keyring = await loadKeyring(c.env.KEYRING_JSON);
    const claims = await verifyJwt(keyring, match[1], "silver:customer");
    return { kind: "CUSTOMER", customerId: claims.sub };
  }

  const rawGuestToken =
    c.req.header(GUEST_CART_HEADER)?.trim() ||
    getCookie(c, GUEST_CART_COOKIE)?.trim() ||
    null;

  if (!rawGuestToken) {
    return { kind: "GUEST", guestToken: null, guestTokenHash: null };
  }

  const keyring = await loadKeyring(c.env.KEYRING_JSON);
  const verified = await verifySignedGuestCartToken(keyring, rawGuestToken);
  return {
    kind: "GUEST",
    guestToken: rawGuestToken,
    guestTokenHash: verified.tokenHash
  };
}

function attachIssuedGuestCookie(
  c: Context<AppEnv>,
  issuedGuestToken: string | null
): void {
  if (!issuedGuestToken) {
    return;
  }
  c.header("X-Guest-Cart-Token", issuedGuestToken);
  setCookie(c, GUEST_CART_COOKIE, issuedGuestToken, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: 30 * 24 * 60 * 60
  });
}

export const getCartRoute = createRoute({
  method: "get",
  path: "/v1/cart",
  tags: ["Cart"],
  summary: "Get cart",
  responses: {
    200: jsonRes(CartViewResponseSchema),
    401: errRes(),
    403: errRes()
  }
});

export const getCartByIdRoute = createRoute({
  method: "get",
  path: "/v1/carts/{cartId}",
  tags: ["Cart"],
  summary: "Get cart by id",
  request: {
    params: z.strictObject({ cartId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(CartViewResponseSchema),
    401: errRes(),
    403: errRes(),
    404: errRes()
  }
});

export const addCartItemRoute = createRoute({
  method: "post",
  path: "/v1/cart/items",
  tags: ["Cart"],
  summary: "Add cart item",
  request: { body: jsonBody(CartAddItemRequestSchema) },
  responses: {
    200: jsonRes(CartViewResponseSchema),
    400: errRes(),
    401: errRes(),
    404: errRes(),
    409: errRes(),
    422: errRes()
  }
});

export const updateCartItemRoute = createRoute({
  method: "patch",
  path: "/v1/cart/items/{itemId}",
  tags: ["Cart"],
  summary: "Update cart item",
  request: {
    params: z.strictObject({ itemId: z.string().min(1).max(96) }),
    body: jsonBody(CartUpdateItemRequestSchema)
  },
  responses: {
    200: jsonRes(CartViewResponseSchema),
    400: errRes(),
    401: errRes(),
    404: errRes(),
    409: errRes(),
    422: errRes()
  }
});

export const removeCartItemRoute = createRoute({
  method: "delete",
  path: "/v1/cart/items/{itemId}",
  tags: ["Cart"],
  summary: "Remove cart item",
  request: {
    params: z.strictObject({ itemId: z.string().min(1).max(96) })
  },
  responses: {
    200: jsonRes(CartViewResponseSchema),
    401: errRes(),
    404: errRes()
  }
});

export const updateCartMetaRoute = createRoute({
  method: "patch",
  path: "/v1/cart",
  tags: ["Cart"],
  summary: "Update cart meta",
  request: { body: jsonBody(CartUpdateMetaRequestSchema) },
  responses: {
    200: jsonRes(CartViewResponseSchema),
    400: errRes(),
    401: errRes(),
    422: errRes()
  }
});

export function registerCartRoutes(app: OpenAPIHono<AppEnv>): void {
  app.openapi(getCartRoute, async (c) => {
    const actor = await resolveCartActor(c);
    const db = createRequestCoreDb(c);
    const view = await getActiveCartView({ db, actor });
    return c.json(
      validateResponseContract(c, CartViewResponseSchema, view),
      200
    );
  });

  app.openapi(getCartByIdRoute, async (c) => {
    const actor = await resolveCartActor(c);
    const { cartId } = c.req.valid("param");
    const db = createRequestCoreDb(c);
    const view = await getCartByIdScoped({ db, cartId, actor });
    return c.json(
      validateResponseContract(c, CartViewResponseSchema, view),
      200
    );
  });

  app.openapi(addCartItemRoute, async (c) => {
    const actor = await resolveCartActor(c);
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const { view, issuedGuestToken } = await addItemToCart({
      env: c.env,
      db,
      actor,
      input: body
    });
    attachIssuedGuestCookie(c, issuedGuestToken);
    return c.json(
      validateResponseContract(c, CartViewResponseSchema, view),
      200
    );
  });

  app.openapi(updateCartItemRoute, async (c) => {
    const actor = await resolveCartActor(c);
    const { itemId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const view = await updateCartItemScoped({
      env: c.env,
      db,
      actor,
      itemId,
      input: body
    });
    return c.json(
      validateResponseContract(c, CartViewResponseSchema, view),
      200
    );
  });

  app.openapi(removeCartItemRoute, async (c) => {
    const actor = await resolveCartActor(c);
    const { itemId } = c.req.valid("param");
    const db = createRequestCoreDb(c);
    const view = await removeCartItemScoped({
      env: c.env,
      db,
      actor,
      itemId
    });
    return c.json(
      validateResponseContract(c, CartViewResponseSchema, view),
      200
    );
  });

  app.openapi(updateCartMetaRoute, async (c) => {
    const actor = await resolveCartActor(c);
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    const { view, issuedGuestToken } = await updateCartMetadata({
      env: c.env,
      db,
      actor,
      input: body
    });
    attachIssuedGuestCookie(c, issuedGuestToken);
    return c.json(
      validateResponseContract(c, CartViewResponseSchema, view),
      200
    );
  });
}
