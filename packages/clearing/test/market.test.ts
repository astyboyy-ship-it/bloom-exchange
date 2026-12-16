import { describe, expect, it } from "vitest";
import { seeded } from "../../core/src/platform/util.ts";
import { AgentKey } from "../../sdk/src/agent-key.ts";
import { receiptHash, signReceipt, type ReceiptPayload, type RelayReceipt } from "../../sdk/src/relay-protocol.ts";
import { clearBatch, clearPair, sealIntent } from "../src/clear.ts";
import { marketEstimate, pricesFromClearing, pricesFromReceipts } from "../src/market.ts";

const m = (role: "buyer" | "seller", limit: number, vertical = "saas.renewal") => ({ vertical, role, currency: "USD", limitAtomic: String(limit) });
const salt = (i: number) => i.toString(16).padStart(64, "0");

describe("E6: market estimate from cleared prices", () => {
  it("is the median of cleared prices for one vertical and currency, never of limits", () => {
    const r = seeded("e6");
    const log = [];
    const limits: string[] = [];
    for (let i = 0; i < 41; i++) {
      const ask = r.int(100_000, 200_000);
      const bid = ask + r.int(-50_000, 80_000);
      limits.push(String(ask), String(bid));
      log.push(clearPair(sealIntent(m("buyer", bid), salt(2 * i)), sealIntent(m("seller", ask), salt(2 * i + 1))));
    }
    const prices = pricesFromClearing(log);
    const cleared = log.filter((e) => e.outcome === "cleared").map((e) => BigInt(e.priceAtomic!)).sort((a, b) => (a < b ? -1 : 1));
    expect(prices.length).toBe(cleared.length);
    const est = marketEstimate(prices, { vertical: "saas.renewal", currency: "USD" });
    const k = cleared.length;
    const want = k % 2 ? cleared[(k - 1) / 2]! : (cleared[k / 2 - 1]! + cleared[k / 2]!) / 2n;
    expect(est).toEqual({ vertical: "saas.renewal", currency: "USD", deals: k, medianAtomic: want.toString() });
    // The inputs it reads carry no limit at all.
    expect(JSON.stringify(prices)).not.toMatch(/limit|salt|opening/);
  });

  it("gives no estimate below the minimum number of deals, and never mixes verticals or currencies", () => {
    const one = pricesFromClearing([clearPair(sealIntent(m("buyer", 300), salt(1)), sealIntent(m("seller", 100), salt(2)))]);
    expect(marketEstimate(one, { vertical: "saas.renewal", currency: "USD" })).toMatchObject({ deals: 1, medianAtomic: null });
    const mixed = [
      { vertical: "saas.renewal", currency: "USD", priceAtomic: "100" },
      { vertical: "saas.renewal", currency: "USD", priceAtomic: "300" },
      { vertical: "saas.renewal", currency: "USD", priceAtomic: "200" },
      { vertical: "saas.renewal", currency: "EUR", priceAtomic: "999999" },
      { vertical: "gpu.hours", currency: "USD", priceAtomic: "1" },
      { vertical: "saas.renewal", currency: "USD", priceAtomic: "-5" },
    ];
    expect(marketEstimate(mixed, { vertical: "saas.renewal", currency: "USD" })).toMatchObject({ deals: 3, medianAtomic: "200" });
  });

  it("reads batch fills, and only relay receipts that verify (once each)", async () => {
    const batch = clearBatch([10, 8, 6, 2].map((v, i) => sealIntent(m("buyer", v), salt(i))), [1, 3, 5, 9].map((v, i) => sealIntent(m("seller", v), salt(10 + i))));
    expect(pricesFromClearing([batch]).map((p) => p.priceAtomic)).toEqual(["5", "5", "5"]);
    const [b, s] = await Promise.all([AgentKey.generate(), AgentKey.generate()]);
    const make = async (price: number): Promise<ReceiptPayload> => {
      const r: RelayReceipt = { version: "bloom-relay-receipt/1", relay: "https://relay.example", roomId: `r${price}`, intentId: "i", vertical: "saas.renewal", buyer: { pubkey: b.publicKey, mandateCommitment: "a".repeat(64) }, seller: { pubkey: s.publicKey, mandateCommitment: "b".repeat(64) }, terms: {}, priceAtomic: String(price), currency: "USD", rounds: 0, openedAt: "2026-12-01T00:00:00.000Z", acceptedAt: "2026-12-01T00:00:01.000Z", transcriptHead: "c".repeat(64) };
      const hash = await receiptHash(r);
      return { hash, receipt: r, signatures: { buyer: await signReceipt(b, hash), seller: await signReceipt(s, hash) }, clearedAt: r.acceptedAt, revoked: false, ledger: null as never };
    };
    const good = await Promise.all([100, 200, 300].map(make));
    const forged = await make(9_000_000);
    forged.receipt.priceAtomic = "1";
    const prices = await pricesFromReceipts([...good, good[0]!, forged, { ...(await make(5)), revoked: true }]);
    expect(prices.map((p) => p.priceAtomic)).toEqual(["100", "200", "300"]);
    expect(marketEstimate(prices, { vertical: "saas.renewal", currency: "USD" }).medianAtomic).toBe("200");
  });
});
