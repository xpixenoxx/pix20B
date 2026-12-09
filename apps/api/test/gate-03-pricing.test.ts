import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  PricingQuoteResponseSchema,
  WireApiErrorSchema,
  type PricingQuoteResponse
} from "@silver/api-contracts";
import { createCoreDb } from "../src/db/core-client";
import { createOpsDb } from "../src/db/ops-client";
import worker from "../src/index";
import {
  RateFeedError,
  computeSilverRates,
  type MetalRateFeedPort,
  type RateFeedSource,
  type RateTick
} from "../src/integrations/metal-rates/port";
import { MetalpriceApiAdapter } from "../src/integrations/metal-rates/metalpriceapi.adapter";
import { SecondarySpotAdapter } from "../src/integrations/metal-rates/secondary-spot.adapter";
import {
  allocateProportionally,
  computeQuote,
  type EngineInput,
  type EngineLineInput,
  type MakingChargeModeKind,
  type PromotionInput
} from "../src/modules/pricing/engine";
import { syncMetalRates } from "../src/modules/pricing/rate-sync.service";
import { buildQuote } from "../src/modules/pricing/service";
import type { TestEnvBindings } from "./apply-migrations";
import { applyDeterministicSeeds } from "./seed-helper";

const testEnv = env as unknown as TestEnvBindings;

async function postQuote(body: unknown): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request("https://api.silverstore.in/v1/pricing/quote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }),
    testEnv,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return res;
}

async function quoteOk(body: unknown): Promise<PricingQuoteResponse> {
  const res = await postQuote(body);
  expect(res.status).toBe(200);
  return PricingQuoteResponseSchema.parse(await res.json());
}

// ---------- Independent BigInt reference calculator ----------
function rdiv(n: bigint, d: bigint): bigint {
  return (2n * n + d) / (2n * d);
}

const TAX = new Map([["711311", { cgstBps: 150, sgstBps: 150, igstBps: 300 }]]);
const RATES = { "925": 9065, "990": 9702, "999": 9800 } as const;

function makeLine(
  grossMg: number,
  lessMg: number,
  mode: MakingChargeModeKind,
  makingValue: number,
  quantity: number
): EngineLineInput {
  return {
    variantId: "v1",
    title: "Test piece",
    purity: "925",
    hsnCode: "711311",
    quantity,
    grossWeightMg: grossMg,
    lessWeightMg: lessMg,
    netWeightMg: grossMg - lessMg,
    makingChargeMode: mode,
    makingChargeValue: makingValue,
    makingChargeOverridePaise: null,
    stoneChargePaise: 15_000
  };
}

function referenceSingleLine(
  line: EngineLineInput,
  promo: PromotionInput | null,
  isInterState: boolean
) {
  const net = BigInt(line.netWeightMg);
  const metal = rdiv(net * BigInt(RATES["925"]), 1000n);
  let making: bigint;
  if (line.makingChargeMode === "PER_GRAM_PAISE") {
    making = rdiv(net * BigInt(line.makingChargeValue), 1000n);
  } else if (line.makingChargeMode === "FLAT_PAISE") {
    making = BigInt(line.makingChargeValue);
  } else {
    making = rdiv(metal * BigInt(line.makingChargeValue), 10_000n);
  }
  const qty = BigInt(line.quantity);
  const unit = metal + making + BigInt(line.stoneChargePaise);
  const sub = unit * qty;
  let disc = 0n;
  if (promo && sub >= BigInt(promo.minOrderPaise)) {
    let raw: bigint;
    let base: bigint;
    if (promo.discountKind === "FLAT_PAISE") {
      raw = BigInt(promo.discountValue);
      base = sub;
    } else if (promo.discountKind === "PERCENT_BPS") {
      raw = rdiv(sub * BigInt(promo.discountValue), 10_000n);
      base = sub;
    } else {
      raw = rdiv(making * qty * BigInt(promo.discountValue), 10_000n);
      base = making * qty;
    }
    disc = raw < base ? raw : base;
    if (promo.maxDiscountPaise !== null && BigInt(promo.maxDiscountPaise) < disc) {
      disc = BigInt(promo.maxDiscountPaise);
    }
  }
  const taxable = sub - disc;
  const cgst = isInterState ? 0n : rdiv(taxable * 150n, 10_000n);
  const sgst = isInterState ? 0n : rdiv(taxable * 150n, 10_000n);
  const igst = isInterState ? rdiv(taxable * 300n, 10_000n) : 0n;
  return {
    sub: Number(sub),
    disc: Number(disc),
    cgst: Number(cgst),
    sgst: Number(sgst),
    igst: Number(igst),
    total: Number(taxable + cgst + sgst + igst)
  };
}

