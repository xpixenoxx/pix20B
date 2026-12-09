import {
  CheckoutShippingAddressViewSchema,
  ShipmentStatusSchema,
  type CarrierTierDto,
  type CodBlockedReason,
  type ManifestShipmentRequest,
  type RecordDispatchProofRequest,
  type ShipmentDto,
  type ShipmentStatusDto,
  type ShippingServiceabilityQuery,
  type ShippingServiceabilityResponse,
  type TrackingWebhookAck
} from "@silver/api-contracts";
import { z } from "zod";
import type {
  AuthenticatedStaffContext,
  WorkerBindings
} from "../../bindings";
import type { CoreDb } from "../../db/core-client";
import { BlueDartDirectAdapter } from "../../integrations/shipping/bluedart-direct.adapter";
import { BvcEshipAdapter } from "../../integrations/shipping/bvc-eship.adapter";
import type { ShippingCarrierPort } from "../../integrations/shipping/port";
import { Sequel247Adapter } from "../../integrations/shipping/sequel247.adapter";
import { appendAuditLog } from "../../lib/audit-chain";
import { decryptPii, loadKeyring } from "../../lib/crypto-keyring";
import { AppError } from "../../lib/errors";
import { writeSecurityEvent } from "../../lib/security-events";
import { resolveSystemFlags } from "../../lib/system-flags";
import { decryptCustomerProfile } from "../customers/mapper";
import { findCustomerById } from "../customers/repository";
import {
  dispatchOutboxIdsBestEffort,
  enqueueNotifications
} from "../notifications/outbox.service";
import {
  mapServiceablePincode,
  mapShipmentDto,
  mapUnserviceablePincode
} from "./mapper";
import {
  findOrderForShipmentCreation,
  findServiceablePincode,
  findShipmentByAwb,
  findShipmentById,
  findShipmentByOrderId,
  findShipmentForCustomerOrder,
  orderHasHallmarkedPiece,
  type ServiceablePincodeRow
} from "./repository";

/** Default COD cap: ₹2,500 = 250,000 paise (mirrors `compliance_config.max_cod_order_paise`). */
export const DEFAULT_MAX_COD_ORDER_PAISE = 250_000;
/** Tier 1B threshold: >= ₹15,000 = 1,500,000 paise -> Sequel247 vaulted custody. */
const SEQUEL_VALUE_THRESHOLD_PAISE = 1_500_000;
/** Tier 1A threshold: >= ₹4,000 = 400,000 paise (or hallmarked unique silver) -> BVC eSHIP. */
const BVC_VALUE_THRESHOLD_PAISE = 400_000;
const MAX_TRACKING_WEBHOOK_AGE_MS = 5 * 60 * 1000;
const encoder = new TextEncoder();

export function resolveMaxCodOrderPaise(
  env: Pick<WorkerBindings, "MAX_COD_ORDER_PAISE">
): number {
  if (!env.MAX_COD_ORDER_PAISE) {
    return DEFAULT_MAX_COD_ORDER_PAISE;
  }
  const parsed = Number.parseInt(env.MAX_COD_ORDER_PAISE, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return DEFAULT_MAX_COD_ORDER_PAISE;
  }
  return parsed;
}

export function selectCarrierTierForPin(args: {
  readonly pin: ServiceablePincodeRow;
  readonly cartValueMinor: number;
  readonly containsHallmarkedPiece: boolean;
}): CarrierTierDto | null {
  const { pin, cartValueMinor, containsHallmarkedPiece } = args;

  if (cartValueMinor >= SEQUEL_VALUE_THRESHOLD_PAISE) {
    if (pin.sequelSupported === 1) return "SEQUEL247";
    if (pin.bvcSupported === 1) return "BVC_ESHIP";
    return null;
  }

  if (cartValueMinor >= BVC_VALUE_THRESHOLD_PAISE || containsHallmarkedPiece) {
    if (pin.bvcSupported === 1) return "BVC_ESHIP";
    if (pin.sequelSupported === 1) return "SEQUEL247";
    return null;
  }

  if (pin.expressSupported === 1) return "BLUEDART_DIRECT";
  if (pin.bvcSupported === 1) return "BVC_ESHIP";
  if (pin.sequelSupported === 1) return "SEQUEL247";
  return null;
}

