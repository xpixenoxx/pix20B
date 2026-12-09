import type {
  CarrierTierDto,
  CodBlockedReason,
  ShipmentDto,
  ShippingServiceabilityResponse,
  StealthAwbLabel
} from "@silver/api-contracts";
import type { ServiceablePincodeRow, ShipmentRow } from "./repository";

export function mapUnserviceablePincode(
  pincode: string,
  maxCodOrderPaise: number,
  pin?: ServiceablePincodeRow
): ShippingServiceabilityResponse {
  return {
    pincode,
    serviceable: false,
    city: pin?.city ?? null,
    district: pin?.district ?? null,
    stateCode: pin?.stateCode ?? null,
    stateName: pin?.stateName ?? null,
    etaMinDays: null,
    etaMaxDays: null,
    recommendedCarrierTier: null,
    codAvailable: false,
    codBlockedReason: "NOT_SERVICEABLE",
    maxCodOrder: { amountMinor: maxCodOrderPaise, currency: "INR" },
    insuredTransit: false,
    otpDeliveryRequired: false,
    tamperEvidentBagRequired: false
  };
}

export function mapServiceablePincode(args: {
  readonly pin: ServiceablePincodeRow;
  readonly carrierTier: CarrierTierDto;
  readonly codAvailable: boolean;
  readonly codBlockedReason: CodBlockedReason | null;
  readonly maxCodOrderPaise: number;
}): ShippingServiceabilityResponse {
  return {
    pincode: args.pin.pincode,
    serviceable: true,
    city: args.pin.city,
    district: args.pin.district,
    stateCode: args.pin.stateCode,
    stateName: args.pin.stateName,
    etaMinDays: args.pin.etaMinDays,
    etaMaxDays: args.pin.etaMaxDays,
    recommendedCarrierTier: args.carrierTier,
    codAvailable: args.codAvailable,
    codBlockedReason: args.codBlockedReason,
    maxCodOrder: { amountMinor: args.maxCodOrderPaise, currency: "INR" },
    insuredTransit: true,
    otpDeliveryRequired: true,
    tamperEvidentBagRequired: true
  };
}

export function mapShipmentDto(
  row: ShipmentRow,
  stealthLabel: StealthAwbLabel | null = null
): ShipmentDto {
  return {
    id: row.id,
    orderId: row.orderId,
    carrierTier: row.carrierTier,
    awbNumber: row.awbNumber,
    insuredValue: { amountMinor: row.insuredValuePaise, currency: "INR" },
    tamperSealSerial: row.tamperSealSerial,
    weighedPackageGrams: row.weighedPackageGrams,
    packingMediaR2Key: row.packingMediaR2Key,
    stealthLabelVerified: row.stealthLabelVerified === 1,
    otpDeliveryRequired: row.otpDeliveryRequired === 1,
    status: row.status,
    manifestedAt:
      row.manifestedAtMs !== null
        ? new Date(row.manifestedAtMs).toISOString()
        : null,
    deliveredAt:
      row.deliveredAtMs !== null
        ? new Date(row.deliveredAtMs).toISOString()
        : null,
    stealthLabel,
    createdAt: new Date(row.createdAtMs).toISOString(),
    updatedAt: new Date(row.updatedAtMs).toISOString()
  };
}