function engineInput(
  lines: EngineLineInput[],
  promotion: PromotionInput | null,
  isInterState: boolean
): EngineInput {
  return {
    lines,
    ratePerGramByPurity: RATES,
    taxByHsn: TAX,
    isInterState,
    promotion,
    panThresholdPaise: 20_000_000,
    maxCashTenderPaise: 19_999_999
  };
}

// ---------- Fake feed ports (real code paths, injected data; no D1/R2/DO mocking) ----------
function feedPort(
  source: RateFeedSource,
  outcome: number | RateFeedError
): MetalRateFeedPort {
  return {
    source,
    fetchTick(nowMs: number): Promise<RateTick> {
      if (outcome instanceof RateFeedError) {
        return Promise.reject(outcome);
      }
      return Promise.resolve({
        source,
        spotXagInrPaisePerTroyOz: outcome,
        fetchedAtMs: nowMs
      });
    }
  };
}

async function countSnapshots(): Promise<number> {
  const row = await testEnv.DB_CORE.prepare(
    "SELECT COUNT(*) AS n FROM metal_rate_snapshots"
  ).first<{ n: number }>();
  return row?.n ?? -1;
}

async function anomalyKinds(): Promise<string[]> {
  const res = await testEnv.DB_OPS_AUDIT.prepare(
    "SELECT anomaly_kind FROM rate_feed_anomalies ORDER BY created_at_ms, id"
  ).all<{ anomaly_kind: string }>();
  return res.results.map((r) => r.anomaly_kind);
}

const RING = "var_aria_ring_12";
const NAKSHI = "var_nakshi_std";