export async function checkShippingServiceability(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly query: ShippingServiceabilityQuery;
}): Promise<ShippingServiceabilityResponse> {
  const maxCodOrderPaise = resolveMaxCodOrderPaise(args.env);
  const pin = await findServiceablePincode(args.db, args.query.pincode);

  if (!pin || pin.isServiceable !== 1) {
    return mapUnserviceablePincode(args.query.pincode, maxCodOrderPaise, pin);
  }

  const carrierTier = selectCarrierTierForPin({
    pin,
    cartValueMinor: args.query.cartValueMinor,
    containsHallmarkedPiece: args.query.containsHallmarkedPiece === "true"
  });

  if (!carrierTier) {
    return mapUnserviceablePincode(args.query.pincode, maxCodOrderPaise, pin);
  }

  const flags = resolveSystemFlags(args.env);
  let codBlockedReason: CodBlockedReason | null = null;

  if (!flags.codGlobalEnabled) {
    codBlockedReason = "COD_GLOBALLY_DISABLED";
  } else if (pin.isHighRto === 1) {
    codBlockedReason = "HIGH_RTO_PINCODE";
  } else if (pin.codAllowed !== 1) {
    codBlockedReason = "PINCODE_COD_DISABLED";
  } else if (args.query.cartValueMinor > maxCodOrderPaise) {
    codBlockedReason = "ORDER_VALUE_EXCEEDS_COD_LIMIT";
  }

  return mapServiceablePincode({
    pin,
    carrierTier,
    codAvailable: codBlockedReason === null,
    codBlockedReason,
    maxCodOrderPaise
  });
}

function createCarrierAdapter(
  tier: CarrierTierDto,
  env: WorkerBindings
): ShippingCarrierPort {
  if (tier === "BVC_ESHIP") return new BvcEshipAdapter(env);
  if (tier === "SEQUEL247") return new Sequel247Adapter(env);
  return new BlueDartDirectAdapter(env);
}

// ---------- Insured Shipment Creation, R2 Tamper-Seal Gate & Tracking ----------

export async function createOrderShipment(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly staff: AuthenticatedStaffContext;
  readonly orderId: string;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<{ shipment: ShipmentDto; created: boolean }> {
  const nowMs = args.nowMs ?? Date.now();
  const existing = await findShipmentByOrderId(args.db, args.orderId);
  if (existing) {
    return { shipment: mapShipmentDto(existing), created: false };
  }

  const order = await findOrderForShipmentCreation(args.db, args.orderId);
  if (!order) {
    throw new AppError(404, "NOT_FOUND", "Order not found");
  }
  if (order.channel !== "ONLINE" || !order.shippingAddressEnc) {
    throw new AppError(
      422,
      "UNPROCESSABLE_ENTITY",
      "Only ONLINE orders with a shipping address can be dispatched"
    );
  }

  const keyring = await loadKeyring(args.env.KEYRING_JSON);
  const rawAddr = await decryptPii(
    keyring,
    order.shippingAddressEnc,
    `order:${order.id}:shipping_address`
  );
  const addr = CheckoutShippingAddressViewSchema.parse(JSON.parse(rawAddr));
  const pin = await findServiceablePincode(args.db, addr.pincode);
  if (!pin || pin.isServiceable !== 1) {
    throw new AppError(
      422,
      "UNPROCESSABLE_ENTITY",
      "Destination pincode is not serviceable"
    );
  }

  const hasHallmark = await orderHasHallmarkedPiece(args.db, order.id);
  const tier = selectCarrierTierForPin({
    pin,
    cartValueMinor: order.grandTotalPaise,
    containsHallmarkedPiece: hasHallmark
  });
  if (!tier) {
    throw new AppError(
      422,
      "UNPROCESSABLE_ENTITY",
      "No insured courier tier supports this destination pincode"
    );
  }

  const shipmentId = `ship_${crypto.randomUUID()}`;
  await args.env.DB_CORE.prepare(
    `INSERT INTO shipments (
      id, order_id, carrier_tier, awb_number, insured_value_paise,
      tamper_seal_serial, weighed_package_grams, packing_media_r2_key,
      stealth_label_verified, otp_delivery_required, status,
      manifested_at_ms, delivered_at_ms, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, NULL, ?, NULL, NULL, NULL, 0, 1, 'PENDING_PACKING', NULL, NULL, ?, ?)`
  )
    .bind(shipmentId, order.id, tier, order.grandTotalPaise, nowMs, nowMs)
    .run();

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "SHIPMENT_CREATED",
    entityType: "shipments",
    entityId: shipmentId,
    after: { orderId: order.id, carrierTier: tier, insuredValuePaise: order.grandTotalPaise },
    requestId: args.requestId,
    nowMs
  });

  const row = await findShipmentById(args.db, shipmentId);
  if (!row) {
    throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
  }
  return { shipment: mapShipmentDto(row), created: true };
}

