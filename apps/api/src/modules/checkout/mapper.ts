import {
  CheckoutShippingAddressViewSchema,
  PricingQuoteResponseSchema,
  type CheckoutReadinessDto,
  type CheckoutSessionResponse,
  type CheckoutShippingAddressView,
  type PricingQuoteResponse
} from "@silver/api-contracts";
import type { SilverPurity } from "@silver/domain";
import { z } from "zod";
import type { MakingChargeMode } from "../../db/schema-core";
import { decryptPii, maskPan, type ParsedKeyring } from "../../lib/crypto-keyring";
import type { CheckoutSessionRow } from "./repository";

export const FrozenCheckoutLineSchema = z.strictObject({
  productId: z.string(),
  variantId: z.string(),
  pieceId: z.string().nullable(),
  barcodeTag: z.string().nullable(),
  huidCode: z.string().nullable(),
  title: z.string(),
  hsnCode: z.string(),
  purity: z.enum(["925", "990", "999"]),
  inventoryMode: z.enum(["TAGGED_PIECE", "SKU_QUANTITY"]),
  storeId: z.string(),
  quantity: z.number().int().min(1),
  grossWeightMg: z.number().int().positive(),
  lessWeightMg: z.number().int().nonnegative(),
  netWeightMg: z.number().int().positive(),
  makingChargeMode: z.enum(["PER_GRAM_PAISE", "FLAT_PAISE", "PERCENT_BPS"]),
  makingChargeValue: z.number().int().nonnegative(),
  makingChargeOverridePaise: z.number().int().nonnegative().nullable(),
  stoneChargePaise: z.number().int().nonnegative()
});

export type FrozenCheckoutLine = {
  readonly productId: string;
  readonly variantId: string;
  readonly pieceId: string | null;
  readonly barcodeTag: string | null;
  readonly huidCode: string | null;
  readonly title: string;
  readonly hsnCode: string;
  readonly purity: SilverPurity;
  readonly inventoryMode: "TAGGED_PIECE" | "SKU_QUANTITY";
  readonly storeId: string;
  readonly quantity: number;
  readonly grossWeightMg: number;
  readonly lessWeightMg: number;
  readonly netWeightMg: number;
  readonly makingChargeMode: MakingChargeMode;
  readonly makingChargeValue: number;
  readonly makingChargeOverridePaise: number | null;
  readonly stoneChargePaise: number;
};

export const CheckoutBreakdownEnvelopeSchema = z.strictObject({
  quote: PricingQuoteResponseSchema,
  frozenLines: z.array(FrozenCheckoutLineSchema).min(1)
});

export type CheckoutBreakdownEnvelope = {
  readonly quote: PricingQuoteResponse;
  readonly frozenLines: readonly FrozenCheckoutLine[];
};

export function parseCheckoutBreakdown(
  rawJson: string
): CheckoutBreakdownEnvelope {
  return CheckoutBreakdownEnvelopeSchema.parse(JSON.parse(rawJson));
}

export async function decryptCheckoutShippingAddress(
  keyring: ParsedKeyring,
  session: CheckoutSessionRow
): Promise<CheckoutShippingAddressView | null> {
  if (!session.shippingAddressJsonEnc) {
    return null;
  }
  const plain = await decryptPii(
    keyring,
    session.shippingAddressJsonEnc,
    `checkout:${session.id}:shipping_address`
  );
  return CheckoutShippingAddressViewSchema.parse(JSON.parse(plain));
}

export async function resolveCheckoutPanInfo(args: {
  readonly keyring: ParsedKeyring;
  readonly session: CheckoutSessionRow;
  readonly customerPanEnc: string | null;
  readonly customerId: string;
}): Promise<{
  plainPan: string | null;
  maskedPan: string | null;
}> {
  if (args.session.kycPanEnc) {
    const plainPan = await decryptPii(
      args.keyring,
      args.session.kycPanEnc,
      `checkout:${args.session.id}:pan`
    );
    return { plainPan, maskedPan: maskPan(plainPan) };
  }
  if (args.customerPanEnc) {
    const plainPan = await decryptPii(
      args.keyring,
      args.customerPanEnc,
      `customer:${args.customerId}:pan`
    );
    return { plainPan, maskedPan: maskPan(plainPan) };
  }
  return { plainPan: null, maskedPan: null };
}

export function mapCheckoutSessionResponse(args: {
  readonly session: CheckoutSessionRow;
  readonly shippingAddress: CheckoutShippingAddressView | null;
  readonly readiness: CheckoutReadinessDto;
  readonly breakdown: PricingQuoteResponse;
}): CheckoutSessionResponse {
  return {
    id: args.session.id,
    cartId: args.session.cartId,
    status: args.session.status,
    rateSnapshotId: args.session.rateSnapshotId,
    shippingAddress: args.shippingAddress,
    deliveryOption: args.session.deliveryOption,
    couponCode: args.session.couponCode,
    giftNote: args.session.giftNote,
    billingGstin: args.session.billingGstin,
    reservationExpiresAt:
      args.session.reservationExpiresAtMs !== null
        ? new Date(args.session.reservationExpiresAtMs).toISOString()
        : null,
    paymentExpiresAt:
      args.session.paymentExpiresAtMs !== null
        ? new Date(args.session.paymentExpiresAtMs).toISOString()
        : null,
    cfOrderId: args.session.cfOrderId,
    confirmedOrderId: args.session.confirmedOrderId,
    readiness: args.readiness,
    breakdown: args.breakdown,
    updatedAt: new Date(args.session.updatedAtMs).toISOString()
  };
}
