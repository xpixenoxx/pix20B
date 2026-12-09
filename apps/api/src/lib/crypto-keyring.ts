import { z } from "zod";
import { AppError } from "./errors";

export type ActorAudience =
  | "silver:customer"
  | "silver:staff"
  | "silver:terminal";

const ALL_AUDIENCES: ReadonlySet<string> = new Set<ActorAudience>([
  "silver:customer",
  "silver:staff",
  "silver:terminal"
]);

const JWT_ISSUER = "silver-jewellery-api";
const DEFAULT_PBKDF2_ITERATIONS = 1_000;
const MIN_PBKDF2_ITERATIONS = 1_000;
const MAX_PBKDF2_ITERATIONS = 100_000;
const PBKDF2_SALT_BYTES = 16;
const PBKDF2_KEY_BITS = 256;
const AES_GCM_IV_BYTES = 12;

const KeyringSchema = z.strictObject({
  activeKid: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  keys: z.record(
    z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/),
    z.string().min(32)
  )
});

export type KeyringConfig = z.infer<typeof KeyringSchema>;

interface ImportedKidMaterial {
  readonly rawBytes: Uint8Array<ArrayBuffer>;
  readonly hmacKey: CryptoKey;
  readonly aesKey: CryptoKey;
}

export interface ParsedKeyring {
  readonly activeKid: string;
  readonly keys: ReadonlyMap<string, ImportedKidMaterial>;
}

export interface JwtClaims {
  readonly iss: string;
  readonly sub: string;
  readonly aud: ActorAudience;
  readonly iat: number;
  readonly exp: number;
  readonly jti: string;
  readonly role?: string;
  readonly storeId?: string;
  readonly fingerprintHash?: string;
}

export interface SignJwtInput {
  readonly sub: string;
  readonly aud: ActorAudience;
  readonly ttlSeconds?: number;
  readonly nowEpochSeconds?: number;
  readonly jti?: string;
  readonly role?: string;
  readonly storeId?: string;
  readonly fingerprintHash?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Immutable isolate-level cache of parsed CryptoKey material keyed by raw KEYRING_JSON string.
 * Contains zero request or user mutable state.
 */
const keyringCache = new Map<string, Promise<ParsedKeyring>>();

function toArrayBufferUint8(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(input.byteLength);
  const out = new Uint8Array(buf);
  out.set(input);
  return out;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function base64UrlDecode(b64Url: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(b64Url)) {
    throw new Error("Invalid base64url string");
  }
  const padded = b64Url
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(b64Url.length / 4) * 4, "=");
  const binary = atob(padded);
  const buf = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function decodeKeyMaterial(secret: string): Uint8Array<ArrayBuffer> {
  if (/^[0-9a-fA-F]+$/.test(secret) && secret.length >= 64 && secret.length % 2 === 0) {
    const byteLen = secret.length / 2;
    const buf = new ArrayBuffer(byteLen);
    const out = new Uint8Array(buf);
    for (let i = 0; i < byteLen; i++) {
      out[i] = Number.parseInt(secret.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  const utf8 = toArrayBufferUint8(encoder.encode(secret));
  if (utf8.byteLength < 32) {
    throw new Error("Keyring secret material must be at least 32 bytes");
  }
  return utf8;
}

async function deriveDomainSubkey(
  masterBytes: Uint8Array<ArrayBuffer>,
  domainLabel: string
): Promise<ArrayBuffer> {
  const prefix = encoder.encode(`${domainLabel}:`);
  const combined = new Uint8Array(new ArrayBuffer(prefix.byteLength + masterBytes.byteLength));
  combined.set(prefix, 0);
  combined.set(masterBytes, prefix.byteLength);
  return crypto.subtle.digest("SHA-256", combined);
}

async function buildParsedKeyring(rawJson: string): Promise<ParsedKeyring> {
  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(rawJson);
  } catch {
    throw new Error("KEYRING_JSON is not valid JSON");
  }
  const validated = KeyringSchema.parse(parsedUnknown);
  if (!(validated.activeKid in validated.keys)) {
    throw new Error(`activeKid '${validated.activeKid}' not found in KEYRING_JSON.keys`);
  }

  const map = new Map<string, ImportedKidMaterial>();
  for (const [kid, secretStr] of Object.entries(validated.keys)) {
    const rawBytes = decodeKeyMaterial(secretStr);
    const [hmacSubkey, aesSubkey] = await Promise.all([
      deriveDomainSubkey(rawBytes, `silver:hmac:v1:${kid}`),
      deriveDomainSubkey(rawBytes, `silver:aes-gcm:v1:${kid}`)
    ]);

    const [hmacKey, aesKey] = await Promise.all([
      crypto.subtle.importKey(
        "raw",
        hmacSubkey,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"]
      ),
      crypto.subtle.importKey(
        "raw",
        aesSubkey,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
      )
    ]);

    map.set(kid, { rawBytes, hmacKey, aesKey });
  }

  return {
    activeKid: validated.activeKid,
    keys: map
  };
}

export async function loadKeyring(rawKeyringJson: string | undefined): Promise<ParsedKeyring> {
  if (!rawKeyringJson || rawKeyringJson.trim().length === 0) {
    throw new Error("Missing KEYRING_JSON secret binding");
  }
  const existing = keyringCache.get(rawKeyringJson);
  if (existing) {
    return existing;
  }
  const promise = buildParsedKeyring(rawKeyringJson).catch((err: unknown) => {
    keyringCache.delete(rawKeyringJson);
    throw err;
  });
  if (keyringCache.size >= 8) {
    keyringCache.clear();
  }
  keyringCache.set(rawKeyringJson, promise);
  return promise;
}

/**
 * Constant-time byte comparison to prevent timing side-channel leaks.
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.byteLength, b.byteLength);
  let diff = a.byteLength ^ b.byteLength;
  for (let i = 0; i < maxLen; i++) {
    const byteA = i < a.byteLength ? a[i]! : 0;
    const byteB = i < b.byteLength ? b[i]! : 0;
    diff |= byteA ^ byteB;
  }
  return diff === 0;
}

/**
 * Sub-1.5ms WebCrypto PBKDF2-SHA256 password/OTP hashing for Cloudflare Workers (<10ms CPU limit).
 */
export async function hashPassword(
  plainText: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<string> {
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new RangeError("PBKDF2 iterations out of allowed bounds");
  }
  const salt = new Uint8Array(new ArrayBuffer(PBKDF2_SALT_BYTES));
  crypto.getRandomValues(salt);

  const baseKey = await crypto.subtle.importKey(
    "raw",
    toArrayBufferUint8(encoder.encode(plainText)),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations
    },
    baseKey,
    PBKDF2_KEY_BITS
  );

  return `pbkdf2_sha256$${String(iterations)}$${base64UrlEncode(salt)}$${base64UrlEncode(new Uint8Array(derivedBits))}`;
}

export async function verifyPassword(
  plainText: string,
  encodedHash: string
): Promise<boolean> {
  const parts = encodedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") {
    return false;
  }
  const iterations = Number.parseInt(parts[1]!, 10);
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    return false;
  }