export async function recordDispatchProof(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly staff: AuthenticatedStaffContext;
  readonly shipmentId: string;
  readonly input: RecordDispatchProofRequest;
  readonly requestId: string;
  readonly nowMs?: number;
}): Promise<ShipmentDto> {
  const nowMs = args.nowMs ?? Date.now();
  const shipment = await findShipmentById(args.db, args.shipmentId);
  if (!shipment) {
    throw new AppError(404, "NOT_FOUND", "Shipment not found");
  }
  if (
    shipment.status !== "PENDING_PACKING" &&
    shipment.status !== "READY_FOR_MANIFEST"
  ) {
    throw new AppError(
      409,
      "CONFLICT",
      "Dispatch proof can only be edited before AWB manifest"
    );
  }

  const r2Obj = await args.env.MEDIA_BUCKET.head(args.input.packingMediaR2Key);
  if (!r2Obj) {
    throw new AppError(
      422,
      "DISPATCH_PROOF_REQUIRED",
      "Uploaded packing media key was not found in R2 MEDIA_BUCKET"
    );
  }

  await args.env.DB_CORE.batch([
    args.env.DB_CORE.prepare(
      `UPDATE shipments
       SET tamper_seal_serial = ?, weighed_package_grams = ?,
           packing_media_r2_key = ?, status = 'READY_FOR_MANIFEST', updated_at_ms = ?
       WHERE id = ? AND status IN ('PENDING_PACKING', 'READY_FOR_MANIFEST')`
    ).bind(
      args.input.tamperSealSerial,
      args.input.weighedPackageGrams,
      args.input.packingMediaR2Key,
      nowMs,
      shipment.id
    ),
    args.env.DB_CORE.prepare(
      "UPDATE orders SET fulfillment_status = 'PACKED', updated_at_ms = ? WHERE id = ? AND fulfillment_status = 'CONFIRMED'"
    ).bind(nowMs, shipment.orderId)
  ]);

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "SHIPMENT_DISPATCH_PROOF_RECORDED",
    entityType: "shipments",
    entityId: shipment.id,
    after: args.input,
    requestId: args.requestId,
    nowMs
  });

  const updated = await findShipmentById(args.db, shipment.id);
  if (!updated) {
    throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
  }
  return mapShipmentDto(updated);
}

/**
 * Anti-Pilferage Dispatch Lock (`GATE-11`):
 * Blocks AWB manifest (`422 DISPATCH_PROOF_REQUIRED`) unless `tamperSealSerial`,
 * `weighedPackageGrams`, and verified R2 `packingMediaR2Key` exist, verifies stealth AWB label,
 * and sends WhatsApp/SMS tamper-seal warning to customer.
 */
