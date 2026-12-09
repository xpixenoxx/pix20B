import { z } from "zod";
import {
  base64UrlDecode,
  base64UrlEncode,
  signHmac,
  verifyHmac,
  type ParsedKeyring
} from "./crypto-keyring";
import { AppError } from "./errors";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SortKeyCursorEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  scope: z.string().min(1),
  sortMs: z.number().int().safe(),
  id: z.string().min(1)
});

export interface KeysetSortTuple {
  readonly sortMs: number;
  readonly id: string;
}

/**
 * Encodes a `(sortMs, id)` keyset cursor bound to a query `scope` (including active filter parameters)
 * and signs it with the active `kid` HMAC key so clients cannot tamper with or cross-replay cursors.
 */
export async function encodeKeysetCursor(
  keyring: ParsedKeyring,
  scope: string,
  tuple: KeysetSortTuple
): Promise<string> {
  const payloadJson = JSON.stringify({
    v: 1,
    scope,
    sortMs: tuple.sortMs,
    id: tuple.id
  });
  const payloadB64 = base64UrlEncode(encoder.encode(payloadJson));
  const taggedSig = await signHmac(keyring, payloadB64);
  return `${payloadB64}~${taggedSig}`;
}

export async function decodeKeysetCursor(
  keyring: ParsedKeyring,
  expectedScope: string,
  cursor: string
): Promise<KeysetSortTuple> {
  const tildeIdx = cursor.indexOf("~");
  if (tildeIdx <= 0) {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      "Invalid pagination cursor format",
      [{ path: "cursor", message: "Cursor is malformed" }]
    );
  }
  const payloadB64 = cursor.slice(0, tildeIdx);
  const taggedSig = cursor.slice(tildeIdx + 1);

  const isValidSig = await verifyHmac(keyring, payloadB64, taggedSig);
  if (!isValidSig) {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      "Invalid or expired pagination cursor signature",
      [{ path: "cursor", message: "Cursor signature verification failed" }]
    );
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(decoder.decode(base64UrlDecode(payloadB64)));
  } catch {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      "Malformed pagination cursor payload",
      [{ path: "cursor", message: "Cursor payload could not be decoded" }]
    );
  }

  const validated = SortKeyCursorEnvelopeSchema.safeParse(parsedUnknown);
  if (!validated.success || validated.data.scope !== expectedScope) {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      "Pagination cursor does not match current filter parameters",
      [{ path: "cursor", message: "Cursor scope mismatch" }]
    );
  }

  return {
    sortMs: validated.data.sortMs,
    id: validated.data.id
  };
}
