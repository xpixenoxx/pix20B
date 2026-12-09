import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  AuditChainVerifyResponseSchema,
  AuditLogPageResponseSchema,
  CreateTerminalPairingResponseSchema,
  PairPosTerminalResponseSchema,
  PosTerminalIdentityResponseSchema,
  StaffAuthSessionResponseSchema,
  StaffStepUpResponseSchema,
  StoreDtoSchema,
  WireApiErrorSchema
} from "@silver/api-contracts";
import worker from "../src/index";
import { loadKeyring, signJwt } from "../src/lib/crypto-keyring";
import type { TestEnvBindings } from "./apply-migrations";
import { applyDeterministicSeeds } from "./seed-helper";

const testEnv = env as unknown as TestEnvBindings;

async function callApi(
  path: string,
  init?: RequestInit
): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://api.silverstore.in${path}`, init),
    testEnv,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return res;
}

async function loginAs(email: string, password: string) {
  const res = await callApi("/v1/auth/staff/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  return res;
}

describe("GATE-05 — 3-Audience Auth, AuthRateLimiterDO, Refresh Reuse Detection, POS Pairing & Audit Chain (real workerd)", () => {
  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);
  });

  it("B1: enforces strict 3-audience token isolation (ACTOR_MISMATCH 403) and Staff RBAC role checks", async () => {
    const keyring = await loadKeyring(testEnv.KEYRING_JSON);
    const customerToken = await signJwt(keyring, {
      sub: "cust_priya",
      aud: "silver:customer"
    });
    const fakeTerminalToken = await signJwt(keyring, {
      sub: "term_01",
      aud: "silver:terminal",
      storeId: "store_blr_flagship",
      fingerprintHash: "abcd"
    });

    // 1. Customer JWT rejected immediately on /v1/admin/* and /v1/pos/* with 403 ACTOR_MISMATCH
    for (const protectedPath of [
      "/v1/admin/stores",
      "/v1/admin/audit/verify",
      "/v1/pos/terminals/me"
    ]) {
      const res = await callApi(protectedPath, {
        headers: { Authorization: `Bearer ${customerToken}` }
      });
      expect(res.status, protectedPath).toBe(403);
      expect(WireApiErrorSchema.parse(await res.json()).error.code).toBe(
        "ACTOR_MISMATCH"
      );
    }

    // 2. POS Terminal JWT rejected immediately on /v1/admin/* with 403 ACTOR_MISMATCH
    const termOnAdmin = await callApi("/v1/admin/stores", {
      headers: { Authorization: `Bearer ${fakeTerminalToken}` }
    });
    expect(termOnAdmin.status).toBe(403);
    expect(WireApiErrorSchema.parse(await termOnAdmin.json()).error.code).toBe(
      "ACTOR_MISMATCH"
    );

    // 3. Staff JWT rejected on /v1/pos/terminals/me with 403 ACTOR_MISMATCH, and Cashier blocked from Admin writes
    const cashierLoginRes = await loginAs(
      "cashier.blr@silverstore.in",
      "CashierSilver#2026!"
    );
    expect(cashierLoginRes.status).toBe(200);
    const cashierSession = StaffAuthSessionResponseSchema.parse(
      await cashierLoginRes.json()
    );

    const staffOnPos = await callApi("/v1/pos/terminals/me", {
      headers: { Authorization: `Bearer ${cashierSession.accessToken}` }
    });
    expect(staffOnPos.status).toBe(403);
    expect(WireApiErrorSchema.parse(await staffOnPos.json()).error.code).toBe(
      "ACTOR_MISMATCH"
    );

    const cashierCreateStore = await callApi("/v1/admin/stores", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cashierSession.accessToken}`
      },
      body: JSON.stringify({
        code: "HYD-BJR-01",
        name: "Hyderabad Banjara Hills",
        gstin: "36AABCC9250R1Z2",
        stateCode: "36",
        pincode: "500001",
        address: {
          line1: "Road No 12, Banjara Hills",
          city: "Hyderabad",
          state: "Telangana"
        }
      })
    });
    expect(cashierCreateStore.status).toBe(403);
    expect(
      WireApiErrorSchema.parse(await cashierCreateStore.json()).error.code
    ).toBe("FORBIDDEN");
  });

  it("B2: detects replayed refresh tokens, returns 401 SESSION_COMPROMISED, and revokes the entire session family in D1", async () => {
    const loginRes = await loginAs("owner@silverstore.in", "OwnerSilver#2026!");
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("set-cookie")).toContain("HttpOnly");
    const session1 = StaffAuthSessionResponseSchema.parse(
      await loginRes.json()
    );
    const refreshToken1 = session1.refreshToken;

    // 1. Legitimate rotation: RefreshToken_1 -> RefreshToken_2
    const rotRes = await callApi("/v1/auth/staff/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: refreshToken1 })
    });
    expect(rotRes.status).toBe(200);
    const session2 = StaffAuthSessionResponseSchema.parse(await rotRes.json());
    const refreshToken2 = session2.refreshToken;
    expect(refreshToken2).not.toBe(refreshToken1);

    // 2. Attacker/victim replays already-rotated RefreshToken_1 -> 401 SESSION_COMPROMISED!
    const replayRes = await callApi("/v1/auth/staff/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: refreshToken1 })
    });
    expect(replayRes.status).toBe(401);
    expect(WireApiErrorSchema.parse(await replayRes.json()).error.code).toBe(
      "SESSION_COMPROMISED"
    );

    // 3. RefreshToken_2 in the same family is ALSO immediately revoked in D1!
    const victimNextRes = await callApi("/v1/auth/staff/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: refreshToken2 })
    });
    expect(victimNextRes.status).toBe(401);
    expect(
      WireApiErrorSchema.parse(await victimNextRes.json()).error.code
    ).toBe("SESSION_COMPROMISED");

    // Confirm CRITICAL security event recorded in DB_OPS_AUDIT
    const secRow = await testEnv.DB_OPS_AUDIT.prepare(
      "SELECT severity FROM security_events WHERE event_kind = 'REFRESH_TOKEN_REUSE' LIMIT 1"
    ).first<{ severity: string }>();
    expect(secRow?.severity).toBe("CRITICAL");
  });

  it("B3: locks out login on the 6th attempt via AuthRateLimiterDO (429 + Retry-After) even when the 6th password is correct", async () => {
    for (let attempt = 1; attempt <= 5; attempt++) {
      const badRes = await loginAs(
        "cashier.blr@silverstore.in",
        `WrongPassword#${String(attempt)}!`
      );
      expect(badRes.status, `attempt ${String(attempt)}`).toBe(401);
    }

    // Attempt #6 with the CORRECT password must still be blocked with 429 TOO_MANY_ATTEMPTS!
    const sixthRes = await loginAs(
      "cashier.blr@silverstore.in",
      "CashierSilver#2026!"
    );
    expect(sixthRes.status).toBe(429);
    const retryAfter = Number.parseInt(
      sixthRes.headers.get("retry-after") ?? "0",
      10
    );
    expect(retryAfter).toBeGreaterThan(0);
    expect(WireApiErrorSchema.parse(await sixthRes.json()).error.code).toBe(
      "TOO_MANY_ATTEMPTS"
    );
  });

  it("enforces single-use POS terminal pairing codes, hardware fingerprint binding, 3-strike pairing lockout, and Maker-Checker step-up retirement", async () => {
    const ownerRes = await loginAs("owner@silverstore.in", "OwnerSilver#2026!");
    expect(ownerRes.status).toBe(200);
    const owner = StaffAuthSessionResponseSchema.parse(await ownerRes.json());
    const ownerAuth = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${owner.accessToken}`
    };

    // Owner creates a new physical store (writes hash-chained audit entry)
    const createStoreRes = await callApi("/v1/admin/stores", {
      method: "POST",
      headers: ownerAuth,
      body: JSON.stringify({
        code: "CHE-TNR-01",
        name: "Chennai T-Nagar Boutique",
        gstin: "33AABCC9250R1Z1",
        stateCode: "33",
        pincode: "600001",
        address: {
          line1: "Usman Road, T-Nagar",
          city: "Chennai",
          state: "Tamil Nadu"
        },
        isOnlineWarehouse: false,
        isPosEnabled: true
      })
    });
    expect(createStoreRes.status).toBe(201);
    const newStore = StoreDtoSchema.parse(await createStoreRes.json());

    // 1. Issue one-time pairing code for TERM-01
    const issueRes = await callApi(
      `/v1/admin/stores/${newStore.id}/terminals`,
      {
        method: "POST",
        headers: ownerAuth,
        body: JSON.stringify({ terminalCode: "TERM-01" })
      }
    );
    expect(issueRes.status).toBe(201);
    const issued = CreateTerminalPairingResponseSchema.parse(
      await issueRes.json()
    );

    // 2. Pair TERM-01 with hardware fingerprint -> succeeds once
    const hwFp = "usb-hid-pos-terminal-chennai-001";
    const pairRes = await callApi("/v1/pos/terminals/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        storeId: newStore.id,
        terminalCode: "TERM-01",
        pairingCode: issued.pairingCode,
        hardwareFingerprint: hwFp
      })
    });
    expect(pairRes.status).toBe(200);
    const paired = PairPosTerminalResponseSchema.parse(await pairRes.json());

    // 3. Single-use enforcement: replaying the exact same pairingCode fails immediately (401)
    const replayPairRes = await callApi("/v1/pos/terminals/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        storeId: newStore.id,
        terminalCode: "TERM-01",
        pairingCode: issued.pairingCode,
        hardwareFingerprint: "attacker-cloned-device-999"
      })
    });
    expect(replayPairRes.status).toBe(401);

    // 4. Hardware-bound POS authentication works with matching fingerprint and rejects mismatched fingerprint
    const termMeOk = await callApi("/v1/pos/terminals/me", {
      headers: {
        Authorization: `Bearer ${paired.terminalToken}`,
        "X-Terminal-Fingerprint": hwFp,
        "X-Store-Id": newStore.id
      }
    });
    expect(termMeOk.status).toBe(200);
    expect(
      PosTerminalIdentityResponseSchema.parse(await termMeOk.json()).status
    ).toBe("ACTIVE");

    const termMeWrongHw = await callApi("/v1/pos/terminals/me", {
      headers: {
        Authorization: `Bearer ${paired.terminalToken}`,
        "X-Terminal-Fingerprint": "different-machine-fingerprint"
      }
    });
    expect(termMeWrongHw.status).toBe(403);

    // 5. Brute-force pairing shield: 3 wrong codes on TERM-02 -> 4th attempt (even with valid code!) locked 429
    const issue2Res = await callApi(
      `/v1/admin/stores/${newStore.id}/terminals`,
      {
        method: "POST",
        headers: ownerAuth,
        body: JSON.stringify({ terminalCode: "TERM-02" })
      }
    );
    const issued2 = CreateTerminalPairingResponseSchema.parse(
      await issue2Res.json()
    );
    for (let i = 1; i <= 3; i++) {
      const badPair = await callApi("/v1/pos/terminals/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId: newStore.id,
          terminalCode: "TERM-02",
          pairingCode: `BADCOD${String(i)}`,
          hardwareFingerprint: "pos-hw-chennai-002"
        })
      });
      expect(badPair.status).toBe(401);
    }
    const fourthPair = await callApi("/v1/pos/terminals/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        storeId: newStore.id,
        terminalCode: "TERM-02",
        pairingCode: issued2.pairingCode,
        hardwareFingerprint: "pos-hw-chennai-002"
      })
    });
    expect(fourthPair.status).toBe(429);
    expect(fourthPair.headers.get("retry-after")).toBeTruthy();

    // 6. Maker-Checker Step-Up (< 5m) required to retire TERM-01
    const retireWithoutStepUp = await callApi(
      `/v1/admin/terminals/${paired.terminalId}/retire`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${owner.accessToken}` }
      }
    );
    expect(retireWithoutStepUp.status).toBe(403);

    const stepUpRes = await callApi("/v1/auth/staff/step-up", {
      method: "POST",
      headers: ownerAuth,
      body: JSON.stringify({ password: "OwnerSilver#2026!" })
    });
    expect(stepUpRes.status).toBe(200);
    StaffStepUpResponseSchema.parse(await stepUpRes.json());

    const retireWithStepUp = await callApi(
      `/v1/admin/terminals/${paired.terminalId}/retire`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${owner.accessToken}` }
      }
    );
    expect(retireWithStepUp.status).toBe(200);
    expect(
      PosTerminalIdentityResponseSchema.parse(await retireWithStepUp.json())
        .status
    ).toBe("RETIRED");

    // Retired terminal token is immediately rejected
    const retiredMe = await callApi("/v1/pos/terminals/me", {
      headers: {
        Authorization: `Bearer ${paired.terminalToken}`,
        "X-Terminal-Fingerprint": hwFp
      }
    });
    expect(retiredMe.status).toBe(401);
  });

  it("B6: verifies intact SHA-256 hash-chained audit_logs and pinpoints exact tampered row (#2) even if SQLite trigger is bypassed", async () => {
    const ownerRes = await loginAs("owner@silverstore.in", "OwnerSilver#2026!");
    const owner = StaffAuthSessionResponseSchema.parse(await ownerRes.json());
    const authHeader = { Authorization: `Bearer ${owner.accessToken}` };

    // 1. Audit log keyset viewer & chain verification pass 100% across all entries written above
    const logsRes = await callApi("/v1/admin/audit/logs?limit=10", {
      headers: authHeader
    });
    expect(logsRes.status).toBe(200);
    const logsPage = AuditLogPageResponseSchema.parse(await logsRes.json());
    expect(logsPage.items.length).toBeGreaterThanOrEqual(4);

    const verifyOkRes = await callApi("/v1/admin/audit/verify", {
      headers: authHeader
    });
    expect(verifyOkRes.status).toBe(200);
    const okReport = AuditChainVerifyResponseSchema.parse(
      await verifyOkRes.json()
    );
    expect(okReport.valid).toBe(true);
    expect(okReport.checkedRows).toBeGreaterThanOrEqual(4);

    // 2. Normal SQLite UPDATE on Row #2 is blocked by trg_audit_append_only_update
    await expect(
      testEnv.DB_OPS_AUDIT.prepare(
        "UPDATE audit_logs SET after_json = ? WHERE seq = 2"
      )
        .bind('{"insiderTamper":true}')
        .run()
    ).rejects.toThrow(/AUDIT_LOG_IMMUTABLE/);

    // 3. Simulate privileged offline/insider DB file edit bypassing trigger on Row #2 -> verifyAuditChain pinpoints row #2!
    await testEnv.DB_OPS_AUDIT.prepare(
      "DROP TRIGGER trg_audit_append_only_update"
    ).run();
    await testEnv.DB_OPS_AUDIT.prepare(
      "UPDATE audit_logs SET after_json = ? WHERE seq = 2"
    )
      .bind('{"insiderTamper":true}')
      .run();
    await testEnv.DB_OPS_AUDIT.prepare(
      `CREATE TRIGGER trg_audit_append_only_update
       BEFORE UPDATE ON audit_logs
       FOR EACH ROW
       BEGIN
         SELECT RAISE(ABORT, 'AUDIT_LOG_IMMUTABLE');
       END`
    ).run();

    const verifyTamperRes = await callApi("/v1/admin/audit/verify", {
      headers: authHeader
    });
    expect(verifyTamperRes.status).toBe(200);
    const tamperReport = AuditChainVerifyResponseSchema.parse(
      await verifyTamperRes.json()
    );
    expect(tamperReport.valid).toBe(false);
    expect(tamperReport.tamperedSeq).toBe(2);
    expect(tamperReport.reason).toContain("TAMPER_DETECTED at row #2");
  });
});