export async function manifestShipment(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly staff: AuthenticatedStaffContext;
  readonly shipmentId: string;
  readonly input: ManifestShipmentRequest;
  readonly requestId: string;
  readonly execCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly nowMs?: number;
}): Promise<ShipmentDto> {
  const nowMs = args.nowMs ?? Date.now();
  const shipment = await findShipmentById(args.db, args.shipmentId);
  if (!shipment) {
    throw new AppError(404, "NOT_FOUND", "Shipment not found");
  }
  if (
    shipment.status !== "PENDING_PACKING" &&
    shipment.status !== "READY_FOR_MANIFEST"
  ) {
    throw new AppError(409, "CONFLICT", "Shipment is already manifested");
  }

  const seal =
    args.input.tamperSealSerial?.trim() || shipment.tamperSealSerial || null;
  const grams =
    args.input.weighedPackageGrams ?? shipment.weighedPackageGrams ?? null;
  const r2Key =
    args.input.packingMediaR2Key?.trim() || shipment.packingMediaR2Key || null;

  if (!seal || !grams || grams <= 0 || !r2Key) {
    throw new AppError(
      422,
      "DISPATCH_PROOF_REQUIRED",
      "tamperSealSerial, weighedPackageGrams, and packingMediaR2Key are mandatory before manifest"
    );
  }

  const r2Head = await args.env.MEDIA_BUCKET.head(r2Key);
  if (!r2Head) {
    throw new AppError(
      422,
      "DISPATCH_PROOF_REQUIRED",
      "Verified packing photo/video object is missing from R2 MEDIA_BUCKET"
    );
  }

  const order = await findOrderForShipmentCreation(args.db, shipment.orderId);
  if (!order || !order.shippingAddressEnc) {
    throw new AppError(404, "NOT_FOUND", "Order shipping details not found");
  }

  const keyring = await loadKeyring(args.env.KEYRING_JSON);
  const rawAddr = await decryptPii(
    keyring,
    order.shippingAddressEnc,
    `order:${order.id}:shipping_address`
  );
  const addr = CheckoutShippingAddressViewSchema.parse(JSON.parse(rawAddr));

  const adapter = createCarrierAdapter(shipment.carrierTier, args.env);
  const manifest = await adapter.createManifest({
    shipmentId: shipment.id,
    orderId: order.id,
    orderNumber: order.orderNumber,
    insuredValuePaise: shipment.insuredValuePaise,
    tamperSealSerial: seal,
    weighedPackageGrams: grams,
    recipientName: addr.recipientName,
    destinationCity: addr.city,
    destinationPincode: addr.pincode,
    nowMs
  });

  await args.env.DB_CORE.batch([
    args.env.DB_CORE.prepare(
      `UPDATE shipments
       SET awb_number = ?, tamper_seal_serial = ?, weighed_package_grams = ?,
           packing_media_r2_key = ?, stealth_label_verified = 1,
           status = 'MANIFESTED', manifested_at_ms = ?, updated_at_ms = ?
       WHERE id = ? AND status IN ('PENDING_PACKING', 'READY_FOR_MANIFEST')`
    ).bind(
      manifest.awbNumber,
      seal,
      grams,
      r2Key,
      nowMs,
      nowMs,
      shipment.id
    ),
    args.env.DB_CORE.prepare(
      "UPDATE orders SET fulfillment_status = 'SHIPPED', updated_at_ms = ? WHERE id = ?"
    ).bind(nowMs, order.id)
  ]);

  await appendAuditLog(args.env.DB_OPS_AUDIT, {
    actorType: "STAFF",
    actorId: args.staff.staffId,
    action: "SHIPMENT_MANIFESTED",
    entityType: "shipments",
    entityId: shipment.id,
    after: {
      awbNumber: manifest.awbNumber,
      carrierTier: shipment.carrierTier,
      tamperSealSerial: seal,
      weighedPackageGrams: grams,
      packingMediaR2Key: r2Key
    },
    requestId: args.requestId,
    nowMs
  });

  if (order.customerId) {
    const cust = await findCustomerById(args.db, order.customerId);
    if (cust) {
      const { profile } = await decryptCustomerProfile(keyring, cust);
      const outboxPayload = {
        orderId: order.id,
        orderNumber: order.orderNumber,
        shipmentId: shipment.id,
        carrierTier: shipment.carrierTier,
        awbNumber: manifest.awbNumber,
        tamperSealSerial: seal,
        weighedPackageGrams: grams,
        warning: `Verify unbroken Tamper Seal ${seal} before sharing OTP with courier.`
      };
      const outboxIds = await enqueueNotifications(
        args.env,
        [
          {
            channel: "WHATSAPP",
            templateCode: "SHIPMENT_DISPATCHED_TAMPER_SEAL",
            recipient: profile.phone,
            payload: outboxPayload,
            dedupeKey: `ship_tamper_wa:${shipment.id}`
          },
          {
            channel: "SMS_DLT",
            templateCode: "SHIPMENT_DISPATCHED_TAMPER_SEAL",
            recipient: profile.phone,
            payload: outboxPayload,
            dedupeKey: `ship_tamper_sms:${shipment.id}`
          }
        ],
        nowMs
      );
      if (args.execCtx) {
        args.execCtx.waitUntil(
          dispatchOutboxIdsBestEffort(args.env, outboxIds, nowMs)
        );
      }
    }
  }

  const updated = await findShipmentById(args.db, shipment.id);
  if (!updated) {
    throw new AppError(500, "INTERNAL_ERROR", "Unexpected error");
  }
  return mapShipmentDto(updated, manifest.stealthLabel);
}