describe("GATE-03 — Pricing Engine, Effective-Dated GST, Rate Circuit Breaker (real workerd)", () => {
  beforeAll(async () => {
    await applyDeterministicSeeds(testEnv);
  });

  it("matches an independent BigInt reference across 120 weight × making × discount × GST combinations", () => {
    const weights: Array<[number, number]> = [
      [3000, 0],
      [4800, 300],
      [12450, 1200],
      [42500, 2500],
      [250000, 0]
    ];
    const makings: Array<[MakingChargeModeKind, number]> = [
      ["PER_GRAM_PAISE", 2800],
      ["FLAT_PAISE", 65000],
      ["PERCENT_BPS", 1200]
    ];
    const promos: Array<PromotionInput | null> = [
      null,
      { code: "F", discountKind: "FLAT_PAISE", discountValue: 5000, minOrderPaise: 0, maxDiscountPaise: null },
      { code: "P", discountKind: "PERCENT_BPS", discountValue: 1000, minOrderPaise: 0, maxDiscountPaise: null },
      { code: "M", discountKind: "MAKING_CHARGE_PERCENT_BPS", discountValue: 1500, minOrderPaise: 300000, maxDiscountPaise: 20000 }
    ];
    let cases = 0;
    for (const [gross, less] of weights) {
      for (const [mode, value] of makings) {
        for (const promo of promos) {
          for (const inter of [false, true]) {
            const line = makeLine(gross, less, mode, value, 3);
            const result = computeQuote(engineInput([line], promo, inter));
            const ref = referenceSingleLine(line, promo, inter);
            const label = `${String(gross)}/${String(less)} ${mode} ${promo?.code ?? "none"} inter=${String(inter)}`;
            expect(result.subtotalPaise, label).toBe(ref.sub);
            expect(result.discountTotalPaise, label).toBe(ref.disc);
            expect(result.cgstTotalPaise, label).toBe(ref.cgst);
            expect(result.sgstTotalPaise, label).toBe(ref.sgst);
            expect(result.igstTotalPaise, label).toBe(ref.igst);
            expect(result.grandTotalPaise, label).toBe(ref.total);
            expect(Number.isInteger(result.grandTotalPaise)).toBe(true);
            cases++;
          }
        }
      }
    }
    expect(cases).toBe(120);
  });

  it("allocates discount proportionally so sum(lineTotal) === grandTotal and no paise is lost", () => {
    expect(allocateProportionally(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocateProportionally(0, [5, 5])).toEqual([0, 0]);

    const lines: EngineLineInput[] = [
      { ...makeLine(4800, 300, "FLAT_PAISE", 65000, 2), variantId: "a" },
      { ...makeLine(42500, 2500, "PER_GRAM_PAISE", 2800, 1), variantId: "b" },
      { ...makeLine(12450, 1200, "PERCENT_BPS", 1200, 3), variantId: "c" }
    ];
    const promo: PromotionInput = {
      code: "ODD",
      discountKind: "FLAT_PAISE",
      discountValue: 100_001,
      minOrderPaise: 0,
      maxDiscountPaise: null
    };
    for (const inter of [false, true]) {
      const r = computeQuote(engineInput(lines, promo, inter));
      expect(r.discountTotalPaise).toBe(100_001);
      expect(r.lines.reduce((a, l) => a + l.allocatedDiscountPaise, 0)).toBe(100_001);
      expect(r.lines.reduce((a, l) => a + l.lineTotalPaise, 0)).toBe(r.grandTotalPaise);
      expect(r.grandTotalPaise).toBe(
        r.subtotalPaise - r.discountTotalPaise + r.cgstTotalPaise + r.sgstTotalPaise + r.igstTotalPaise
      );
    }
  });

  it("serves POST /v1/pricing/quote with exact CGST+SGST (same state) vs IGST (inter-state) and ordered adjustments[]", async () => {
    // ring: metal 4500mg*9065/1000 = 40793 (half-up) + making 65000 + stone 15000 = 120793
    const intra = await quoteOk({
      items: [{ variantId: RING, quantity: 1 }],
      pincode: "560001"
    });
    expect(intra.isInterState).toBe(false);
    expect(intra.subtotal.amountMinor).toBe(120_793);
    expect(intra.cgstTotal.amountMinor).toBe(1812);
    expect(intra.sgstTotal.amountMinor).toBe(1812);
    expect(intra.igstTotal.amountMinor).toBe(0);
    expect(intra.grandTotal.amountMinor).toBe(124_417);
    expect(intra.adjustments.map((a) => a.kind)).toEqual([
      "METAL_BASE",
      "MAKING_CHARGE",
      "STONE_CHARGE",
      "CGST",
      "SGST"
    ]);
    expect(intra.lines[0]?.appliedCgstBps).toBe(150);
    expect(intra.compliance.kycPanRequired).toBe(false);
    expect(intra.compliance.cashTenderAllowed).toBe(true);

    const inter = await quoteOk({
      items: [{ variantId: RING, quantity: 1 }],
      pincode: "400001"
    });
    expect(inter.isInterState).toBe(true);
    expect(inter.igstTotal.amountMinor).toBe(3624);
    expect(inter.cgstTotal.amountMinor).toBe(0);
    expect(inter.grandTotal.amountMinor).toBe(124_417);
    expect(inter.adjustments.map((a) => a.kind)).toEqual([
      "METAL_BASE",
      "MAKING_CHARGE",
      "STONE_CHARGE",
      "IGST"
    ]);
    expect(
      inter.lines.reduce((a, l) => a + l.lineTotal.amountMinor, 0)
    ).toBe(inter.grandTotal.amountMinor);
  });

  it("applies coupons, reports why a coupon is not applied, and raises PAN / cash-cap compliance flags", async () => {
    const withCoupon = await quoteOk({
      items: [{ variantId: NAKSHI, quantity: 1 }],
      pincode: "560001",
      couponCode: "festive925"
    });
    // subtotal 519600, making 112000 -> 15% = 16800
    expect(withCoupon.promotion).toEqual({ code: "FESTIVE925", applied: true });
    expect(withCoupon.discountTotal.amountMinor).toBe(16_800);
    expect(withCoupon.grandTotal.amountMinor).toBe(517_884);
    expect(withCoupon.adjustments.some((a) => a.kind === "PROMO_DISCOUNT")).toBe(true);

    const belowMin = await quoteOk({
      items: [{ variantId: RING, quantity: 1 }],
      pincode: "560001",
      couponCode: "FESTIVE925"
    });
    expect(belowMin.promotion).toEqual({
      code: "FESTIVE925",
      applied: false,
      reason: "MIN_ORDER_NOT_MET"
    });
    expect(belowMin.discountTotal.amountMinor).toBe(0);

    const unknown = await quoteOk({
      items: [{ variantId: RING, quantity: 1 }],
      pincode: "560001",
      couponCode: "NOPE"
    });
    expect(unknown.promotion).toEqual({ code: "NOPE", applied: false, reason: "NOT_FOUND" });

    // 50 x necklace ~ Rs 2.67 lakh >= Rs 2,00,000: PAN (Rule 114B) + cash ban (Section 269ST)
    const big = await quoteOk({
      items: [{ variantId: NAKSHI, quantity: 50 }],
      pincode: "560001"
    });
    expect(big.grandTotal.amountMinor).toBeGreaterThanOrEqual(20_000_000);
    expect(big.compliance.kycPanRequired).toBe(true);
    expect(big.compliance.cashTenderAllowed).toBe(false);
    expect(big.compliance.maxCashTender.amountMinor).toBe(19_999_999);
  });

  it("rejects tampered/invalid input and unavailable items without leaking internals", async () => {
    const bad = [
      { items: [{ variantId: RING, quantity: 1, priceMinor: 100 }], pincode: "560001" },
      { items: [{ variantId: RING, quantity: -1 }], pincode: "560001" },
      { items: [{ variantId: RING, quantity: 9999 }], pincode: "560001" },
      { items: [{ variantId: RING, quantity: 1 }, { variantId: RING, quantity: 2 }], pincode: "560001" },
      { items: [{ variantId: RING, quantity: 1 }], pincode: "12" },
      { items: [], pincode: "560001" },
      { items: [{ variantId: RING, quantity: 1 }], pincode: "560001", discountMinor: 5000 }
    ];
    for (const body of bad) {
      const res = await postQuote(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(WireApiErrorSchema.parse(await res.json()).error.code).toBe("VALIDATION_ERROR");
    }

    const unknownVariant = await postQuote({
      items: [{ variantId: "var_does_not_exist", quantity: 1 }],
      pincode: "560001"
    });
    expect(unknownVariant.status).toBe(422);
    const uv = WireApiErrorSchema.parse(await unknownVariant.json());
    expect(uv.error.issues?.[0]?.path).toBe("items.0.variantId");

    for (const pincode of ["744301", "999999"]) {
      const res = await postQuote({ items: [{ variantId: RING, quantity: 1 }], pincode });
      expect(res.status, pincode).toBe(422);
    }
  });

  it("returns 409 RATE_SNAPSHOT_EXPIRED for expired or unknown rate snapshots", async () => {
    await testEnv.DB_CORE.prepare(
      `INSERT INTO metal_rate_snapshots (
        id, source, spot_xag_inr_paise_per_troy_oz, applied_duty_bps, applied_spread_bps,
        silver_999_paise_per_gram, silver_990_paise_per_gram, silver_925_paise_per_gram,
        is_manual_lock, locked_by_staff_id, effective_from_ms, valid_until_ms, created_at_ms
      ) VALUES ('rate_old_expired', 'SEED', 283300, 600, 150, 9800, 9702, 9065, 0, NULL, 1000, 2000, 1000)`
    ).run();

    for (const rateSnapshotId of ["rate_old_expired", "rate_never_existed"]) {
      const res = await postQuote({
        items: [{ variantId: RING, quantity: 1 }],
        pincode: "560001",
        rateSnapshotId
      });
      expect(res.status, rateSnapshotId).toBe(409);
      expect(WireApiErrorSchema.parse(await res.json()).error.code).toBe("RATE_SNAPSHOT_EXPIRED");
    }
  });

  it("switches GST 3% -> 5% on 2029-04-01 automatically while earlier quotes keep their frozen 3% bps", async () => {
    await testEnv.DB_CORE.prepare(
      `INSERT INTO tax_rate_schedules (
        id, hsn_code, supply_kind, cgst_bps, sgst_bps, igst_bps,
        effective_from_ms, effective_until_ms, description, created_at_ms
      ) VALUES ('tax_711311_2029', '711311', 'GOODS', 250, 250, 500, ?, NULL, 'Union Budget 2029: silver GST 5%', 1767225600000)`
    )
      .bind(Date.UTC(2029, 3, 1))
      .run();

    const request = {
      items: [{ variantId: RING, quantity: 1 }],
      pincode: "560001"
    };
    const order2026 = await buildQuote(testEnv, request, Date.UTC(2026, 5, 1));
    const justBefore = await buildQuote(testEnv, request, Date.UTC(2029, 2, 31, 23, 59));
    const order2029 = await buildQuote(testEnv, request, Date.UTC(2029, 5, 1));

    expect(order2026.lines[0]?.appliedCgstBps).toBe(150);
    expect(order2026.grandTotal.amountMinor).toBe(124_417); // 3%
    expect(justBefore.grandTotal.amountMinor).toBe(124_417); // still 3% until midnight cut-over
    expect(order2029.lines[0]?.appliedCgstBps).toBe(250);
    expect(order2029.lines[0]?.appliedSgstBps).toBe(250);
    // 120793 + 5%: cgst/sgst = round(120793*250/10000) = 3020 each -> 120793 + 6040 = 126833
    expect(order2029.cgstTotal.amountMinor).toBe(3020);
    expect(order2029.grandTotal.amountMinor).toBe(126_833);
    // The 2026 line carries its own frozen bps, unaffected by the 2029 schedule.
    expect(order2026.lines[0]?.appliedIgstBps).toBe(0);
  });

  it("computes quotes in < 0.5 ms average CPU", () => {
    const lines: EngineLineInput[] = [
      { ...makeLine(4800, 300, "FLAT_PAISE", 65000, 2), variantId: "a" },
      { ...makeLine(42500, 2500, "PER_GRAM_PAISE", 2800, 1), variantId: "b" },
      { ...makeLine(12450, 1200, "PERCENT_BPS", 1200, 3), variantId: "c" }
    ];
    const promo: PromotionInput = {
      code: "P",
      discountKind: "PERCENT_BPS",
      discountValue: 1000,
      minOrderPaise: 0,
      maxDiscountPaise: null
    };
    const input = engineInput(lines, promo, false);
    computeQuote(input);
    const runs = 500;
    const t0 = performance.now();
    for (let i = 0; i < runs; i++) {
      computeQuote(input);
    }
    expect((performance.now() - t0) / runs).toBeLessThan(0.5);
  });

  it("parses MetalpriceAPI and secondary feeds into integer paise and maps failures to typed errors", async () => {
    const goodPrimary = new MetalpriceApiAdapter("k", () =>
      Promise.resolve(Response.json({ success: true, base: "XAG", rates: { INR: 2833.0 } }))
    );
    expect((await goodPrimary.fetchTick(1)).spotXagInrPaisePerTroyOz).toBe(283_300);

    const badSchema = new MetalpriceApiAdapter("k", () =>
      Promise.resolve(Response.json({ success: true, base: "XAG", rates: {} }))
    );
    await expect(badSchema.fetchTick(1)).rejects.toMatchObject({ kind: "SCHEMA_INVALID" });

    const http500 = new MetalpriceApiAdapter("k", () =>
      Promise.resolve(new Response("boom", { status: 500 }))
    );
    await expect(http500.fetchTick(1)).rejects.toMatchObject({ kind: "UPSTREAM_TIMEOUT" });

    const netDown = new MetalpriceApiAdapter("k", () => Promise.reject(new Error("net down")));
    await expect(netDown.fetchTick(1)).rejects.toMatchObject({ kind: "UPSTREAM_TIMEOUT" });

    const secondary = new SecondarySpotAdapter((url) =>
      Promise.resolve(
        url.includes("gold-api.com")
          ? Response.json({ symbol: "XAG", price: 32.5 })
          : Response.json({ result: "success", rates: { INR: 87.2 } })
      )
    );
    expect((await secondary.fetchTick(1)).spotXagInrPaisePerTroyOz).toBe(283_400);

    // ₹/oz -> ₹/g with India duty 6% + spread 1.5%
    expect(computeSilverRates(283_300, 600, 150)).toEqual({
      silver999PaisePerGram: 9800,
      silver990PaisePerGram: 9702,
      silver925PaisePerGram: 9065
    });
  });

  it("3-switch circuit breaker blocks bad ticks (₹0/g, -9%, +12%, 4% divergence) and keeps the last valid rate", async () => {
    const core = createCoreDb(testEnv);
    const ops = createOpsDb(testEnv);
    const base = Date.now();
    const seedSpot = 283_300;

    // 1. A healthy +1% tick (both feeds agree) is published.
    const goodSpot = Math.round(seedSpot * 1.01);
    const good = await syncMetalRates({
      core,
      ops,
      primary: feedPort("METALPRICE_API", goodSpot),
      secondary: feedPort("SECONDARY_SPOT", goodSpot),
      nowMs: base
    });
    expect(good.published).toBe(true);
    const goodId = good.snapshotId;
    expect(goodId).not.toBeNull();
    const snapshotsAfterGood = await countSnapshots();
    expect(await anomalyKinds()).toEqual([]);

    // 2. Corrupted ticks: all blocked, nothing published.
    const badTicks: Array<{ name: string; primary: number; secondary: number | null; expect: string }> = [
      { name: "zero price", primary: 0, secondary: null, expect: "BELOW_COST_FLOOR" },
      { name: "-9% crash", primary: Math.round(goodSpot * 0.91), secondary: null, expect: "MAX_STEP_EXCEEDED" },
      { name: "+12% spike", primary: Math.round(goodSpot * 1.12), secondary: null, expect: "MAX_STEP_EXCEEDED" },
      {
        name: "4% feed divergence",
        primary: Math.round(goodSpot * 1.005),
        secondary: Math.round(goodSpot * 1.005 * 1.04),
        expect: "FEED_DIVERGENCE"
      }
    ];
    let offset = 1;
    for (const tick of badTicks) {
      const before = (await anomalyKinds()).length;
      const result = await syncMetalRates({
        core,
        ops,
        primary: feedPort("METALPRICE_API", tick.primary),
        secondary: tick.secondary === null ? null : feedPort("SECONDARY_SPOT", tick.secondary),
        nowMs: base + offset++
      });
      expect(result.published, tick.name).toBe(false);
      expect(result.anomalyKinds, tick.name).toContain(tick.expect);
      expect((await anomalyKinds()).length, tick.name).toBeGreaterThan(before);
    }
    expect(await countSnapshots()).toBe(snapshotsAfterGood);
    const latest = await testEnv.DB_CORE.prepare(
      "SELECT id FROM metal_rate_snapshots ORDER BY effective_from_ms DESC, id DESC LIMIT 1"
    ).first<{ id: string }>();
    expect(latest?.id).toBe(goodId);
    const kinds = await anomalyKinds();
    expect(kinds).toEqual(
      expect.arrayContaining(["BELOW_COST_FLOOR", "MAX_STEP_EXCEEDED", "FEED_DIVERGENCE"])
    );

    // 3. Failover: primary down + healthy secondary publishes; both down publishes nothing.
    const failover = await syncMetalRates({
      core,
      ops,
      primary: feedPort("METALPRICE_API", new RateFeedError("METALPRICE_API", "UPSTREAM_TIMEOUT", "down")),
      secondary: feedPort("SECONDARY_SPOT", Math.round(goodSpot * 1.002)),
      nowMs: base + 100
    });
    expect(failover.published).toBe(true);
    expect(await anomalyKinds()).toContain("UPSTREAM_TIMEOUT");

    const bothDown = await syncMetalRates({
      core,
      ops,
      primary: feedPort("METALPRICE_API", new RateFeedError("METALPRICE_API", "SCHEMA_INVALID", "bad")),
      secondary: feedPort("SECONDARY_SPOT", new RateFeedError("SECONDARY_SPOT", "UPSTREAM_TIMEOUT", "down")),
      nowMs: base + 200
    });
    expect(bothDown.published).toBe(false);

    // 4. Throttle: a fresh snapshot suppresses another API call (protects free-tier quota).
    const throttled = await syncMetalRates({
      core,
      ops,
      primary: feedPort("METALPRICE_API", goodSpot),
      secondary: null,
      nowMs: base + 300,
      minIntervalMs: 8 * 60 * 60 * 1000
    });
    expect(throttled.skipped).toBe(true);

    // 5. A quote taken now uses the newest valid published snapshot.
    const quote = await quoteOk({ items: [{ variantId: RING, quantity: 1 }], pincode: "560001" });
    expect(quote.rateSnapshot.id.startsWith("rate_")).toBe(true);
  });
});
