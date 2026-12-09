import { eq } from "drizzle-orm";
import type {
  AdminProductMutationResponse,
  AttachProductMediaRequest,
  CreateAdminProductRequest,
  MediaUploadUrlResponse,
  RequestMediaUploadUrl,
  UpdateAdminProductRequest
} from "@silver/api-contracts";
import type { AuthenticatedStaffContext, WorkerBindings } from "../../bindings";
import type { CoreDb } from "../../db/core-client";
import { products } from "../../db/schema-core";
import { appendAuditLog } from "../../lib/audit-chain";
import { purgeEdgeAndNotifyStorefront } from "../../lib/edge-cache";
import { AppError } from "../../lib/errors";
import { generatePresignedR2UploadUrls } from "../../lib/r2-presign";
import { refreshProductCardSummary } from "./card-summary";
import { mapProductDetail } from "./mapper";
import {
  findCategoryById,
  listActiveVariantsForProduct,
  listMediaForProduct,
  type ProductRow
} from "./repository";

async function findProductById(
  db: CoreDb,
  productId: string
): Promise<ProductRow | undefined> {
  const rows = await db
    .select()
    .from(products)
    .where(eq(products.id, productId))
    .limit(1);
  return rows[0];
}

async function buildAdminProductDetail(db: CoreDb, productId: string) {
  const product = await findProductById(db, productId);
  if (!product) {
    throw new AppError(404, "NOT_FOUND", "Product was not found");
  }
  const [category, variants, media] = await Promise.all([
    findCategoryById(db, product.categoryId),
    listActiveVariantsForProduct(db, product.id),
    listMediaForProduct(db, product.id)
  ]);
  if (!category) {
    throw new AppError(404, "NOT_FOUND", "Product category was not found");
  }
  return mapProductDetail(product, category, variants, media);
}

export async function issueAdminMediaUploadUrl(args: {
  readonly env: WorkerBindings;
  readonly staff: AuthenticatedStaffContext;
  readonly input: RequestMediaUploadUrl;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<MediaUploadUrlResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const signed = await generatePresignedR2UploadUrls(
    args.env,
    args.input,
    nowMs
  );

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "MEDIA_UPLOAD_URL_ISSUED",
    entityType: "media_uploads",
    entityId: signed.assetId,
    after: {
      purpose: signed.purpose,
      mimeType: signed.mimeType,
      primaryR2Key: signed.primary.r2Key,
      hasMultiSizeVariants: signed.variants !== null
    },
    requestId: args.requestId,
    nowMs
  });

  return signed;
}

