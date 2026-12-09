import { AwsClient } from "aws4fetch";
import {
  MAX_IMAGE_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES,
  type AllowedUploadMime,
  type MediaUploadPurpose,
  type MediaUploadUrlResponse,
  type PresignedPutTarget,
  type RequestMediaUploadUrl
} from "@silver/api-contracts";
import type { WorkerBindings } from "../bindings";
import { AppError } from "./errors";

const PRESIGN_EXPIRES_SECONDS = 600; // 10-minute short-lived PUT URL

const EXTENSION_BY_MIME: Readonly<Record<AllowedUploadMime, string>> = {
  "image/webp": "webp",
  "image/avif": "avif",
  "image/jpeg": "jpg",
  "video/mp4": "mp4"
};

const FOLDER_BY_PURPOSE: Readonly<Record<MediaUploadPurpose, string>> = {
  PRODUCT_MEDIA: "products",
  COLLECTION_HERO: "collections",
  HALLMARK_CERT: "hallmarks",
  DISPATCH_PROOF: "dispatch",
  RETURN_UNBOXING: "returns"
};

interface R2S3Credentials {
  readonly accountId: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucketName: string;
}

function resolveR2Credentials(env: WorkerBindings): R2S3Credentials {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  const bucketName =
    env.R2_MEDIA_BUCKET_NAME?.trim() || "silver-jewellery-media";

  if (accountId && accessKeyId && secretAccessKey) {
    return { accountId, accessKeyId, secretAccessKey, bucketName };
  }

  if (env.ENVIRONMENT === "development" || env.ENVIRONMENT === "test") {
    return {
      accountId: "localdev000000000000000000000000",
      accessKeyId: "LOCALDEVR2ACCESSKEY01",
      secretAccessKey: "localdev-r2-secret-access-key-0123456789abcdef",
      bucketName
    };
  }

  throw new AppError(
    503,
    "SERVICE_UNAVAILABLE",
    "R2 presigned upload credentials are not configured"
  );
}

async function signSingleR2PutTarget(args: {
  readonly aws: AwsClient;
  readonly creds: R2S3Credentials;
  readonly r2Key: string;
  readonly mimeType: AllowedUploadMime;
  readonly expiresAtIso: string;
}): Promise<PresignedPutTarget> {
  const rawUrl = `https://${args.creds.accountId}.r2.cloudflarestorage.com/${args.creds.bucketName}/${args.r2Key}?X-Amz-Expires=${String(PRESIGN_EXPIRES_SECONDS)}`;
  const signed = await args.aws.sign(rawUrl, {
    method: "PUT",
    headers: {
      "Content-Type": args.mimeType
    },
    aws: {
      signQuery: true,
      allHeaders: true
    }
  });

  return {
    r2Key: args.r2Key,
    uploadUrl: signed.url,
    requiredHeaders: {
      "Content-Type": args.mimeType
    },
    expiresAt: args.expiresAtIso
  };
}

/**
 * Generates server-UUID-keyed Cloudflare R2 SigV4 presigned `PUT` URLs (`X-Amz-Algorithm=AWS4-HMAC-SHA256`)
 * pinning `Content-Type` and enforcing strict MIME & byte-size ceilings.
 * For `PRODUCT_MEDIA` images, generates `400w`, `800w`, and `1800w` responsive variant targets.
 */
export async function generatePresignedR2UploadUrls(
  env: WorkerBindings,
  input: RequestMediaUploadUrl,
  nowMs = Date.now()
): Promise<MediaUploadUrlResponse> {
  const creds = resolveR2Credentials(env);
  const aws = new AwsClient({
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    service: "s3",
    region: "auto",
    retries: 0
  });

  const assetId = crypto.randomUUID();
  const folder = FOLDER_BY_PURPOSE[input.purpose];
  const ext = EXTENSION_BY_MIME[input.mimeType];
  const expiresAtIso = new Date(
    nowMs + PRESIGN_EXPIRES_SECONDS * 1000
  ).toISOString();
  const maxBytes =
    input.mimeType === "video/mp4"
      ? MAX_VIDEO_UPLOAD_BYTES
      : MAX_IMAGE_UPLOAD_BYTES;

  if (input.purpose === "PRODUCT_MEDIA" && input.mimeType !== "video/mp4") {
    const [w400, w800, w1800] = await Promise.all([
      signSingleR2PutTarget({
        aws,
        creds,
        r2Key: `${folder}/${assetId}-400w.${ext}`,
        mimeType: input.mimeType,
        expiresAtIso
      }),
      signSingleR2PutTarget({
        aws,
        creds,
        r2Key: `${folder}/${assetId}-800w.${ext}`,
        mimeType: input.mimeType,
        expiresAtIso
      }),
      signSingleR2PutTarget({
        aws,
        creds,
        r2Key: `${folder}/${assetId}-1800w.${ext}`,
        mimeType: input.mimeType,
        expiresAtIso
      })
    ]);

    return {
      assetId,
      purpose: input.purpose,
      mimeType: input.mimeType,
      maxBytes,
      primary: w1800,
      variants: { w400, w800, w1800 }
    };
  }

  const primary = await signSingleR2PutTarget({
    aws,
    creds,
    r2Key: `${folder}/${assetId}.${ext}`,
    mimeType: input.mimeType,
    expiresAtIso
  });

  return {
    assetId,
    purpose: input.purpose,
    mimeType: input.mimeType,
    maxBytes,
    primary,
    variants: null
  };
}
