import { describe, expect, it } from "vitest";
import { seeded } from "../../core/src/platform/util.ts";
import { commitMandate } from "../../sdk/src/mandate.ts";
import type { Mandate } from "../../sdk/src/mandate.ts";
import { clearBatch, clearPair, nashTerms, overlaps, sealIntent, type IssueLimits } from "../src/clear.ts";

const saltOf = (r: ReturnType<typeof seeded>) => Array.from({ length: 64 }, () => "0123456789abcdef"[r.int(0, 15)]).join("");
const mandate = (role: "buyer" | "seller", limit: number | bigint): Mandate => ({ vertical: "saas.renewal", role, currency: "USD", limitAtomic: String(limit) });

/** A private number appears in text only as itself: not as part of a longer number or a hex commitment. */
const appears = (text: string, n: string) => new RegExp(`(?<![0-9a-fA-F])${n}(?![0-9a-fA-F])`).test(text);

describe("E3: instant clearing of sealed intents", () => {
  it("seals intents exactly as the SDK's commitMandate does (the relay's own commitments)", async () => {
    const m = mandate("buyer", 4_812_337);
    const salt = "ab".repeat(32);
    expect(sealIntent(m, salt).commitment).toBe((await commitMandate(m, salt)).commitment);
  });

  it("200 seeded pairs: every overlapping pair clears in one step inside both ranges; none other clears; the log holds no private number", () => {
    const r = seeded("e3:pairs");
    const log = [];
    const limits: string[] = [];
    let cleared = 0;
    let fellBack = 0;
    for (let i = 0; i < 200; i++) {
      // Prices in cents around $5k to $95k; about half the pairs overlap, and a few only touch (gap 0 or 1).
      const ask = r.int(500_000, 9_500_000);
      const bid = i % 25 === 0 ? ask + (i % 2) : ask + r.int(-2_000_000, 2_000_000);
      const s = sealIntent(mandate("seller", ask), saltOf(r));
      const b = sealIntent(mandate("buyer", Math.max(100_000, bid)), saltOf(r));
      const bidN = BigInt(b.opening.mandate.limitAtomic);
      const askN = BigInt(ask);
      limits.push(String(ask), String(bidN));
      const entry = clearPair(b, s);
      log.push(entry);
      expect(entry.steps).toBe(1);
      if (bidN - askN >= 2n) {
        expect(entry.outcome).toBe("cleared");
        const p = BigInt(entry.priceAtomic!);
        // Strictly inside both ranges, so the price is never either side's limit.
        expect(p > askN && p < bidN).toBe(true);
        expect(p).toBe(askN + (bidN - askN) / 2n);
        cleared++;
      } else {
        expect(entry.outcome).not.toBe("cleared");
        expect(entry.priceAtomic).toBeNull();
        expect(entry.next).toBe("negotiation_room");
        expect(entry.outcome).toBe(bidN < askN ? "no_overlap" : "overlap_too_thin");
        fellBack++;
      }
      expect(overlaps(b.opening.mandate, s.opening.mandate)).toBe(bidN >= askN);
    }
    expect(cleared).toBeGreaterThan(60);
    expect(fellBack).toBeGreaterThan(60);
    const text = JSON.stringify(log);
    for (const n of limits) expect(appears(text, n), `limit ${n} leaked`).toBe(false);
    expect(text).not.toMatch(/limitAtomic|salt|opening/);
  });

  it("the random-in-overlap rule clears strictly inside both limits, and neither salt alone fixes the price", () => {
    const r = seeded("e3:random");
    const prices = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const s = sealIntent(mandate("seller", 1_000_000), saltOf(r));
      const b = sealIntent(mandate("buyer", 1_000_100), "11".repeat(32));
      const e = clearPair(b, s, "random-in-overlap");
      expect(e.outcome).toBe("cleared");
      const p = BigInt(e.priceAtomic!);
      expect(p > 1_000_000n && p < 1_000_100n).toBe(true);
      expect(clearPair(b, s, "random-in-overlap").priceAtomic).toBe(e.priceAtomic);
      prices.add(e.priceAtomic!);
    }
    // The buyer kept one salt; the seller's salt still moves the price across the overlap.
    expect(prices.size).toBeGreaterThan(20);
  });

  it("refuses an opening that does not match its commitment, and incompatible pairs", () => {
    const s = sealIntent(mandate("seller", 100_000), "aa".repeat(32));
    const b = sealIntent(mandate("buyer", 200_000), "bb".repeat(32));
    const lowered = { ...s, opening: { ...s.opening, mandate: { ...s.opening.mandate, limitAtomic: "50000" } } };
    expect(clearPair(b, lowered).outcome).toBe("opening_mismatch");
    const usd = sealIntent({ ...mandate("buyer", 200_000), currency: "EUR" }, "cc".repeat(32));
    expect(clearPair(usd, s).outcome).toBe("incompatible");
    expect(clearPair(s as never, b as never).outcome).toBe("incompatible");
  });

  it("McAfee batch: k or k-1 trades, individually rational, no deficit, no trading participant's limit in the log", () => {
    const r = seeded("e3:batch");
    for (let round = 0; round < 40; round++) {
      const n = r.int(1, 12);
      const m = r.int(1, 12);
      const bids = Array.from({ length: n }, () => r.int(1_000, 99_000));
      const asks = Array.from({ length: m }, () => r.int(1_000, 99_000));
      const buyers = bids.map((v) => sealIntent(mandate("buyer", v), saltOf(r)));
      const sellers = asks.map((v) => sealIntent(mandate("seller", v), saltOf(r)));
      const res = clearBatch(buyers, sellers);
      const sb = [...bids].sort((x, y) => y - x);
      const sa = [...asks].sort((x, y) => x - y);
      let k = 0;
      while (k < n && k < m && sb[k]! >= sa[k]!) k++;
      expect(res.efficientTrades).toBe(k);
      expect([k, Math.max(0, k - 1)]).toContain(res.trades);
      expect(BigInt(res.surplusAtomic) >= 0n).toBe(true);
      const limitOf = new Map([...buyers, ...sellers].map((x) => [x.commitment, x.opening.mandate.limitAtomic]));
      for (const f of res.fills) {
        expect(BigInt(limitOf.get(f.buyerCommitment)!) >= BigInt(f.buyerPaysAtomic)).toBe(true);
        expect(BigInt(limitOf.get(f.sellerCommitment)!) <= BigInt(f.sellerGetsAtomic)).toBe(true);
        expect(BigInt(f.buyerPaysAtomic) >= BigInt(f.sellerGetsAtomic)).toBe(true);
      }
      const text = JSON.stringify(res);
      const traders = new Set(res.fills.flatMap((f) => [f.buyerCommitment, f.sellerCommitment]));
      for (const c of traders) {
        const own = limitOf.get(c)!;
        // A trader's own limit can coincide with someone else's exactly; only flag it when the prices are not that.
        const pricedAtSameNumber = res.fills.some((f) => f.buyerPaysAtomic === own || f.sellerGetsAtomic === own);
        if (!pricedAtSameNumber) expect(appears(text, own)).toBe(false);
      }
    }
  });

  it("McAfee batch: misreporting never beats telling the truth (brute force on small markets)", () => {
    const r = seeded("e3:truthful");
    for (let round = 0; round < 60; round++) {
      const bids = Array.from({ length: r.int(1, 5) }, () => r.int(10, 60));
      const asks = Array.from({ length: r.int(1, 5) }, () => r.int(10, 60));
      const salts = [...bids, ...asks].map(() => saltOf(r));
      const run = (bs: number[], as: number[]) =>
        clearBatch(
          bs.map((v, i) => sealIntent(mandate("buyer", v), salts[i])),
          as.map((v, i) => sealIntent(mandate("seller", v), salts[bs.length + i])),
        );
      const utility = (res: ReturnType<typeof run>, who: "buyer" | "seller", c: string, value: number) => {
        const f = res.fills.find((x) => (who === "buyer" ? x.buyerCommitment : x.sellerCommitment) === c);
        if (!f) return 0;
        return who === "buyer" ? value - Number(f.buyerPaysAtomic) : Number(f.sellerGetsAtomic) - value;
      };
      for (let i = 0; i < bids.length; i++) {
        const truth = utility(run(bids, asks), "buyer", sealIntent(mandate("buyer", bids[i]!), salts[i]).commitment, bids[i]!);
        for (let lie = 5; lie <= 65; lie += 3) {
          const bs = [...bids];
          bs[i] = lie;
          expect(utility(run(bs, asks), "buyer", sealIntent(mandate("buyer", lie), salts[i]).commitment, bids[i]!)).toBeLessThanOrEqual(truth);
        }
      }
      for (let j = 0; j < asks.length; j++) {
        const salt = salts[bids.length + j];
        const truth = utility(run(bids, asks), "seller", sealIntent(mandate("seller", asks[j]!), salt).commitment, asks[j]!);
        for (let lie = 5; lie <= 65; lie += 3) {
          const as = [...asks];
          as[j] = lie;
          expect(utility(run(bids, as), "seller", sealIntent(mandate("seller", lie), salt).commitment, asks[j]!)).toBeLessThanOrEqual(truth);
        }
      }
    }
  });

  it("McAfee batch: a worked example from the paper's two cases", () => {
    const seal = (role: "buyer" | "seller", v: number, i: number) => sealIntent(mandate(role, v), i.toString(16).padStart(64, "0"));
    // Bids 10, 8, 6, 2; asks 1, 3, 5, 9: k = 3; p0 = (2 + 9) / 2 = 5 (rounded down), inside [s3 = 5, b3 = 6]: 3 trades at 5.
    const one = clearBatch([10, 8, 6, 2].map((v, i) => seal("buyer", v, i)), [1, 3, 5, 9].map((v, i) => seal("seller", v, 10 + i)));
    expect(one).toMatchObject({ efficientTrades: 3, trades: 3, pricing: "single_price", surplusAtomic: "0" });
    expect(one.fills.every((f) => f.buyerPaysAtomic === "5" && f.sellerGetsAtomic === "5")).toBe(true);
    // Bids 10, 8, 6, 5; asks 1, 3, 4, 9: k = 3; p0 = (5 + 9) / 2 = 7 is above b3 = 6: trade reduction, 2 trades,
    // buyers pay b3 = 6, sellers get s3 = 4, the clearer keeps 2 * 2 = 4.
    const two = clearBatch([10, 8, 6, 5].map((v, i) => seal("buyer", v, i)), [1, 3, 4, 9].map((v, i) => seal("seller", v, 10 + i)));
    expect(two).toMatchObject({ efficientTrades: 3, trades: 2, pricing: "trade_reduction", surplusAtomic: "4" });
    expect(two.fills.every((f) => f.buyerPaysAtomic === "6" && f.sellerGetsAtomic === "4")).toBe(true);
  });

  it("Nash bargaining: multi-issue terms inside both ranges, maximizing the product of gains", () => {
    const buyer: IssueLimits = { price: { min: 40_000, max: 52_000, prefer: "low", weight: 3 }, netDays: { min: 30, max: 90, prefer: "high", weight: 1 }, sla: { min: 2, max: 3, prefer: "high", weight: 1 } };
    const seller: IssueLimits = { price: { min: 44_000, max: 60_000, prefer: "high", weight: 3 }, netDays: { min: 0, max: 45, prefer: "low", weight: 2 }, sla: { min: 1, max: 3, prefer: "low", weight: 1 } };
    const r = nashTerms(buyer, seller, { step: { price: 100 } });
    expect(r.agreed).toBe(true);
    if (!r.agreed) return;
    for (const [issue, x] of Object.entries(r.terms)) {
      expect(x).toBeGreaterThanOrEqual(Math.max(buyer[issue]!.min, seller[issue]!.min));
      expect(x).toBeLessThanOrEqual(Math.min(buyer[issue]!.max, seller[issue]!.max));
    }
    // No single grid step on any issue raises the Nash product (a local optimum of a concave objective is global).
    const s = (l: IssueLimits, t: Record<string, number>) => {
      let tot = 0;
      let w = 0;
      for (const [i, q] of Object.entries(l)) {
        tot += q.weight * (q.prefer === "high" ? (t[i]! - q.min) / (q.max - q.min) : (q.max - t[i]!) / (q.max - q.min));
        w += q.weight;
      }
      return tot / w;
    };
    const nash = (t: Record<string, number>) => s(buyer, t) * s(seller, t);
    const steps: Record<string, number> = { price: 100, netDays: 1, sla: 1 };
    for (const i of Object.keys(steps)) {
      for (const d of [-1, 1]) {
        const t = { ...r.terms, [i]: r.terms[i]! + d * steps[i]! };
        if (t[i]! < Math.max(buyer[i]!.min, seller[i]!.min) || t[i]! > Math.min(buyer[i]!.max, seller[i]!.max)) continue;
        expect(nash(t)).toBeLessThanOrEqual(nash(r.terms) + 1e-12);
      }
    }
    expect(JSON.stringify(r)).not.toMatch(/min|max|weight|prefer/);
    // The exhaustive search and the exact line search over the finest issue agree; a space too big for both is refused.
    expect(nashTerms(buyer, seller, { step: { price: 100 }, maxGrid: 200 })).toEqual(r);
    expect(nashTerms(buyer, seller, { maxGrid: 200 })).toEqual(nashTerms(buyer, seller));
    expect(nashTerms(buyer, seller, { step: { price: 100 }, maxGrid: 10 })).toEqual({ agreed: false, reason: "too many term combinations to search exactly" });
    expect(nashTerms(buyer, { ...seller, price: { ...seller.price, min: 53_000 } })).toEqual({ agreed: false, reason: "no overlap on price" });
  });

  it("Nash bargaining: the exact line search matches the exhaustive search on 60 random instances", () => {
    const r = seeded("e3:nash");
    const side = (prefer: "high" | "low", lo: number, hi: number) => ({ min: lo, max: hi, prefer, weight: r.int(1, 5) });
    for (let i = 0; i < 60; i++) {
      const p = r.int(1_000, 2_000);
      const a: IssueLimits = { price: side("low", p - r.int(0, 300), p + r.int(50, 400)), days: side("high", r.int(0, 30), r.int(31, 90)), sla: side("high", r.int(0, 1), r.int(2, 3)) };
      const b: IssueLimits = { price: side("high", p - r.int(0, 200), p + r.int(100, 600)), days: side("low", r.int(0, 20), r.int(21, 60)), sla: side("low", 0, r.int(2, 3)) };
      const full = nashTerms(a, b);
      if (!full.agreed) continue;
      const line = nashTerms(a, b, { maxGrid: 500 });
      expect(line.agreed && JSON.stringify(full.terms) === JSON.stringify(line.terms) ? "same" : { full, line }).toBe("same");
    }
  });
});
