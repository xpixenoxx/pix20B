import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  AdminProductMutationResponseSchema,
  AttachProductMediaRequestSchema,
  CatalogueProductListQuerySchema,
  CategoryListResponseSchema,
  CollectionListResponseSchema,
  CreateAdminProductRequestSchema,
  MediaUploadUrlResponseSchema,
  ProductCardPageResponseSchema,
  ProductDetailResponseSchema,
  RequestMediaUploadUrlSchema,
  UpdateAdminProductRequestSchema
} from "@silver/api-contracts";
import type { AppEnv } from "../../bindings";
import { createRequestCoreDb } from "../../db/core-client";
import { loadKeyring } from "../../lib/crypto-keyring";
import { resolveWithEdgeSwr } from "../../lib/edge-cache";
import { AppError } from "../../lib/errors";
import { errRes, jsonBody, jsonRes } from "../../lib/openapi-helpers";
import { requireStaff } from "../../middleware/auth-guard";
import { validateResponseContract } from "../../middleware/response-contract";
import {
  attachAdminProductMedia,
  createAdminProduct,
  issueAdminMediaUploadUrl,
  updateAdminProduct
} from "./admin.service";
import {
  getStorefrontCategories,
  getStorefrontCollections,
  getStorefrontProductDetail,
  getStorefrontProductPage
} from "./service";

export const listCategoriesRoute = createRoute({
  method: "get",
  path: "/v1/catalogue/categories",
  tags: ["Catalogue"],
  summary: "List categories",
  responses: { 200: jsonRes(CategoryListResponseSchema) }
});

export const listCollectionsRoute = createRoute({
  method: "get",
  path: "/v1/catalogue/collections",
  tags: ["Catalogue"],
  summary: "List collections",
  responses: { 200: jsonRes(CollectionListResponseSchema) }
});

export const listProductsRoute = createRoute({
  method: "get",
  path: "/v1/catalogue/products",
  tags: ["Catalogue"],
  summary: "List products",
  request: { query: CatalogueProductListQuerySchema },
  responses: {
    200: jsonRes(ProductCardPageResponseSchema),
    400: errRes(),
    503: errRes()
  }
});

export const getProductDetailRoute = createRoute({
  method: "get",
  path: "/v1/catalogue/products/{slug}",
  tags: ["Catalogue"],
  summary: "Get product detail",
  request: {
    params: z.strictObject({ slug: z.string().min(1).max(160) })
  },
  responses: {
    200: jsonRes(ProductDetailResponseSchema),
    404: errRes()
  }
});

