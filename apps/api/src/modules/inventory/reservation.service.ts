import { AppError } from "../../lib/errors";
import type { WorkerBindings } from "../../bindings";
import type {
  ReservationActionResult,
  ReserveResult
} from "../../durable-objects/inventory-gate.do";

function throwUnavailable(result: Extract<ReserveResult, { ok: false }>): never {
  throw new AppError(409, "PIECE_UNAVAILABLE", result.message);
}

/**
 * Reserves one barcoded silver piece for 20 minutes.
 * Throws `409 PIECE_UNAVAILABLE` if another buyer already holds or bought it.
 */
export async function reserveTaggedPiece(
  env: Pick<WorkerBindings, "DB_CORE" | "INVENTORY_GATE_DO">,
  args: {
    readonly pieceId: string;
    readonly ownerRef: string;
    readonly reservationId?: string;
    readonly nowMs?: number;
  }
): Promise<{ reservationId: string; expiresAtMs: number; variantId: string }> {
  const piece = await env.DB_CORE.prepare(
    "SELECT variant_id FROM pieces WHERE id = ? LIMIT 1"
  )
    .bind(args.pieceId)
    .first<{ variant_id: string }>();
  if (!piece) {
    throw new AppError(409, "PIECE_UNAVAILABLE", "Silver piece is no longer available");
  }

  const reservationId = args.reservationId ?? `res_${crypto.randomUUID()}`;
  const stub = env.INVENTORY_GATE_DO.getByName(piece.variant_id);
  const result = await stub.reservePiece({
    reservationId,
    pieceId: args.pieceId,
    ownerRef: args.ownerRef,
    ...(args.nowMs !== undefined ? { nowMs: args.nowMs } : {})
  });
  if (!result.ok) {
    throwUnavailable(result);
  }
  return {
    reservationId: result.reservationId,
    expiresAtMs: result.expiresAtMs,
    variantId: piece.variant_id
  };
}

export async function reserveSkuQuantity(
  env: Pick<WorkerBindings, "INVENTORY_GATE_DO">,
  args: {
    readonly variantId: string;
    readonly storeId: string;
    readonly qty: number;
    readonly ownerRef: string;
    readonly reservationId?: string;
    readonly nowMs?: number;
  }
): Promise<{ reservationId: string; expiresAtMs: number }> {
  const reservationId = args.reservationId ?? `res_${crypto.randomUUID()}`;
  const stub = env.INVENTORY_GATE_DO.getByName(args.variantId);
  const result = await stub.reserveSku({
    reservationId,
    variantId: args.variantId,
    storeId: args.storeId,
    qty: args.qty,
    ownerRef: args.ownerRef,
    ...(args.nowMs !== undefined ? { nowMs: args.nowMs } : {})
  });
  if (!result.ok) {
    throwUnavailable(result);
  }
  return { reservationId: result.reservationId, expiresAtMs: result.expiresAtMs };
}

function assertActionOk(result: ReservationActionResult): number {
  if (!result.ok) {
    throw new AppError(
      409,
      result.code === "RESERVATION_EXPIRED" ? "RATE_SNAPSHOT_EXPIRED" : "PIECE_UNAVAILABLE",
      result.message
    );
  }
  return result.affectedItems;
}

export async function releaseReservationForVariant(
  env: Pick<WorkerBindings, "INVENTORY_GATE_DO">,
  variantId: string,
  reservationId: string
): Promise<number> {
  const stub = env.INVENTORY_GATE_DO.getByName(variantId);
  return assertActionOk(await stub.releaseReservation(reservationId));
}

export async function consumeReservationForVariant(
  env: Pick<WorkerBindings, "INVENTORY_GATE_DO">,
  variantId: string,
  reservationId: string,
  orderId: string
): Promise<number> {
  const stub = env.INVENTORY_GATE_DO.getByName(variantId);
  return assertActionOk(await stub.consumeReservation(reservationId, orderId));
}