const TrackingPayloadSchema = z.strictObject({
  awbNumber: z.string().min(3).max(64),
  status: ShipmentStatusSchema,
  eventTimeMs: z.number().int().positive().optional()
});

const ALLOWED_TRACKING_TRANSITIONS: Readonly<
  Record<ShipmentStatusDto, readonly ShipmentStatusDto[]>
> = {
  PENDING_PACKING: [],
  READY_FOR_MANIFEST: [],
  MANIFESTED: ["IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED", "RTO_IN_TRANSIT"],
  IN_TRANSIT: ["OUT_FOR_DELIVERY", "DELIVERED", "RTO_IN_TRANSIT"],
  OUT_FOR_DELIVERY: ["DELIVERED", "RTO_IN_TRANSIT"],
  DELIVERED: ["DELIVERED"],
  RTO_IN_TRANSIT: ["RTO_DELIVERED"],
  RTO_DELIVERED: ["RTO_DELIVERED"]
};

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64.trim());
  const buf = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function handleTrackingWebhook(args: {
  readonly env: WorkerBindings;
  readonly db: CoreDb;
  readonly rawBody: string;
  readonly timestampHeader: string | undefined;
  readonly signatureHeader: string | undefined;
  readonly requestId: string;
  readonly rawIp: string | null;
  readonly execCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly nowMs?: number;
}): Promise<TrackingWebhookAck> {
  const nowMs = args.nowMs ?? Date.now();
  const secret = args.env.SHIPPING_WEBHOOK_SECRET;
  if (!secret) {
    throw new AppError(503, "SERVICE_UNAVAILABLE", "Shipping webhook secret missing");
  }

  const tsNum =
    args.timestampHeader && /^\d+$/.test(args.timestampHeader.trim())
      ? Number(args.timestampHeader.trim())
      : NaN;
  const tsMs =
    Number.isSafeInteger(tsNum) && tsNum > 0
      ? tsNum < 10_000_000_000
        ? tsNum * 1000
        : tsNum
      : null;

  if (tsMs === null || Math.abs(nowMs - tsMs) > MAX_TRACKING_WEBHOOK_AGE_MS) {
    await writeSecurityEvent(args.env.DB_OPS_AUDIT, {
      eventKind: "WEBHOOK_REPLAY_REJECTED",
      severity: "HIGH",
      rawIp: args.rawIp,
      route: "/v1/shipping/webhooks/tracking",
      requestId: args.requestId,
      nowMs,
      details: { reason: "SHIPPING_REPLAY_REJECTED" }
    });
    throw new AppError(400, "VALIDATION_ERROR", "Tracking webhook timestamp expired");
  }

  let validSig = false;
  if (args.signatureHeader) {
    try {
      const rawBytes = encoder.encode(`${args.timestampHeader!.trim()}${args.rawBody}`);
      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"]
      );
      validSig = await crypto.subtle.verify(
        "HMAC",
        key,
        base64ToBytes(args.signatureHeader),
        rawBytes
      );
    } catch {
      validSig = false;
    }
  }

  if (!validSig) {
    await writeSecurityEvent(args.env.DB_OPS_AUDIT, {
      eventKind: "WEBHOOK_HMAC_INVALID",
      severity: "HIGH",
      rawIp: args.rawIp,
      route: "/v1/shipping/webhooks/tracking",
      requestId: args.requestId,
      nowMs,
      details: { reason: "SHIPPING_HMAC_INVALID" }
    });
    throw new AppError(401, "UNAUTHORIZED", "Invalid tracking webhook signature");
  }

  const payload = TrackingPayloadSchema.parse(JSON.parse(args.rawBody));
  const shipment = await findShipmentByAwb(args.db, payload.awbNumber);
  if (!shipment) {
    throw new AppError(404, "NOT_FOUND", "Shipment AWB not found");
  }

  const allowed = ALLOWED_TRACKING_TRANSITIONS[shipment.status];
  if (!allowed.includes(payload.status)) {
    throw new AppError(
      409,
      "CONFLICT",
      `Illegal shipment transition from ${shipment.status} to ${payload.status}`
    );
  }

  const eventTimeMs = payload.eventTimeMs ?? nowMs;
  const statements: D1PreparedStatement[] = [
    args.env.DB_CORE.prepare(
      `UPDATE shipments
       SET status = ?, delivered_at_ms = CASE WHEN ? = 'DELIVERED' THEN ? ELSE delivered_at_ms END,
           updated_at_ms = ?
       WHERE id = ?`
    ).bind(payload.status, payload.status, eventTimeMs, nowMs, shipment.id)
  ];
  if (payload.status === "DELIVERED") {
    statements.push(
      args.env.DB_CORE.prepare(
        "UPDATE orders SET fulfillment_status = 'DELIVERED', updated_at_ms = ? WHERE id = ?"
      ).bind(nowMs, shipment.orderId)
    );
  }
  await args.env.DB_CORE.batch(statements);

  if (payload.status === "OUT_FOR_DELIVERY" && shipment.tamperSealSerial) {
    const order = await findOrderForShipmentCreation(args.db, shipment.orderId);
    if (order?.customerId) {
      const cust = await findCustomerById(args.db, order.customerId);
      if (cust) {
        const keyring = await loadKeyring(args.env.KEYRING_JSON);
        const { profile } = await decryptCustomerProfile(keyring, cust);
        const outboxIds = await enqueueNotifications(
          args.env,
          [
            {
              channel: "SMS_DLT",
              templateCode: "SHIPMENT_OFD_TAMPER_CHECK",
              recipient: profile.phone,
              payload: {
                orderNumber: order.orderNumber,
                awbNumber: payload.awbNumber,
                tamperSealSerial: shipment.tamperSealSerial
              },
              dedupeKey: `ship_ofd_sms:${shipment.id}`
            }
          ],
          nowMs
        );
        if (args.execCtx) {
          args.execCtx.waitUntil(
            dispatchOutboxIdsBestEffort(args.env, outboxIds, nowMs)
          );
        }
      }
    }
  }

  return { received: true, shipmentId: shipment.id, status: payload.status };
}

export async function getCustomerOrderShipment(args: {
  readonly db: CoreDb;
  readonly customerId: string;
  readonly orderId: string;
}): Promise<ShipmentDto> {
  const row = await findShipmentForCustomerOrder(
    args.db,
    args.orderId,
    args.customerId
  );
  if (!row) {
    throw new AppError(404, "NOT_FOUND", "Shipment not found");
  }
  return mapShipmentDto(row);
}