  let salt: Uint8Array<ArrayBuffer>;
  let expectedBytes: Uint8Array<ArrayBuffer>;
  try {
    salt = base64UrlDecode(parts[2]!);
    expectedBytes = base64UrlDecode(parts[3]!);
  } catch {
    return false;
  }

  if (
    salt.byteLength !== PBKDF2_SALT_BYTES ||
    expectedBytes.byteLength !== PBKDF2_KEY_BITS / 8
  ) {
    return false;
  }

  const baseKey = await crypto.subtle.importKey(
    "raw",
    toArrayBufferUint8(encoder.encode(plainText)),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations
    },
    baseKey,
    PBKDF2_KEY_BITS
  );

  return constantTimeEqual(new Uint8Array(derivedBits), expectedBytes);
}

/**
 * Signs an audience-isolated JWT tagged with header.kid = keyring.activeKid.
 */
export async function signJwt(
  keyring: ParsedKeyring,
  input: SignJwtInput
): Promise<string> {
  const material = keyring.keys.get(keyring.activeKid);
  if (!material) {
    throw new Error("Active key material missing from keyring");
  }
  const nowSec = input.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = input.ttlSeconds ?? 900; // 15 minutes default

  const header = {
    alg: "HS256",
    typ: "JWT",
    kid: keyring.activeKid
  };

  const payload: JwtClaims = {
    iss: JWT_ISSUER,
    sub: input.sub,
    aud: input.aud,
    iat: nowSec,
    exp: nowSec + ttl,
    jti: input.jti ?? crypto.randomUUID(),
    ...(input.role !== undefined ? { role: input.role } : {}),
    ...(input.storeId !== undefined ? { storeId: input.storeId } : {}),
    ...(input.fingerprintHash !== undefined
      ? { fingerprintHash: input.fingerprintHash }
      : {})
  };

  const headerSegment = base64UrlEncode(encoder.encode(JSON.stringify(header)));
  const payloadSegment = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${headerSegment}.${payloadSegment}`;

  const signature = await crypto.subtle.sign(
    "HMAC",
    material.hmacKey,
    toArrayBufferUint8(encoder.encode(signingInput))
  );

  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

/**
 * Verifies a JWT using its header.kid (supporting zero-downtime rotated keys)
 * and strictly enforces audience isolation.
 */
export async function verifyJwt(
  keyring: ParsedKeyring,
  token: string,
  expectedAudience: ActorAudience,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): Promise<JwtClaims> {
  const segments = token.split(".");
  if (segments.length !== 3) {
    throw new AppError(401, "UNAUTHORIZED", "Invalid authentication token");
  }
  const [headerSeg, payloadSeg, sigSeg] = segments as [string, string, string];

  let headerJson: unknown;
  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    headerJson = JSON.parse(decoder.decode(base64UrlDecode(headerSeg)));
    sigBytes = base64UrlDecode(sigSeg);
  } catch {
    throw new AppError(401, "UNAUTHORIZED", "Malformed token header or signature");
  }

  if (
    typeof headerJson !== "object" ||
    headerJson === null ||
    !("alg" in headerJson) ||
    headerJson.alg !== "HS256" ||
    !("kid" in headerJson) ||
    typeof headerJson.kid !== "string"
  ) {
    throw new AppError(401, "UNAUTHORIZED", "Unsupported token algorithm or missing kid");
  }

  const material = keyring.keys.get(headerJson.kid);
  if (!material) {
    throw new AppError(401, "UNAUTHORIZED", "Unknown or retired signing key");
  }

  const signingInput = toArrayBufferUint8(
    encoder.encode(`${headerSeg}.${payloadSeg}`)
  );
  const validSig = await crypto.subtle.verify(
    "HMAC",
    material.hmacKey,
    sigBytes,
    signingInput
  );

  if (!validSig) {
    throw new AppError(401, "UNAUTHORIZED", "Invalid token signature");
  }

  let claimsRaw: unknown;
  try {
    claimsRaw = JSON.parse(decoder.decode(base64UrlDecode(payloadSeg)));
  } catch {
    throw new AppError(401, "UNAUTHORIZED", "Malformed token claims");
  }

  if (typeof claimsRaw !== "object" || claimsRaw === null) {
    throw new AppError(401, "UNAUTHORIZED", "Invalid token payload");
  }

  const record = claimsRaw as Record<string, unknown>;
  if (
    record["iss"] !== JWT_ISSUER ||
    typeof record["sub"] !== "string" ||
    typeof record["aud"] !== "string" ||
    typeof record["iat"] !== "number" ||
    typeof record["exp"] !== "number" ||
    typeof record["jti"] !== "string"
  ) {
    throw new AppError(401, "UNAUTHORIZED", "Incomplete token claims");
  }

  if (!ALL_AUDIENCES.has(record["aud"]) || record["aud"] !== expectedAudience) {
    throw new AppError(
      403,
      "ACTOR_MISMATCH",
      "Token audience is not permitted on this surface"
    );
  }

  if (record["exp"] <= nowEpochSeconds) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication token has expired");
  }

  return {
    iss: JWT_ISSUER,
    sub: record["sub"],
    aud: expectedAudience,
    iat: record["iat"],
    exp: record["exp"],
    jti: record["jti"],
    ...(typeof record["role"] === "string" ? { role: record["role"] } : {}),
    ...(typeof record["storeId"] === "string"
      ? { storeId: record["storeId"] }
      : {}),
    ...(typeof record["fingerprintHash"] === "string"
      ? { fingerprintHash: record["fingerprintHash"] }
      : {})
  };
}

/**
 * kid-tagged HMAC signature for opaque keyset cursors and guest cart tokens.
 */
export async function signHmac(
  keyring: ParsedKeyring,
  payload: string
): Promise<string> {
  const material = keyring.keys.get(keyring.activeKid);
  if (!material) {
    throw new Error("Active key material missing");
  }
  const sig = await crypto.subtle.sign(
    "HMAC",
    material.hmacKey,
    toArrayBufferUint8(encoder.encode(payload))
  );
  return `${keyring.activeKid}.${base64UrlEncode(new Uint8Array(sig))}`;
}

export async function verifyHmac(
  keyring: ParsedKeyring,
  payload: string,
  taggedSignature: string
): Promise<boolean> {
  const dotIdx = taggedSignature.indexOf(".");
  if (dotIdx <= 0) {
    return false;
  }
  const kid = taggedSignature.slice(0, dotIdx);
  const sigPart = taggedSignature.slice(dotIdx + 1);
  const material = keyring.keys.get(kid);
  if (!material) {
    return false;
  }
  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    sigBytes = base64UrlDecode(sigPart);
  } catch {
    return false;
  }
  return crypto.subtle.verify(
    "HMAC",
    material.hmacKey,
    sigBytes,
    toArrayBufferUint8(encoder.encode(payload))
  );
}

/**
 * Computes a secret-keyed blind index tagged with `activeKid` (`<activeKid>.<hmacB64Url>`)
 * for deterministic lookup of unique encrypted PII columns (`phone_hash`, `email_hash`).
 */
export async function computeActiveBlindIndex(
  keyring: ParsedKeyring,
  domain: string,
  normalizedValue: string
): Promise<string> {
  return signHmac(keyring, `blind:${domain}:${normalizedValue}`);
}

/**
 * Computes candidate blind indexes across EVERY key currently present in `keyring.keys`
 * (activeKid first, followed by retired verification keys) so lookups succeed with zero downtime
 * after rotating `activeKid` (`Standard D2`).
 */
export async function computeCandidateBlindIndexes(
  keyring: ParsedKeyring,
  domain: string,
  normalizedValue: string
): Promise<string[]> {
  const payloadBytes = toArrayBufferUint8(
    encoder.encode(`blind:${domain}:${normalizedValue}`)
  );
  const orderedKids = [
    keyring.activeKid,
    ...[...keyring.keys.keys()].filter((k) => k !== keyring.activeKid)
  ];
  const results: string[] = [];
  for (const kid of orderedKids) {
    const material = keyring.keys.get(kid);
    if (!material) continue;
    const sig = await crypto.subtle.sign("HMAC", material.hmacKey, payloadBytes);
    results.push(`${kid}.${base64UrlEncode(new Uint8Array(sig))}`);
  }
  return results;
}

/**
 * Encrypts customer PII (PAN, phone, address) using AES-256-GCM tagged with activeKid:
 * Format: `enc_v1:<kid>:<ivB64Url>:<ciphertextB64Url>`
 */
export async function encryptPii(
  keyring: ParsedKeyring,
  plainText: string,
  aadContext?: string
): Promise<string> {
  const material = keyring.keys.get(keyring.activeKid);
  if (!material) {
    throw new Error("Active key material missing");
  }
  const iv = new Uint8Array(new ArrayBuffer(AES_GCM_IV_BYTES));
  crypto.getRandomValues(iv);

  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      ...(aadContext !== undefined
        ? { additionalData: toArrayBufferUint8(encoder.encode(aadContext)) }
        : {})
    },
    material.aesKey,
    toArrayBufferUint8(encoder.encode(plainText))
  );

  return `enc_v1:${keyring.activeKid}:${base64UrlEncode(iv)}:${base64UrlEncode(new Uint8Array(encrypted))}`;
}

export async function decryptPii(
  keyring: ParsedKeyring,
  encryptedValue: string,
  aadContext?: string
): Promise<string> {
  const parts = encryptedValue.split(":");
  if (parts.length !== 4 || parts[0] !== "enc_v1") {
    throw new Error("Unsupported PII ciphertext envelope");
  }
  const [, kid, ivPart, cipherPart] = parts as [string, string, string, string];
  const material = keyring.keys.get(kid);
  if (!material) {
    throw new Error(`Unknown encryption kid '${kid}'`);
  }

  const iv = base64UrlDecode(ivPart);
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new Error("Invalid AES-GCM IV length");
  }
  const ciphertext = base64UrlDecode(cipherPart);

  const plainBuffer = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      ...(aadContext !== undefined
        ? { additionalData: toArrayBufferUint8(encoder.encode(aadContext)) }
        : {})
    },
    material.aesKey,
    ciphertext
  );

  return decoder.decode(plainBuffer);
}

export function needsReencryption(
  keyring: ParsedKeyring,
  encryptedValue: string
): boolean {
  const parts = encryptedValue.split(":");
  if (parts.length !== 4 || parts[0] !== "enc_v1") {
    return true;
  }
  return parts[1] !== keyring.activeKid;
}

/**
 * Masks an Indian PAN (`ABCDE1234F` -> `ABCDE****F`) for safe telemetry/audit summaries.
 */
export function maskPan(pan: string): string {
  const trimmed = pan.trim().toUpperCase();
  if (trimmed.length !== 10) {
    return "**********";
  }
  return `${trimmed.slice(0, 5)}****${trimmed.slice(9)}`;
}

/**
 * Scrubs accidental PAN numbers, Bearer tokens, or key material from internal error log messages.
 */
export function redactSensitiveText(input: string): string {
  return input
    .replace(/\b([A-Z]{5})[0-9]{4}([A-Z])\b/g, "$1****$2")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/enc_v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+/g, "enc_v1:[REDACTED]");
}