export async function createAdminProduct(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly executionCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly staff: AuthenticatedStaffContext;
  readonly input: CreateAdminProductRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<AdminProductMutationResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const category = await findCategoryById(args.db, args.input.categoryId);
  if (!category) {
    throw new AppError(422, "UNPROCESSABLE_ENTITY", "Unknown categoryId", [
      { path: "categoryId", message: "Category does not exist" }
    ]);
  }

  const existingSlug = await args.env.DB_CORE.prepare(
    "SELECT id FROM products WHERE slug = ? LIMIT 1"
  )
    .bind(args.input.slug)
    .first<{ id: string }>();
  if (existingSlug) {
    throw new AppError(
      409,
      "CONFLICT",
      `Product slug '${args.input.slug}' already exists`
    );
  }

  const productId = `prod_${crypto.randomUUID().slice(0, 12)}`;
  const sortedMedia = [...args.input.media].sort(
    (a, b) => a.sortOrder - b.sortOrder
  );
  const initialCardSummary = {
    slug: args.input.slug,
    title: args.input.title,
    purity: args.input.purity,
    netWeightMg: args.input.referenceWeight.netMg,
    inStock: false,
    thumbnailR2Key: sortedMedia[0]?.r2Key400w ?? null
  };

  const publishedAtMs = args.input.status === "ACTIVE" ? nowMs : null;
  const statements: D1PreparedStatement[] = [
    args.env.DB_CORE.prepare(
      `INSERT INTO products (
        id, slug, title, subtitle, description, category_id, primary_collection_id,
        hsn_code, purity, inventory_mode, making_charge_mode, making_charge_value, stone_charge_paise,
        reference_gross_weight_mg, reference_less_weight_mg, reference_net_weight_mg,
        custom_attributes_json, card_summary_json, status, published_at_ms, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      productId,
      args.input.slug,
      args.input.title,
      args.input.subtitle,
      args.input.description,
      args.input.categoryId,
      args.input.primaryCollectionId,
      args.input.hsnCode,
      args.input.purity,
      args.input.inventoryMode,
      args.input.makingChargeMode,
      args.input.makingChargeValue,
      args.input.stoneChargePaise,
      args.input.referenceWeight.grossMg,
      args.input.referenceWeight.lessMg,
      args.input.referenceWeight.netMg,
      JSON.stringify(args.input.attributes),
      JSON.stringify(initialCardSummary),
      args.input.status,
      publishedAtMs,
      nowMs,
      nowMs
    )
  ];

  for (const variant of args.input.variants) {
    const variantId = `var_${crypto.randomUUID().slice(0, 12)}`;
    statements.push(
      args.env.DB_CORE.prepare(
        `INSERT INTO product_variants (
          id, product_id, sku_code, title, size_label,
          gross_weight_mg, less_weight_mg, net_weight_mg,
          making_charge_override_paise, stone_charge_paise, is_active, sort_order, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      ).bind(
        variantId,
        productId,
        variant.skuCode,
        variant.title,
        variant.sizeLabel,
        variant.weight.grossMg,
        variant.weight.lessMg,
        variant.weight.netMg,
        variant.makingChargeOverridePaise,
        variant.stoneChargePaise,
        variant.sortOrder,
        nowMs,
        nowMs
      )
    );
  }

  for (const mediaItem of sortedMedia) {
    const mediaId = `med_${crypto.randomUUID().slice(0, 12)}`;
    statements.push(
      args.env.DB_CORE.prepare(
        `INSERT INTO product_media (
          id, product_id, variant_id, r2_key_400w, r2_key_800w, r2_key_1800w,
          mime_type, alt_text, blur_data_url, width_px, height_px, sort_order, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        mediaId,
        productId,
        mediaItem.variantId,
        mediaItem.r2Key400w,
        mediaItem.r2Key800w,
        mediaItem.r2Key1800w,
        mediaItem.mimeType,
        mediaItem.altText,
        mediaItem.blurDataUrl,
        mediaItem.widthPx,
        mediaItem.heightPx,
        mediaItem.sortOrder,
        nowMs
      )
    );
  }

  try {
    await args.env.DB_CORE.batch(statements);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("UNIQUE constraint failed")) {
      throw new AppError(
        409,
        "CONFLICT",
        "Product slug or variant SKU code already exists"
      );
    }
    throw err;
  }

  const audit = await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "PRODUCT_CREATED",
    entityType: "products",
    entityId: productId,
    after: {
      slug: args.input.slug,
      title: args.input.title,
      purity: args.input.purity,
      status: args.input.status,
      variantCount: args.input.variants.length
    },
    requestId: args.requestId,
    nowMs
  });

  await purgeEdgeAndNotifyStorefront({
    env: args.env,
    executionCtx: args.executionCtx,
    namespaces: ["catalogue"],
    revalidate: {
      tags: ["catalogue:products", `product:${args.input.slug}`],
      paths: ["/", `/products/${args.input.slug}`]
    },
    nowMs
  });

  const detail = await buildAdminProductDetail(args.db, productId);
  return { product: detail, auditEntryHash: audit.entryHash };
}

export async function updateAdminProduct(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly executionCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly staff: AuthenticatedStaffContext;
  readonly productId: string;
  readonly input: UpdateAdminProductRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<AdminProductMutationResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const existing = await findProductById(args.db, args.productId);
  if (!existing) {
    throw new AppError(404, "NOT_FOUND", "Product was not found");
  }

  const nextTitle = args.input.title ?? existing.title;
  const nextSubtitle =
    args.input.subtitle !== undefined ? args.input.subtitle : existing.subtitle;
  const nextDescription = args.input.description ?? existing.description;
  const nextMakingMode =
    args.input.makingChargeMode ?? existing.makingChargeMode;
  const nextMakingValue =
    args.input.makingChargeValue ?? existing.makingChargeValue;
  const nextStonePaise =
    args.input.stoneChargePaise ?? existing.stoneChargePaise;
  const nextAttrsJson =
    args.input.attributes !== undefined
      ? JSON.stringify(args.input.attributes)
      : existing.customAttributesJson;
  const nextStatus = args.input.status ?? existing.status;
  const nextPublishedAtMs =
    nextStatus === "ACTIVE" && existing.publishedAtMs === null
      ? nowMs
      : existing.publishedAtMs;

  await args.env.DB_CORE.prepare(
    `UPDATE products
     SET title = ?,
         subtitle = ?,
         description = ?,
         making_charge_mode = ?,
         making_charge_value = ?,
         stone_charge_paise = ?,
         custom_attributes_json = ?,
         status = ?,
         published_at_ms = ?,
         updated_at_ms = ?
     WHERE id = ?`
  )
    .bind(
      nextTitle,
      nextSubtitle,
      nextDescription,
      nextMakingMode,
      nextMakingValue,
      nextStonePaise,
      nextAttrsJson,
      nextStatus,
      nextPublishedAtMs,
      nowMs,
      existing.id
    )
    .run();

  await refreshProductCardSummary(args.env.DB_CORE, existing.id, nowMs);

  const audit = await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "PRODUCT_UPDATED",
    entityType: "products",
    entityId: existing.id,
    before: {
      title: existing.title,
      makingChargeMode: existing.makingChargeMode,
      makingChargeValue: existing.makingChargeValue,
      stoneChargePaise: existing.stoneChargePaise,
      status: existing.status
    },
    after: {
      title: nextTitle,
      makingChargeMode: nextMakingMode,
      makingChargeValue: nextMakingValue,
      stoneChargePaise: nextStonePaise,
      status: nextStatus
    },
    requestId: args.requestId,
    nowMs
  });

  await purgeEdgeAndNotifyStorefront({
    env: args.env,
    executionCtx: args.executionCtx,
    namespaces: ["catalogue"],
    revalidate: {
      tags: ["catalogue:products", `product:${existing.slug}`],
      paths: ["/", `/products/${existing.slug}`]
    },
    nowMs
  });

  const detail = await buildAdminProductDetail(args.db, existing.id);
  return { product: detail, auditEntryHash: audit.entryHash };
}

export async function attachAdminProductMedia(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly executionCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly staff: AuthenticatedStaffContext;
  readonly productId: string;
  readonly input: AttachProductMediaRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<AdminProductMutationResponse> {
  const nowMs = args.nowMs ?? Date.now();
  const existing = await findProductById(args.db, args.productId);
  if (!existing) {
    throw new AppError(404, "NOT_FOUND", "Product was not found");
  }

  const mediaId = `med_${crypto.randomUUID().slice(0, 12)}`;
  await args.env.DB_CORE.prepare(
    `INSERT INTO product_media (
      id, product_id, variant_id, r2_key_400w, r2_key_800w, r2_key_1800w,
      mime_type, alt_text, blur_data_url, width_px, height_px, sort_order, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      mediaId,
      existing.id,
      args.input.variantId,
      args.input.r2Key400w,
      args.input.r2Key800w,
      args.input.r2Key1800w,
      args.input.mimeType,
      args.input.altText,
      args.input.blurDataUrl,
      args.input.widthPx,
      args.input.heightPx,
      args.input.sortOrder,
      nowMs
    )
    .run();

  await refreshProductCardSummary(args.env.DB_CORE, existing.id, nowMs);

  const audit = await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "PRODUCT_MEDIA_ATTACHED",
    entityType: "products",
    entityId: existing.id,
    after: {
      mediaId,
      r2Key400w: args.input.r2Key400w,
      r2Key1800w: args.input.r2Key1800w,
      mimeType: args.input.mimeType
    },
    requestId: args.requestId,
    nowMs
  });

  await purgeEdgeAndNotifyStorefront({
    env: args.env,
    executionCtx: args.executionCtx,
    namespaces: ["catalogue"],
    revalidate: {
      tags: ["catalogue:products", `product:${existing.slug}`],
      paths: ["/", `/products/${existing.slug}`]
    },
    nowMs
  });

  const detail = await buildAdminProductDetail(args.db, existing.id);
  return { product: detail, auditEntryHash: audit.entryHash };
}
