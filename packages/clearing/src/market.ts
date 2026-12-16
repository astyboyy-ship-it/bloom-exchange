import { verifyRelayReceipt, type ReceiptPayload } from "../../sdk/src/relay-protocol.ts";
import type { BatchResult, ClearingLogEntry } from "./clear.ts";

/**
 * A market estimate for a vertical: the median of cleared deal prices, in the currency's smallest unit.
 *
 * Built only from prices that cleared, never from limits: the inputs are clearing log entries and batch results
 * (which carry no limit by construction) and relay receipts (verified with the SDK's verifyRelayReceipt first; an
 * unverifiable or revoked receipt is left out). Nothing here accepts a mandate opening.
 *
 * Small samples: with fewer than `minDeals` cleared deals (default 3) there is no estimate, because a median of one
 * or two deals is those deals' prices, which their parties did not agree to publish. Currencies are never mixed and
 * no exchange rate is guessed. Opt-in: nothing in the Exchange reads it yet.
 */

export type ClearedPrice = { vertical: string; currency: string; priceAtomic: string };
export type MarketEstimate = { vertical: string; currency: string; deals: number; medianAtomic: string | null; reason?: string };

const ATOMIC = /^(0|[1-9][0-9]{0,29})$/;

/** Cleared prices from the instant clearing log and batch results. Fills in a trade-reduction batch use what buyers paid. */
export function pricesFromClearing(results: (ClearingLogEntry | BatchResult)[]): ClearedPrice[] {
  const out: ClearedPrice[] = [];
  for (const r of results) {
    if (r.kind === "pair" && r.outcome === "cleared" && r.priceAtomic) out.push({ vertical: r.vertical, currency: r.currency, priceAtomic: r.priceAtomic });
    if (r.kind === "batch") for (const f of r.fills) out.push({ vertical: r.vertical, currency: r.currency, priceAtomic: f.buyerPaysAtomic });
  }
  return out;
}

/** Cleared prices from relay receipts that verify (both signatures, hash, not revoked, inclusion proof if given). */
export async function pricesFromReceipts(receipts: ReceiptPayload[]): Promise<ClearedPrice[]> {
  const out: ClearedPrice[] = [];
  const seen = new Set<string>();
  for (const p of receipts) {
    const v = await verifyRelayReceipt({ receipt: p.receipt, signatures: p.signatures ?? {}, hash: p.hash, ledger: p.ledger ?? null, revoked: p.revoked }).catch(() => null);
    if (!v?.valid || seen.has(p.hash)) continue;
    seen.add(p.hash);
    out.push({ vertical: p.receipt.vertical, currency: p.receipt.currency, priceAtomic: p.receipt.priceAtomic });
  }
  return out;
}

/** The median cleared price for one vertical and currency (lower middle, averaged down, for an even count). */
export function marketEstimate(prices: ClearedPrice[], { vertical, currency, minDeals = 3 }: { vertical: string; currency: string; minDeals?: number }): MarketEstimate {
  const xs = prices
    .filter((p) => p.vertical === vertical && p.currency === currency && ATOMIC.test(p.priceAtomic))
    .map((p) => BigInt(p.priceAtomic))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (xs.length < Math.max(1, minDeals)) return { vertical, currency, deals: xs.length, medianAtomic: null, reason: `fewer than ${minDeals} cleared deals` };
  const mid = Math.floor(xs.length / 2);
  const median = xs.length % 2 ? xs[mid]! : (xs[mid - 1]! + xs[mid]!) / 2n;
  return { vertical, currency, deals: xs.length, medianAtomic: median.toString() };
}