export function registerCatalogueRoutes(app: OpenAPIHono<AppEnv>): void {
  app.openapi(listCategoriesRoute, async (c) => {
    const data = await resolveWithEdgeSwr(
      c,
      { namespace: "catalogue", ttlSeconds: 60, swrSeconds: 300 },
      async () => {
        const db = createRequestCoreDb(c);
        const payload = await getStorefrontCategories(db);
        return validateResponseContract(c, CategoryListResponseSchema, payload);
      }
    );
    return c.json(data, 200);
  });

  app.openapi(listCollectionsRoute, async (c) => {
    const data = await resolveWithEdgeSwr(
      c,
      { namespace: "catalogue", ttlSeconds: 60, swrSeconds: 300 },
      async () => {
        const db = createRequestCoreDb(c);
        const payload = await getStorefrontCollections(db);
        return validateResponseContract(
          c,
          CollectionListResponseSchema,
          payload
        );
      }
    );
    return c.json(data, 200);
  });

  app.openapi(listProductsRoute, async (c) => {
    const query = c.req.valid("query");
    const data = await resolveWithEdgeSwr(
      c,
      { namespace: "catalogue", ttlSeconds: 30, swrSeconds: 120 },
      async () => {
        const db = createRequestCoreDb(c);
        const keyring = await loadKeyring(c.env.KEYRING_JSON);
        const page = await getStorefrontProductPage(
          db,
          keyring,
          query,
          Date.now()
        );
        return validateResponseContract(
          c,
          ProductCardPageResponseSchema,
          page
        );
      }
    );
    return c.json(data, 200);
  });

  app.openapi(getProductDetailRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const data = await resolveWithEdgeSwr(
      c,
      { namespace: "catalogue", ttlSeconds: 60, swrSeconds: 300 },
      async () => {
        const db = createRequestCoreDb(c);
        const detail = await getStorefrontProductDetail(db, slug);
        return validateResponseContract(
          c,
          ProductDetailResponseSchema,
          detail
        );
      }
    );
    return c.json(data, 200);
  });

  // ---- GATE-06 Admin Back-Office Media & Catalogue Mutations ----
  const mediaUploadUrlRoute = createRoute({
    method: "post",
    path: "/v1/media/upload-url",
    tags: ["Admin Catalogue & Media"],
    summary: "Create presigned R2 URL",
    request: { body: jsonBody(RequestMediaUploadUrlSchema) },
    responses: {
      200: jsonRes(MediaUploadUrlResponseSchema),
      400: errRes(),
      401: errRes(),
      403: errRes()
    }
  });

  const createAdminProductRoute = createRoute({
    method: "post",
    path: "/v1/admin/catalogue/products",
    tags: ["Admin Catalogue & Media"],
    summary: "Create product",
    request: { body: jsonBody(CreateAdminProductRequestSchema) },
    responses: {
      201: jsonRes(AdminProductMutationResponseSchema),
      400: errRes(),
      401: errRes(),
      403: errRes(),
      409: errRes(),
      422: errRes()
    }
  });

  const updateAdminProductRoute = createRoute({
    method: "patch",
    path: "/v1/admin/catalogue/products/{productId}",
    tags: ["Admin Catalogue & Media"],
    summary: "Update product",
    request: {
      params: z.strictObject({ productId: z.string().min(1).max(96) }),
      body: jsonBody(UpdateAdminProductRequestSchema)
    },
    responses: {
      200: jsonRes(AdminProductMutationResponseSchema),
      401: errRes(),
      403: errRes(),
      404: errRes()
    }
  });

  const attachProductMediaRoute = createRoute({
    method: "post",
    path: "/v1/admin/catalogue/products/{productId}/media",
    tags: ["Admin Catalogue & Media"],
    summary: "Attach product media",
    request: {
      params: z.strictObject({ productId: z.string().min(1).max(96) }),
      body: jsonBody(AttachProductMediaRequestSchema)
    },
    responses: {
      201: jsonRes(AdminProductMutationResponseSchema),
      401: errRes(),
      403: errRes(),
      404: errRes()
    }
  });

  app.use(
    "/v1/media/upload-url",
    requireStaff({
      allowedRoles: ["OWNER", "ADMIN", "CATALOGUE_MANAGER", "DISPATCH_STAFF"]
    })
  );
  app.use(
    "/v1/admin/catalogue/*",
    requireStaff({ allowedRoles: ["OWNER", "ADMIN", "CATALOGUE_MANAGER"] })
  );

  app.openapi(mediaUploadUrlRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const body = c.req.valid("json");
    const signed = await issueAdminMediaUploadUrl({
      env: c.env,
      staff,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, MediaUploadUrlResponseSchema, signed),
      200
    );
  });

  app.openapi(createAdminProductRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    let execCtx: Pick<ExecutionContext, "waitUntil"> | undefined;
    try {
      execCtx = c.executionCtx;
    } catch {
      execCtx = undefined;
    }
    const created = await createAdminProduct({
      env: c.env,
      db,
      executionCtx: execCtx,
      staff,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, AdminProductMutationResponseSchema, created),
      201
    );
  });

  app.openapi(updateAdminProductRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { productId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    let execCtx: Pick<ExecutionContext, "waitUntil"> | undefined;
    try {
      execCtx = c.executionCtx;
    } catch {
      execCtx = undefined;
    }
    const updated = await updateAdminProduct({
      env: c.env,
      db,
      executionCtx: execCtx,
      staff,
      productId,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, AdminProductMutationResponseSchema, updated),
      200
    );
  });

  app.openapi(attachProductMediaRoute, async (c) => {
    const staff = c.get("authStaff");
    if (!staff) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { productId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = createRequestCoreDb(c);
    let execCtx: Pick<ExecutionContext, "waitUntil"> | undefined;
    try {
      execCtx = c.executionCtx;
    } catch {
      execCtx = undefined;
    }
    const updated = await attachAdminProductMedia({
      env: c.env,
      db,
      executionCtx: execCtx,
      staff,
      productId,
      input: body,
      requestId: c.get("requestId")
    });
    return c.json(
      validateResponseContract(c, AdminProductMutationResponseSchema, updated),
      201
    );
  });
}
