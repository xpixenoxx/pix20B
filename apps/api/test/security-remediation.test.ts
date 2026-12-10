import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { StaffAuthSessionResponseSchema } from "@silver/api-contracts";
import { createCoreDb } from "../src/db/core-client";
import { createOpsDb } from "../src/db/ops-client";
import worker from "../src/index";
import { setNotificationFetchOverride } from "../src/integrations/notifications/port";
import { ResendEmailAdapter } from "../src/integrations/notifications/resend-email.adapter";
import { purgeEdgeAndNotifyStorefront } from "../src/lib/edge-cache";
import { generatePresignedR2UploadUrls } from "../src/lib/r2-presign";
import { sendCustomerOtp } from "../src/modules/customers/service";
import {
  dispatchOutboxMessage,
  enqueueNotifications
} from "../src/modules/notifications/outbox.service";
import { syncMetalRates } from "../src/modules/pricing/rate-sync.service";
import type { TestEnvBindings } from "./apply-migrations";
import { applyDeterministicSeeds } from "./seed-helper";

const testEnv = env as unknown as TestEnvBindings;

async function apiCall(
  path: string,
  init: RequestInit = {},
  customEnv: TestEnvBindings = testEnv
): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://api.silverstore.in${path}`, init),
    customEnv,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe("Phase 9 Security & Free-Tier Remediation Regression Tests", () => {
  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);
  });

  afterEach(() => {
    setNotificationFetchOverride(null);
  });

  it("C-01: never leaks devOtpCode or dummy R2 credentials outside ENVIRONMENT=test", async () => {
    const devRes = await sendCustomerOtp({
      env: { ...testEnv, ENVIRONMENT: "development" },
      input: { phone: "9845000001" },
      rawIp: "203.0.113.10"
    });
    expect(devRes.devOtpCode).toBeUndefined();

    const prodRes = await sendCustomerOtp({
      env: { ...testEnv, ENVIRONMENT: "production" },
      input: { phone: "9845000002" },
      rawIp: "203.0.113.11"
    });
    expect(prodRes.devOtpCode).toBeUndefined();

    await expect(
      generatePresignedR2UploadUrls(
        {
          ...testEnv,
          ENVIRONMENT: "development",
          R2_ACCOUNT_ID: undefined,
          R2_ACCESS_KEY_ID: undefined,
          R2_SECRET_ACCESS_KEY: undefined
        },
        {
          purpose: "PRODUCT_MEDIA",
          mimeType: "image/webp",
          fileName: "ring.webp",
          contentLengthBytes: 1234
        }
      )
    ).rejects.toThrow("R2 presigned upload credentials are not configured");
  });

  it("H-01: throttles MetalpriceAPI retries for 8h even after rejected/anomalous ticks", async () => {
    let calls = 0;
    const baseMs = Date.UTC(2030, 0, 10, 12, 0, 0);
    await testEnv.DB_OPS_AUDIT.prepare("DELETE FROM rate_feed_anomalies").run();

    const core = createCoreDb(testEnv);
    const ops = createOpsDb(testEnv);

    const first = await syncMetalRates({
      core,
      ops,
      nowMs: baseMs,
      minIntervalMs: 8 * 60 * 60 * 1000,
      primary: {
        source: "METALPRICE_API",
        fetchTick: async () => {
          calls++;
          return {
            source: "METALPRICE_API",
            spotXagInrPaisePerTroyOz: 100, // far below cost floor -> anomaly
            fetchedAtMs: baseMs
          };
        }
      },
      secondary: null
    });
    expect(first.published).toBe(false);
    expect(first.skipped).toBe(false);
    expect(calls).toBe(1);

    const second = await syncMetalRates({
      core,
      ops,
      nowMs: baseMs + 5 * 60 * 1000, // 5 minutes later
      minIntervalMs: 8 * 60 * 60 * 1000,
      primary: {
        source: "METALPRICE_API",
        fetchTick: async () => {
          calls++;
          return {
            source: "METALPRICE_API",
            spotXagInrPaisePerTroyOz: 100,
            fetchedAtMs: baseMs + 5 * 60 * 1000
          };
        }
      },
      secondary: null
    });
    expect(second.skipped).toBe(true);
    expect(calls).toBe(1);
  });

  it("H-02 & M-02: enforces 30s OTP cooldown, per-IP OTP flooding cap, and per-IP credential stuffing lockout", async () => {
    const phone = "9845000010";
    const firstOtp = await apiCall("/v1/auth/customer/otp/send", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.5"
      },
      body: JSON.stringify({ phone })
    });
    expect(firstOtp.status).toBe(200);

    const immediateRetry = await apiCall("/v1/auth/customer/otp/send", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.6"
      },
      body: JSON.stringify({ phone })
    });
    expect(immediateRetry.status).toBe(429);
    expect(immediateRetry.headers.get("retry-after")).toBeTruthy();

    // Attacker IP spamming 15 distinct numbers -> 16th hits per-IP 429
    const floodIp = "198.51.100.77";
    for (let i = 1; i <= 15; i++) {
      const okRes = await apiCall("/v1/auth/customer/otp/send", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": floodIp
        },
        body: JSON.stringify({ phone: `98450010${String(i).padStart(2, "0")}` })
      });
      expect(okRes.status).toBe(200);
    }
    const blockedFlood = await apiCall("/v1/auth/customer/otp/send", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": floodIp
      },
      body: JSON.stringify({ phone: "9845001099" })
    });
    expect(blockedFlood.status).toBe(429);

    // Per-IP credential stuffing across 20 distinct emails -> 21st returns 429
    const stuffIp = "198.51.100.88";
    for (let i = 1; i <= 20; i++) {
      const failLogin = await apiCall("/v1/auth/staff/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": stuffIp
        },
        body: JSON.stringify({
          email: `spray${String(i)}@silverstore.in`,
          password: "WrongPassword#123"
        })
      });
      expect(failLogin.status).toBe(401);
    }
    const lockedStuff = await apiCall("/v1/auth/staff/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": stuffIp
      },
      body: JSON.stringify({
        email: "owner@silverstore.in",
        password: "OwnerSilver#2026!"
      })
    });
    expect(lockedStuff.status).toBe(429);
  });

  it("H-03, H-05, H-06, M-01 & M-04: escapes email HTML, fixes CORS & 503 webhook, blocks CASHIER QC, atomically leases outbox & blocks unsafe revalidate URLs", async () => {
    // H-03: Resend escapes HTML
    let capturedBody = "";
    setNotificationFetchOverride(async (_url, init) => {
      capturedBody = String(init?.body ?? "");
      return Response.json({ id: "em_1" }, { status: 200 });
    });
    await new ResendEmailAdapter({
      RESEND_API_KEY: "re_test_key",
      RESEND_FROM_EMAIL: "orders@silverstore.in"
    }).send(
      {
        id: "ntf_1",
        channel: "EMAIL",
        templateCode: "ORDER_CONFIRMED",
        recipient: "buyer@example.com",
        payload: { giftNote: "</pre><script>alert(1)</script>" },
        dedupeKey: "dk_1"
      },
      AbortSignal.timeout(3000)
    );
    const parsedEmail = JSON.parse(capturedBody) as { html: string; text: string };
    expect(parsedEmail.html).not.toContain("<script>");
    expect(parsedEmail.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(parsedEmail.text).toContain("ORDER_CONFIRMED");

    // H-05: CORS headers + unconfigured webhook returns 503 (not 500)
    const corsRes = await apiCall("/v1/pos/bills", {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:3000",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers":
          "X-Terminal-Fingerprint, X-Staff-Authorization, X-Guest-Cart-Token"
      }
    });
    expect(corsRes.status).toBe(204);
    expect(corsRes.headers.get("access-control-allow-headers")).toContain(
      "X-Terminal-Fingerprint"
    );
    expect(corsRes.headers.get("access-control-expose-headers")).toContain(
      "X-Guest-Cart-Token"
    );

    const noSecretWebhook = await apiCall(
      "/v1/payments/webhooks/cashfree",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      },
      {
        ...testEnv,
        CASHFREE_WEBHOOK_SECRET: undefined,
        CASHFREE_SECRET_KEY: undefined
      }
    );
    expect(noSecretWebhook.status).toBe(503);

    // H-06: CASHIER is forbidden (403) from QC restock approval
    const cashierLogin = StaffAuthSessionResponseSchema.parse(
      await (
        await apiCall("/v1/auth/staff/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: "cashier.blr@silverstore.in",
            password: "CashierSilver#2026!"
          })
        })
      ).json()
    );
    const cashierQc = await apiCall("/v1/admin/returns/ret_fake_1/qc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cashierLogin.accessToken}`
      },
      body: JSON.stringify({ decision: "APPROVE_RESTOCK" })
    });
    expect(cashierQc.status).toBe(403);

    // M-01: Concurrent outbox dispatch sends at most once
    let sendCount = 0;
    setNotificationFetchOverride(async () => {
      sendCount++;
      return Response.json({ id: "em_once" }, { status: 200 });
    });
    const ids = await enqueueNotifications(testEnv, [
      {
        channel: "EMAIL",
        templateCode: "ORDER_CONFIRMED",
        recipient: "once@example.com",
        payload: { ok: true },
        dedupeKey: `m01_${String(Date.now())}`
      }
    ]);
    const [r1, r2] = await Promise.all([
      dispatchOutboxMessage({ ...testEnv, RESEND_API_KEY: "re_test_key" }, ids[0]!),
      dispatchOutboxMessage({ ...testEnv, RESEND_API_KEY: "re_test_key" }, ids[0]!)
    ]);
    expect([r1, r2].sort()).toEqual(["SENT", "SKIPPED"]);
    expect(sendCount).toBe(1);

    // M-04: SSRF protection on STOREFRONT_REVALIDATE_URL
    let revalidateCalls = 0;
    await purgeEdgeAndNotifyStorefront({
      env: {
        STOREFRONT_REVALIDATE_URL: "http://169.254.169.254/latest/meta-data",
        STOREFRONT_REVALIDATE_SECRET: "secret123"
      },
      namespaces: ["catalogue"],
      revalidate: { tags: ["products"] },
      fetchFn: async () => {
        revalidateCalls++;
        return new Response("ok");
      }
    });
    expect(revalidateCalls).toBe(0);
  });
});
