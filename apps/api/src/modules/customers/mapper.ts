import { z } from "zod";
import type {
  CustomerAddressDto,
  CustomerProfile,
  ProductCard,
  WishlistItemDto
} from "@silver/api-contracts";
import {
  decryptPii,
  maskPan,
  type ParsedKeyring
} from "../../lib/crypto-keyring";
import type { CustomerAddressRow, CustomerRow } from "./repository";

const EncryptedAddressPayloadSchema = z.strictObject({
  recipientName: z.string(),
  recipientPhone: z.string(),
  line1: z.string(),
  line2: z.string().nullable(),
  landmark: z.string().nullable()
});

export type EncryptedAddressPayload = z.infer<
  typeof EncryptedAddressPayloadSchema
>;

export function customerFieldAad(
  customerId: string,
  field: "phone" | "email" | "full_name" | "pan"
): string {
  return `customer:${customerId}:${field}`;
}

export function customerAddressAad(
  customerId: string,
  addressId: string
): string {
  return `customer_address:${customerId}:${addressId}`;
}

export async function decryptCustomerProfile(
  keyring: ParsedKeyring,
  row: CustomerRow
): Promise<{
  profile: CustomerProfile;
  plainPan: string | null;
}> {
  const [phone, fullName, email, plainPan] = await Promise.all([
    decryptPii(keyring, row.phoneEnc, customerFieldAad(row.id, "phone")),
    decryptPii(keyring, row.fullNameEnc, customerFieldAad(row.id, "full_name")),
    row.emailEnc
      ? decryptPii(keyring, row.emailEnc, customerFieldAad(row.id, "email"))
      : Promise.resolve(null),
    row.panEnc
      ? decryptPii(keyring, row.panEnc, customerFieldAad(row.id, "pan"))
      : Promise.resolve(null)
  ]);

  return {
    profile: {
      id: row.id,
      phone,
      email,
      fullName,
      hasPan: plainPan !== null,
      maskedPan: plainPan ? maskPan(plainPan) : null,
      hasPassword: row.passwordHash !== null,
      createdAt: new Date(row.createdAtMs).toISOString()
    },
    plainPan
  };
}

export async function decryptCustomerAddress(
  keyring: ParsedKeyring,
  row: CustomerAddressRow
): Promise<{
  dto: CustomerAddressDto;
  payload: EncryptedAddressPayload;
}> {
  const rawJson = await decryptPii(
    keyring,
    row.addressPayloadEnc,
    customerAddressAad(row.customerId, row.id)
  );
  const payload = EncryptedAddressPayloadSchema.parse(JSON.parse(rawJson));

  return {
    dto: {
      id: row.id,
      label: row.label,
      recipientName: payload.recipientName,
      recipientPhone: payload.recipientPhone,
      line1: payload.line1,
      line2: payload.line2,
      landmark: payload.landmark,
      pincode: row.pincode,
      city: row.city,
      stateCode: row.stateCode,
      isDefault: row.isDefault === 1,
      createdAt: new Date(row.createdAtMs).toISOString(),
      updatedAt: new Date(row.updatedAtMs).toISOString()
    },
    payload
  };
}

export function mapWishlistItem(args: {
  readonly wishlistId: string;
  readonly productId: string;
  readonly productCard: ProductCard;
  readonly createdAtMs: number;
}): WishlistItemDto {
  return {
    id: args.wishlistId,
    productId: args.productId,
    product: args.productCard,
    addedAt: new Date(args.createdAtMs).toISOString()
  };
}
