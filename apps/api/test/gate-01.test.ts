import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createRoute } from "@hono/zod-openapi";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { HealthResponseSchema, WireApiErrorSchema } from "@silver/api-contracts";
import { createApp } from "../src/app";
import type { WorkerBindings } from "../src/bindings";
import worker from "../src/index";
import {
  decryptPii,
  encryptPii,
  hashPassword,
  loadKeyring,
  maskPan,
  needsReencryption,
  redactSensitiveText,
  signHmac,
  signJwt,
  verifyHmac,
  verifyJwt,
  verifyPassword
} from "../src/lib/crypto-keyring";
import {
  assertCheckoutEnabled,
  resolveSystemFlags
} from "../src/lib/system-flags";

const typedEnv = env as unknown as WorkerBindings;

async function fetchWorker(
  request: Request,
  overrideEnv?: Partial<WorkerBindings>
): Promise<Response> {
  const ctx = createExecutionContext();
  const effectiveEnv: WorkerBindings = {
    ...typedEnv,
    ...overrideEnv
  };
  const response = await worker.fetch(request, effectiveEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe("GATE-01 — Worker Foundation, Keyring Crypto, Security Headers & /docs (real workerd)", () => {
  it("serves GET /health and GET /v1/health with strict security headers and CORS allowlist enforcement", async () => {
    const res = await fetchWorker(
      new Request("https://api.silverstore.in/health", {
        headers: {
          Origin: "https://silverstore.in",
          "X-Request-Id": "req-gate01-health-check"
        }
      })
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBe("req-gate01-health-check");
    expect(res.headers.get("strict-transport-security")).toContain(
      "max-age=63072000"
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toContain(
      "default-src 'none'"
    );
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://silverstore.in"
    );

    const body = HealthResponseSchema.parse(await res.json());
    expect(body.status).toBe("ok");
    expect(body.activeKid).toBe("k2026_01");
    expect(body.requestId).toBe("req-gate01-health-check");

    const v1Res = await fetchWorker(
      new Request("https://api.silverstore.in/v1/health")
    );
    expect(v1Res.status).toBe(200);
    expect(v1Res.headers.get("x-request-id")).toBeTruthy();

    // Unlisted CORS origin must be rejected with 403 ORIGIN_NOT_ALLOWED
    const badCorsRes = await fetchWorker(
      new Request("https://api.silverstore.in/health", {
        headers: {
          Origin: "https://malicious-site.example"
        }
      })
    );
    expect(badCorsRes.status).toBe(403);
    expect(badCorsRes.headers.get("access-control-allow-origin")).toBeNull();
    const badCorsBody = WireApiErrorSchema.parse(await badCorsRes.json());
    expect(badCorsBody.error.code).toBe("ORIGIN_NOT_ALLOWED");
  });

  it("executes WebCrypto PBKDF2 hashPassword + verifyPassword well within the < 1.5ms CPU budget", async () => {
    // Warm up isolate WebCrypto once
    const hashed = await hashPassword("SilverVault#2026!");
    expect(await verifyPassword("SilverVault#2026!", hashed)).toBe(true);
    expect(await verifyPassword("WrongPassword#2026!", hashed)).toBe(false);

    // workerd quantizes performance.now() to 1ms ticks (Spectre mitigation);
    // average across 10 consecutive runs for 0.1ms-resolution CPU timing.
    const runs = 10;
    const v0 = performance.now();
    for (let i = 0; i < runs; i++) {
      const ok = await verifyPassword("SilverVault#2026!", hashed);
      expect(ok).toBe(true);
    }
    const avgVerifyMs = (performance.now() - v0) / runs;

    const h0 = performance.now();
    for (let i = 0; i < runs; i++) {
      const h = await hashPassword("SilverVault#2026!");
      expect(h.startsWith("pbkdf2_sha256$1000$")).toBe(true);
    }
    const avgHashMs = (performance.now() - h0) / runs;

    expect(avgVerifyMs).toBeLessThan(1.5);
    expect(avgHashMs).toBeLessThan(1.5);
  });

  it("supports zero-downtime kid key rotation for JWTs, HMACs, and AES-256-GCM PII + enforces 3-audience isolation", async () => {
    const keyring2026 = await loadKeyring(
      JSON.stringify({
        activeKid: "k2026_01",
        keys: {
          k2026_01:
            "4a7f91c2e8b305d6192837465564738291a0b1c2d3e4f5061728394a5b6c7d8e"
        }
      })
    );

    const customerJwt = await signJwt(keyring2026, {
      sub: "cust_priya",
      aud: "silver:customer",
      nowEpochSeconds: 1_800_000_000,
      ttlSeconds: 900
    });
    const cursorSig = await signHmac(keyring2026, "cursor:prod_024");
    const encryptedPan = await encryptPii(
      keyring2026,
      "ABCDE1234F",
      "customer:cust_priya:pan"
    );
    expect(encryptedPan.startsWith("enc_v1:k2026_01:")).toBe(true);
    expect(needsReencryption(keyring2026, encryptedPan)).toBe(false);

    // Rotate activeKid to k2027_01 while keeping k2026_01 in keyring
    const keyring2027 = await loadKeyring(
      JSON.stringify({
        activeKid: "k2027_01",
        keys: {
          k2027_01:
            "11223344556677889900aabbccddeeff00112233445566778899aabbccddeeff",
          k2026_01:
            "4a7f91c2e8b305d6192837465564738291a0b1c2d3e4f5061728394a5b6c7d8e"
        }
      })
    );

    // Historical JWT, HMAC, and encrypted PAN from k2026_01 remain 100% verifiable/decryptable
    const claims = await verifyJwt(
      keyring2027,
      customerJwt,
      "silver:customer",
      1_800_000_100
    );
    expect(claims.sub).toBe("cust_priya");
    expect(await verifyHmac(keyring2027, "cursor:prod_024", cursorSig)).toBe(
      true
    );
    expect(
      await decryptPii(keyring2027, encryptedPan, "customer:cust_priya:pan")
    ).toBe("ABCDE1234F");
    expect(needsReencryption(keyring2027, encryptedPan)).toBe(true);

    // Wrong AAD context (column swap attack) must fail AES-GCM authentication tag check
    await expect(
      decryptPii(keyring2027, encryptedPan, "customer:cust_rahul:pan")
    ).rejects.toThrow();

    // Audience mismatch (customer token presented to staff/POS guard) must reject with 403 ACTOR_MISMATCH
    await expect(
      verifyJwt(keyring2027, customerJwt, "silver:staff", 1_800_000_100)
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "ACTOR_MISMATCH"
    });
  });

  it("enforces z.strictObject() validation (400), 64 KB payload cap (413), and zero-leak 500 error masking", async () => {
    const testApp = createApp();

    const strictMutationRoute = createRoute({
      method: "post",
      path: "/v1/test-strict",
      request: {
        body: {
          required: true,
          content: {
            "application/json": {
              schema: z.strictObject({
                skuId: z.string().min(1),
                quantity: z.number().int().min(1).max(50)
              })
            }
          }
        }
      },
      responses: {
        200: {
          description: "Accepted",
          content: {
            "application/json": {
              schema: z.strictObject({ ok: z.boolean() })
            }
          }
        }
      }
    });

    testApp.openapi(strictMutationRoute, (c) => c.json({ ok: true }, 200));

    testApp.get("/v1/test-crash", () => {
      throw new Error(
        "SQLITE_ERROR: table customers has column pan='ABCDE1234F' Bearer secret.jwt.token"
      );
    });

    // 1. Unknown injected field `priceMinor` rejected by z.strictObject()
    const tamperRes = await testApp.fetch(
      new Request("https://api.silverstore.in/v1/test-strict", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          skuId: "SKU-925-RING",
          quantity: 1,
          priceMinor: 100
        })
      }),
      typedEnv,
      createExecutionContext()
    );
    expect(tamperRes.status).toBe(400);
    const tamperErr = WireApiErrorSchema.parse(await tamperRes.json());
    expect(tamperErr.error.code).toBe("VALIDATION_ERROR");

    // 2. Oversized > 64 KB body rejected with 413 PAYLOAD_TOO_LARGE
    const oversizedPayload = JSON.stringify({
      skuId: "X".repeat(70 * 1024),
      quantity: 1
    });
    const bigRes = await testApp.fetch(
      new Request("https://api.silverstore.in/v1/test-strict", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: oversizedPayload
      }),
      typedEnv,
      createExecutionContext()
    );
    expect(bigRes.status).toBe(413);
    const bigErr = WireApiErrorSchema.parse(await bigRes.json());
    expect(bigErr.error.code).toBe("PAYLOAD_TOO_LARGE");

    // 3. Unexpected internal DB crash returns zero SQL, zero stack trace, zero PAN on wire
    const crashRes = await testApp.fetch(
      new Request("https://api.silverstore.in/v1/test-crash"),
      typedEnv,
      createExecutionContext()
    );
    expect(crashRes.status).toBe(500);
    const rawCrashText = await crashRes.text();
    expect(rawCrashText).not.toContain("SQLITE_ERROR");
    expect(rawCrashText).not.toContain("ABCDE1234F");
    expect(rawCrashText).not.toContain("secret.jwt.token");
    const crashErr = WireApiErrorSchema.parse(JSON.parse(rawCrashText));
    expect(crashErr).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "Unexpected error",
        requestId: expect.any(String)
      }
    });

    expect(maskPan("ABCDE1234F")).toBe("ABCDE****F");
    expect(
      redactSensitiveText("PAN ABCDE1234F and Bearer eyJhbGci.eyJzdWI.sig")
    ).toBe("PAN ABCDE****F and Bearer [REDACTED]");
  });

  it("renders Scalar OpenAPI UI at /docs when enabled, hides it when disabled, and verifies live Dual-D1/R2/DO bindings", async () => {
    const docsRes = await fetchWorker(
      new Request("https://api.silverstore.in/docs")
    );
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers.get("content-type")).toContain("text/html");
    const docsHtml = await docsRes.text();
    expect(docsHtml).toContain("/openapi.json");

    const specRes = await fetchWorker(
      new Request("https://api.silverstore.in/openapi.json")
    );
    expect(specRes.status).toBe(200);
    const specJson = (await specRes.json()) as { openapi: string };
    expect(specJson.openapi).toBe("3.1.0");

    // When DOCS_ENABLED is false (production default), /docs returns 404 NOT_FOUND
    const lockedDocsRes = await fetchWorker(
      new Request("https://api.silverstore.in/docs"),
      { DOCS_ENABLED: "false" }
    );
    expect(lockedDocsRes.status).toBe(404);

    // System flags kill-switch guard
    const pausedFlags = resolveSystemFlags({
      ...typedEnv,
      DEFAULT_SYSTEM_FLAGS_JSON: JSON.stringify({
        checkoutEnabled: false,
        codGlobalEnabled: false,
        maintenanceMode: false,
        maintenanceBanner: null
      })
    });
    expect(() => assertCheckoutEnabled(pausedFlags)).toThrowError(
      /Checkout is temporarily paused/
    );

    // Verify real workerd bindings (Dual D1, Dual R2, and 3 SQLite Durable Objects — zero vi.mock!)
    const corePing = await typedEnv.DB_CORE.prepare("SELECT 1 AS ok").first<{
      ok: number;
    }>();
    const opsPing = await typedEnv.DB_OPS_AUDIT.prepare(
      "SELECT 1 AS ok"
    ).first<{ ok: number }>();
    expect(corePing?.ok).toBe(1);
    expect(opsPing?.ok).toBe(1);

    await typedEnv.MEDIA_BUCKET.put("health/ping.txt", "ok");
    const mediaObj = await typedEnv.MEDIA_BUCKET.get("health/ping.txt");
    expect(await mediaObj?.text()).toBe("ok");

    await typedEnv.ARCHIVE_VAULT.put("health/vault-ping.txt", "sealed");
    const vaultObj = await typedEnv.ARCHIVE_VAULT.get("health/vault-ping.txt");
    expect(await vaultObj?.text()).toBe("sealed");

    const invStub = typedEnv.INVENTORY_GATE_DO.getByName("gate-01-smoke");
    const seqStub = typedEnv.INVOICE_SEQUENCE_DO.getByName("gate-01-smoke");
    const authStub = typedEnv.AUTH_RATE_LIMITER_DO.getByName("gate-01-smoke");
    expect(await invStub.ping()).toBe("inventory-gate:ready");
    expect(await seqStub.ping()).toBe("invoice-sequence:ready");
    expect(await authStub.ping()).toBe("auth-rate-limiter:ready");
  });
});
