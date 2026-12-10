import type { Context } from "hono";
import type { AppEnv, WorkerBindings } from "../bindings";

export type EdgeCacheNamespace =
  | "catalogue"
  | "rates"
  | "promotions"
  | "content";

export interface EdgeSwrOptions {
  readonly namespace: EdgeCacheNamespace;
  /** Fresh duration in seconds before background SWR refresh kicks in. */
  readonly ttlSeconds: number;
  /** Additional grace window in seconds during which stale JSON is served instantaneously while waitUntil refreshes D1 -> Cache. */
  readonly swrSeconds: number;
  /** Optional clock override for deterministic SWR unit/integration testing. */
  readonly nowMs?: number;
}

interface SwrCacheEnvelope<T> {
  readonly freshUntilMs: number;
  readonly staleUntilMs: number;
  readonly payload: T;
}

const VERSION_URL_PREFIX = "https://edge-cache.silver.internal/__version/";
const CACHE_KEY_ORIGIN = "https://edge-cache.silver.internal";
const encoder = new TextEncoder();

function getDefaultEdgeCache(): Cache | null {
  if (typeof caches === "undefined" || !("default" in caches)) {
    return null;
  }
  return (caches as unknown as { default: Cache }).default;
}

async function getNamespaceVersion(
  cache: Cache,
  namespace: EdgeCacheNamespace
): Promise<string> {
  const versionReq = new Request(`${VERSION_URL_PREFIX}${namespace}`, {
    method: "GET"
  });
  const match = await cache.match(versionReq);
  if (!match) {
    return "v0";
  }
  const token = (await match.text()).trim();
  return token.length > 0 ? token : "v0";
}

/**
 * Atomically invalidates an entire Edge SWR namespace (or multiple namespaces)
 * across the PoP cache by rotating its synthetic version key in `caches.default`.
 */
export async function bumpEdgeCacheNamespace(
  namespaces: readonly EdgeCacheNamespace[],
  nowMs = Date.now()
): Promise<string> {
  const cache = getDefaultEdgeCache();
  const nextVersion = `v_${String(nowMs)}_${crypto.randomUUID().slice(0, 8)}`;
  if (!cache) {
    return nextVersion;
  }
  await Promise.all(
    namespaces.map((ns) => {
      const versionReq = new Request(`${VERSION_URL_PREFIX}${ns}`, {
        method: "GET"
      });
      const versionRes = new Response(nextVersion, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=31536000"
        }
      });
      return cache.put(versionReq, versionRes);
    })
  );
  return nextVersion;
}

function buildVersionedCacheRequest(
  rawRequestUrl: string,
  namespace: EdgeCacheNamespace,
  version: string
): Request {
  const parsed = new URL(rawRequestUrl);
  // Canonicalize query parameters alphabetically so ?b=2&a=1 and ?a=1&b=2 share one cache entry
  const sortedParams = new URLSearchParams();
  const entries = [...parsed.searchParams.entries()].sort(([kA, vA], [kB, vB]) =>
    kA === kB ? vA.localeCompare(vB) : kA.localeCompare(kB)
  );
  for (const [k, v] of entries) {
    sortedParams.append(k, v);
  }
  sortedParams.set("__ns", namespace);
  sortedParams.set("__cv", version);
  return new Request(
    `${CACHE_KEY_ORIGIN}${parsed.pathname}?${sortedParams.toString()}`,
    { method: "GET" }
  );
}

