import { eq } from "drizzle-orm";
import type {
  AdminTaggedPieceDto,
  HallmarkRecordInput,
  InventoryBalanceDto,
  RegisterTaggedPieceRequest,
  SetInventoryBalanceRequest
} from "@silver/api-contracts";
import type { AuthenticatedStaffContext, WorkerBindings } from "../../bindings";
import type { CoreDb } from "../../db/core-client";
import {
  pieces,
  productVariants,
  products,
  stores
} from "../../db/schema-core";
import { appendAuditLog } from "../../lib/audit-chain";
import { purgeEdgeAndNotifyStorefront } from "../../lib/edge-cache";
import { AppError } from "../../lib/errors";
import { refreshProductCardSummary } from "../catalogue/card-summary";
import { getComplianceConfig } from "../pricing/repository";

export async function setAdminInventoryBalance(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly executionCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly staff: AuthenticatedStaffContext;
  readonly input: SetInventoryBalanceRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<InventoryBalanceDto> {
  const nowMs = args.nowMs ?? Date.now();
  if (
    args.staff.role === "STORE_MANAGER" &&
    args.staff.assignedStoreId !== args.input.storeId
  ) {
    throw new AppError(
      403,
      "FORBIDDEN",
      "Store Manager can only adjust stock for their assigned store"
    );
  }

  const [variant] = await args.db
    .select({
      id: productVariants.id,
      productId: productVariants.productId,
      slug: products.slug,
      inventoryMode: products.inventoryMode
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(eq(productVariants.id, args.input.variantId))
    .limit(1);

  if (!variant) {
    throw new AppError(404, "NOT_FOUND", "Product variant was not found");
  }

  const [store] = await args.db
    .select({ id: stores.id })
    .from(stores)
    .where(eq(stores.id, args.input.storeId))
    .limit(1);
  if (!store) {
    throw new AppError(404, "NOT_FOUND", "Store was not found");
  }

  const existing = await args.env.DB_CORE.prepare(
    `SELECT id, available_qty, reserved_qty, quarantine_qty
     FROM inventory_balances
     WHERE variant_id = ? AND store_id = ?
     LIMIT 1`
  )
    .bind(args.input.variantId, args.input.storeId)
    .first<{
      id: string;
      available_qty: number;
      reserved_qty: number;
      quarantine_qty: number;
    }>();

  const balanceId = existing?.id ?? `inv_${crypto.randomUUID().slice(0, 12)}`;
  if (existing) {
    await args.env.DB_CORE.prepare(
      "UPDATE inventory_balances SET available_qty = ?, updated_at_ms = ? WHERE id = ?"
    )
      .bind(args.input.availableQty, nowMs, balanceId)
      .run();
  } else {
    await args.env.DB_CORE.prepare(
      `INSERT INTO inventory_balances (
        id, variant_id, store_id, available_qty, reserved_qty, quarantine_qty, updated_at_ms
      ) VALUES (?, ?, ?, ?, 0, 0, ?)`
    )
      .bind(
        balanceId,
        args.input.variantId,
        args.input.storeId,
        args.input.availableQty,
        nowMs
      )
      .run();
  }

  await refreshProductCardSummary(args.env.DB_CORE, variant.productId, nowMs);

  const audit = await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "INVENTORY_BALANCE_SET",
    entityType: "inventory_balances",
    entityId: balanceId,
    before: existing ? { availableQty: existing.available_qty } : null,
    after: {
      variantId: args.input.variantId,
      storeId: args.input.storeId,
      availableQty: args.input.availableQty
    },
    requestId: args.requestId,
    nowMs
  });

  await purgeEdgeAndNotifyStorefront({
    env: args.env,
    executionCtx: args.executionCtx,
    namespaces: ["catalogue"],
    revalidate: {
      tags: ["catalogue:products", `product:${variant.slug}`],
      paths: ["/", `/products/${variant.slug}`]
    },
    nowMs
  });

  return {
    id: balanceId,
    variantId: args.input.variantId,
    storeId: args.input.storeId,
    availableQty: args.input.availableQty,
    reservedQty: existing?.reserved_qty ?? 0,
    quarantineQty: existing?.quarantine_qty ?? 0,
    auditEntryHash: audit.entryHash
  };
}

export async function registerAdminTaggedPiece(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly executionCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly staff: AuthenticatedStaffContext;
  readonly input: RegisterTaggedPieceRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<AdminTaggedPieceDto> {
  const nowMs = args.nowMs ?? Date.now();
  if (
    args.staff.role === "STORE_MANAGER" &&
    args.staff.assignedStoreId !== args.input.storeId
  ) {
    throw new AppError(
      403,
      "FORBIDDEN",
      "Store Manager can only register tagged pieces for their assigned store"
    );
  }

  const [variant] = await args.db
    .select({
      id: productVariants.id,
      productId: productVariants.productId,
      slug: products.slug,
      inventoryMode: products.inventoryMode
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(eq(productVariants.id, args.input.variantId))
    .limit(1);

  if (!variant) {
    throw new AppError(404, "NOT_FOUND", "Product variant was not found");
  }
  if (variant.inventoryMode !== "TAGGED_PIECE") {
    throw new AppError(
      422,
      "UNPROCESSABLE_ENTITY",
      "Tagged barcoded pieces can only be registered on TAGGED_PIECE products"
    );
  }

  const [store] = await args.db
    .select({ id: stores.id })
    .from(stores)
    .where(eq(stores.id, args.input.storeId))
    .limit(1);
  if (!store) {
    throw new AppError(404, "NOT_FOUND", "Store was not found");
  }

  // Enforce dynamic BIS Silver Hallmarking Policy from compliance_config
  const compliance = await getComplianceConfig(args.db);
  if (compliance && !args.input.hallmark) {
    const policy = compliance.silverHallmarkPolicy;
    const mandatoryAll925 =
      policy === "MANDATORY_ALL_925" && args.input.purity === "925";
    const mandatoryByWeight =
      policy === "MANDATORY_ABOVE_WEIGHT_MG" &&
      args.input.weight.netMg >= compliance.hallmarkMandatoryWeightMg;
    if (mandatoryAll925 || mandatoryByWeight) {
      throw new AppError(
        422,
        "UNPROCESSABLE_ENTITY",
        "BIS Hallmark HUID record is mandatory for this silver piece under active compliance policy",
        [{ path: "hallmark", message: "Hallmark HUID is required" }]
      );
    }
  }

  const pieceId = `piece_${crypto.randomUUID().slice(0, 12)}`;
  const existingBalance = await args.env.DB_CORE.prepare(
    "SELECT id FROM inventory_balances WHERE variant_id = ? AND store_id = ? LIMIT 1"
  )
    .bind(args.input.variantId, args.input.storeId)
    .first<{ id: string }>();

  const stmts: D1PreparedStatement[] = [
    args.env.DB_CORE.prepare(
      `INSERT INTO pieces (
        id, barcode_tag, product_id, variant_id, store_id, purity,
        gross_weight_mg, less_weight_mg, net_weight_mg,
        supplier_cost_paise, warehouse_bin_code, status,
        reservation_id, reserved_until_ms, sold_order_id, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', NULL, NULL, NULL, ?, ?)`
    ).bind(
      pieceId,
      args.input.barcodeTag,
      variant.productId,
      args.input.variantId,
      args.input.storeId,
      args.input.purity,
      args.input.weight.grossMg,
      args.input.weight.lessMg,
      args.input.weight.netMg,
      args.input.supplierCostPaise,
      args.input.warehouseBinCode,
      nowMs,
      nowMs
    )
  ];

  if (args.input.hallmark) {
    const hm = args.input.hallmark;
    stmts.push(
      args.env.DB_CORE.prepare(
        `INSERT INTO hallmark_records (
          id, piece_id, huid_code, bis_assay_centre_name, bis_licence_no,
          certified_purity, certificate_r2_key, hallmarked_at_ms, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        `hm_${crypto.randomUUID().slice(0, 12)}`,
        pieceId,
        hm.huidCode,
        hm.bisAssayCentreName,
        hm.bisLicenceNo,
        hm.certifiedPurity,
        hm.certificateR2Key,
        Date.parse(hm.hallmarkedAt),
        nowMs
      )
    );
  }

  if (existingBalance) {
    stmts.push(
      args.env.DB_CORE.prepare(
        "UPDATE inventory_balances SET available_qty = available_qty + 1, updated_at_ms = ? WHERE id = ?"
      ).bind(nowMs, existingBalance.id)
    );
  } else {
    stmts.push(
      args.env.DB_CORE.prepare(
        `INSERT INTO inventory_balances (
          id, variant_id, store_id, available_qty, reserved_qty, quarantine_qty, updated_at_ms
        ) VALUES (?, ?, ?, 1, 0, 0, ?)`
      ).bind(
        `inv_${crypto.randomUUID().slice(0, 12)}`,
        args.input.variantId,
        args.input.storeId,
        nowMs
      )
    );
  }

  try {
    await args.env.DB_CORE.batch(stmts);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("UNIQUE constraint failed")) {
      throw new AppError(
        409,
        "CONFLICT",
        "Barcode tag or BIS Hallmark HUID already exists"
      );
    }
    throw err;
  }

  await refreshProductCardSummary(args.env.DB_CORE, variant.productId, nowMs);

  const audit = await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "PIECE_REGISTERED",
    entityType: "pieces",
    entityId: pieceId,
    after: {
      barcodeTag: args.input.barcodeTag,
      variantId: args.input.variantId,
      storeId: args.input.storeId,
      netMg: args.input.weight.netMg,
      huidCode: args.input.hallmark?.huidCode ?? null
    },
    requestId: args.requestId,
    nowMs
  });

  await purgeEdgeAndNotifyStorefront({
    env: args.env,
    executionCtx: args.executionCtx,
    namespaces: ["catalogue"],
    revalidate: {
      tags: ["catalogue:products", `product:${variant.slug}`],
      paths: ["/", `/products/${variant.slug}`]
    },
    nowMs
  });

  return {
    pieceId,
    barcodeTag: args.input.barcodeTag,
    productId: variant.productId,
    variantId: args.input.variantId,
    storeId: args.input.storeId,
    purity: args.input.purity,
    weight: args.input.weight,
    status: "available",
    huidCode: args.input.hallmark?.huidCode ?? null,
    auditEntryHash: audit.entryHash
  };
}

export async function attachPieceHallmarkRecord(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly executionCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly staff: AuthenticatedStaffContext;
  readonly pieceId: string;
  readonly input: HallmarkRecordInput;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<AdminTaggedPieceDto> {
  const nowMs = args.nowMs ?? Date.now();
  const [piece] = await args.db
    .select()
    .from(pieces)
    .where(eq(pieces.id, args.pieceId))
    .limit(1);

  if (!piece) {
    throw new AppError(404, "NOT_FOUND", "Tagged silver piece was not found");
  }

  try {
    await args.env.DB_CORE.prepare(
      `INSERT INTO hallmark_records (
        id, piece_id, huid_code, bis_assay_centre_name, bis_licence_no,
        certified_purity, certificate_r2_key, hallmarked_at_ms, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        `hm_${crypto.randomUUID().slice(0, 12)}`,
        piece.id,
        args.input.huidCode,
        args.input.bisAssayCentreName,
        args.input.bisLicenceNo,
        args.input.certifiedPurity,
        args.input.certificateR2Key,
        Date.parse(args.input.hallmarkedAt),
        nowMs
      )
      .run();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("UNIQUE constraint failed")) {
      throw new AppError(
        409,
        "CONFLICT",
        "Piece already has a hallmark record or HUID code is duplicate"
      );
    }
    throw err;
  }

  const audit = await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "PIECE_HALLMARK_ATTACHED",
    entityType: "pieces",
    entityId: piece.id,
    after: {
      huidCode: args.input.huidCode,
      certifiedPurity: args.input.certifiedPurity
    },
    requestId: args.requestId,
    nowMs
  });

  await purgeEdgeAndNotifyStorefront({
    env: args.env,
    executionCtx: args.executionCtx,
    namespaces: ["catalogue"],
    revalidate: { tags: ["catalogue:products"] },
    nowMs
  });

  return {
    pieceId: piece.id,
    barcodeTag: piece.barcodeTag,
    productId: piece.productId,
    variantId: piece.variantId,
    storeId: piece.storeId,
    purity: piece.purity,
    weight: {
      grossMg: piece.grossWeightMg,
      lessMg: piece.lessWeightMg,
      netMg: piece.netWeightMg
    },
    status: piece.status,
    huidCode: args.input.huidCode,
    auditEntryHash: audit.entryHash
  };
}
