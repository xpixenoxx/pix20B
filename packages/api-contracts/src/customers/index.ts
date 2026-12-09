import { z } from "zod";
import { ProductCardSchema } from "../catalogue/public";
import { createCursorPageResponseSchema } from "../common/pagination";

/**
 * Accepts Indian mobile numbers as `9876543210` or `+919876543210`.
 */
export const IndianMobilePhoneSchema = z
  .string()
  .trim()
  .regex(/^(?:\+91)?[6-9][0-9]{9}$/, "Invalid Indian 10-digit mobile number");

export function normalizeIndianPhone(raw: string): string {
  const digits = raw.trim().replace(/^\+91/, "");
  return `+91${digits}`;
}

export const CustomerOtpSendRequestSchema = z.strictObject({
  phone: IndianMobilePhoneSchema
});

export type CustomerOtpSendRequest = z.infer<
  typeof CustomerOtpSendRequestSchema
>;

export const CustomerOtpSendResponseSchema = z.strictObject({
  challengeId: z.string().min(1),
  expiresInSeconds: z.number().int().positive(),
  devOtpCode: z.string().regex(/^\d{6}$/).optional()
});

export type CustomerOtpSendResponse = z.infer<
  typeof CustomerOtpSendResponseSchema
>;

export const CustomerOtpVerifyRequestSchema = z.strictObject({
  phone: IndianMobilePhoneSchema,
  challengeId: z.string().min(1).max(128),
  otpCode: z.string().regex(/^\d{6}$/, "OTP must be 6 digits"),
  fullName: z.string().trim().min(2).max(120).optional(),
  email: z.string().trim().email().max(160).optional(),
  password: z.string().min(8).max(128).optional(),
  guestCartToken: z.string().min(10).max(256).optional()
});

export type CustomerOtpVerifyRequest = z.infer<
  typeof CustomerOtpVerifyRequestSchema
>;

export const CustomerPasswordLoginRequestSchema = z.strictObject({
  identifier: z.string().trim().min(3).max(160),
  password: z.string().min(8).max(128),
  guestCartToken: z.string().min(10).max(256).optional()
});

export type CustomerPasswordLoginRequest = z.infer<
  typeof CustomerPasswordLoginRequestSchema
>;

export const CustomerRefreshRequestSchema = z.strictObject({
  refreshToken: z.string().min(10).max(512).optional()
});

export type CustomerRefreshRequest = z.infer<
  typeof CustomerRefreshRequestSchema
>;

export const CustomerProfileSchema = z.strictObject({
  id: z.string(),
  phone: z.string(),
  email: z.string().nullable(),
  fullName: z.string(),
  hasPan: z.boolean(),
  maskedPan: z.string().nullable(),
  hasPassword: z.boolean(),
  createdAt: z.string().datetime()
});

export type CustomerProfile = z.infer<typeof CustomerProfileSchema>;

export const CustomerUpdateProfileRequestSchema = z.strictObject({
  fullName: z.string().trim().min(2).max(120).optional(),
  email: z.string().trim().email().max(160).nullable().optional(),
  pan: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, "Invalid Indian PAN format")
    .nullable()
    .optional(),
  password: z.string().min(8).max(128).optional()
});

export type CustomerUpdateProfileRequest = z.infer<
  typeof CustomerUpdateProfileRequestSchema
>;

export const CustomerCartMergeSummarySchema = z.strictObject({
  merged: z.boolean(),
  mergedItemCount: z.number().int().nonnegative(),
  cartId: z.string().nullable()
});

export type CustomerCartMergeSummary = z.infer<
  typeof CustomerCartMergeSummarySchema
>;

export const CustomerAuthSessionResponseSchema = z.strictObject({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresInSeconds: z.number().int().positive(),
  isNewCustomer: z.boolean(),
  customer: CustomerProfileSchema,
  cartMerge: CustomerCartMergeSummarySchema
});

export type CustomerAuthSessionResponse = z.infer<
  typeof CustomerAuthSessionResponseSchema
>;

export const CustomerAddressCreateRequestSchema = z.strictObject({
  label: z.string().trim().min(1).max(40),
  recipientName: z.string().trim().min(2).max(120),
  recipientPhone: IndianMobilePhoneSchema,
  line1: z.string().trim().min(3).max(200),
  line2: z.string().trim().max(200).optional(),
  landmark: z.string().trim().max(120).optional(),
  pincode: z.string().regex(/^[1-9][0-9]{5}$/, "Invalid 6-digit Indian PIN code"),
  city: z.string().trim().min(1).max(80).optional(),
  stateCode: z.string().regex(/^[0-9]{2}$/).optional(),
  isDefault: z.boolean().optional()
});

export type CustomerAddressCreateRequest = z.infer<
  typeof CustomerAddressCreateRequestSchema
>;

export const CustomerAddressUpdateRequestSchema = z.strictObject({
  label: z.string().trim().min(1).max(40).optional(),
  recipientName: z.string().trim().min(2).max(120).optional(),
  recipientPhone: IndianMobilePhoneSchema.optional(),
  line1: z.string().trim().min(3).max(200).optional(),
  line2: z.string().trim().max(200).nullable().optional(),
  landmark: z.string().trim().max(120).nullable().optional(),
  pincode: z.string().regex(/^[1-9][0-9]{5}$/).optional(),
  city: z.string().trim().min(1).max(80).optional(),
  stateCode: z.string().regex(/^[0-9]{2}$/).optional(),
  isDefault: z.boolean().optional()
});

export type CustomerAddressUpdateRequest = z.infer<
  typeof CustomerAddressUpdateRequestSchema
>;

export const CustomerAddressSchema = z.strictObject({
  id: z.string(),
  label: z.string(),
  recipientName: z.string(),
  recipientPhone: z.string(),
  line1: z.string(),
  line2: z.string().nullable(),
  landmark: z.string().nullable(),
  pincode: z.string(),
  city: z.string(),
  stateCode: z.string(),
  isDefault: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});

export type CustomerAddressDto = z.infer<typeof CustomerAddressSchema>;

export const CustomerAddressListResponseSchema = z.strictObject({
  items: z.array(CustomerAddressSchema)
});

export type CustomerAddressListResponse = z.infer<
  typeof CustomerAddressListResponseSchema
>;

export const WishlistAddRequestSchema = z.strictObject({
  productId: z.string().min(1).max(96)
});

export type WishlistAddRequest = z.infer<typeof WishlistAddRequestSchema>;

export const WishlistListQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(24),
  cursor: z.string().min(1).max(512).optional()
});

export type WishlistListQuery = z.infer<typeof WishlistListQuerySchema>;

export const WishlistItemSchema = z.strictObject({
  id: z.string(),
  productId: z.string(),
  product: ProductCardSchema,
  addedAt: z.string().datetime()
});

export type WishlistItemDto = z.infer<typeof WishlistItemSchema>;

export const WishlistPageResponseSchema =
  createCursorPageResponseSchema(WishlistItemSchema);

export type WishlistPageResponse = z.infer<typeof WishlistPageResponseSchema>;