async function putSwrEntry<T>(
  cache: Cache,
  cacheReq: Request,
  payload: T,
  options: EdgeSwrOptions,
  nowMs: number
): Promise<void> {
  const totalCacheSeconds = options.ttlSeconds + options.swrSeconds;
  const envelope: SwrCacheEnvelope<T> = {
    freshUntilMs: nowMs + options.ttlSeconds * 1000,
    staleUntilMs: nowMs + totalCacheSeconds * 1000,
    payload
  };
  const cacheRes = new Response(JSON.stringify(envelope), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${String(totalCacheSeconds)}`
    }
  });
  await cache.put(cacheReq, cacheRes);
}

/**
 * Resolves public Storefront GET payloads from Cloudflare PoP RAM (`caches.default`) in < 3ms with 0 D1 reads,
 * sets `X-Cache` (`HIT` | `STALE` | `MISS`) and `Cache-Control`, and refreshes stale entries asynchronously
 * inside `c.executionCtx.waitUntil(...)`.
 */
export async function resolveWithEdgeSwr<T>(
  c: Context<AppEnv>,
  options: EdgeSwrOptions,
  loader: () => Promise<T>
): Promise<T> {
  const cache = getDefaultEdgeCache();
  const nowMs = options.nowMs ?? Date.now();
  const cacheControlValue = `public, max-age=${String(options.ttlSeconds)}, stale-while-revalidate=${String(options.swrSeconds)}`;

  if (!cache) {
    const freshData = await loader();
    c.set("cacheStatus", "MISS");
    c.header("X-Cache", "MISS");
    c.header("Cache-Control", cacheControlValue);
    return freshData;
  }

  const version = await getNamespaceVersion(cache, options.namespace);
  const cacheReq = buildVersionedCacheRequest(
    c.req.url,
    options.namespace,
    version
  );

  const cachedRes = await cache.match(cacheReq);
  if (cachedRes) {
    try {
      const envelope = (await cachedRes.json()) as SwrCacheEnvelope<T>;
      if (nowMs < envelope.freshUntilMs) {
        c.set("cacheStatus", "HIT");
        c.header("X-Cache", "HIT");
        c.header("Cache-Control", cacheControlValue);
        return envelope.payload;
      }

      if (nowMs < envelope.staleUntilMs) {
        c.set("cacheStatus", "STALE");
        c.header("X-Cache", "STALE");
        c.header("Cache-Control", cacheControlValue);
        try {
          c.executionCtx.waitUntil(
            loader().then((refreshed) =>
              putSwrEntry(cache, cacheReq, refreshed, options, Date.now())
            )
          );
        } catch {
          // If called without an active ExecutionContext in isolated unit helpers, ignore waitUntil
        }
        return envelope.payload;
      }
    } catch {
      // Fall through to fresh D1 load if cached JSON envelope cannot be parsed
    }
  }

  const freshPayload = await loader();
  c.set("cacheStatus", "MISS");
  c.header("X-Cache", "MISS");
  c.header("Cache-Control", cacheControlValue);

  const writePromise = putSwrEntry(
    cache,
    cacheReq,
    freshPayload,
    options,
    nowMs
  );
  try {
    c.executionCtx.waitUntil(writePromise);
  } catch {
    await writePromise;
  }

  return freshPayload;
}

export interface StorefrontRevalidatePayload {
  readonly tags: readonly string[];
  readonly paths?: readonly string[];
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export async function computeRevalidateHmacHex(
  secret: string,
  timestampMs: number,
  rawBody: string
): Promise<string> {
  const secretBytes = encoder.encode(secret);
  const keyBuf = new ArrayBuffer(secretBytes.byteLength);
  new Uint8Array(keyBuf).set(secretBytes);

  const hmacKey = await crypto.subtle.importKey(
    "raw",
    keyBuf,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const msgBytes = encoder.encode(`${String(timestampMs)}.${rawBody}`);
  const msgBuf = new ArrayBuffer(msgBytes.byteLength);
  new Uint8Array(msgBuf).set(msgBytes);

  const signature = await crypto.subtle.sign("HMAC", hmacKey, msgBuf);
  return bytesToHex(new Uint8Array(signature));
}

export type RevalidateFetchFn = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

const defaultFetch: RevalidateFetchFn = (input, init) => fetch(input, init);

/**
 * Purges Edge SWR namespaces AND dispatches a non-blocking HMAC-signed webhook
 * (`X-Silver-Timestamp`, `X-Silver-Signature: sha256=<hex>`) to Storefront `/api/revalidate`
 * for < 1s Next.js ISR synchronization.
 */
function isSafeRevalidateUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const isLocalHost = host === "localhost" || host === "127.0.0.1";
    if (u.protocol === "http:") {
      return isLocalHost;
    }
    if (u.protocol !== "https:") {
      return false;
    }
    if (
      isLocalHost ||
      host === "::1" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function purgeEdgeAndNotifyStorefront(args: {
  readonly env: Pick<
    WorkerBindings,
    "STOREFRONT_REVALIDATE_URL" | "STOREFRONT_REVALIDATE_SECRET"
  >;
  readonly executionCtx?: Pick<ExecutionContext, "waitUntil">;
  readonly namespaces: readonly EdgeCacheNamespace[];
  readonly revalidate: StorefrontRevalidatePayload;
  readonly nowMs?: number;
  readonly fetchFn?: RevalidateFetchFn;
}): Promise<void> {
  const nowMs = args.nowMs ?? Date.now();
  await bumpEdgeCacheNamespace(args.namespaces, nowMs);

  const targetUrl = args.env.STOREFRONT_REVALIDATE_URL?.trim();
  const secret = args.env.STOREFRONT_REVALIDATE_SECRET?.trim();
  if (!targetUrl || !secret || !isSafeRevalidateUrl(targetUrl)) {
    return;
  }

  const bodyJson = JSON.stringify({
    tags: args.revalidate.tags,
    paths: args.revalidate.paths ?? [],
    timestamp: nowMs
  });
  const sigHex = await computeRevalidateHmacHex(secret, nowMs, bodyJson);
  const fetchImpl = args.fetchFn ?? defaultFetch;

  const dispatchPromise = fetchImpl(targetUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Silver-Timestamp": String(nowMs),
      "X-Silver-Signature": `sha256=${sigHex}`
    },
    body: bodyJson,
    signal: AbortSignal.timeout(3000)
  }).then(
    () => undefined,
    () => undefined
  );

  if (args.executionCtx) {
    args.executionCtx.waitUntil(dispatchPromise);
  } else {
    await dispatchPromise;
  }
}
