import { randomBytes } from "node:crypto";
import { canonicalize, sha256Hex } from "@bloom-exchange/claim";
import type { Mandate, MandateOpening } from "../../sdk/src/mandate.ts";

/**
 * Instant clearing of sealed intents. When two sealed price limits overlap, the deal clears at once by a fixed,
 * published rule; when they do not, nothing clears and the pair falls back to today's negotiation room. No model
 * is involved: the clearing is arithmetic on integers (atomic units, like every price on the relay).
 *
 * Sealed intents are the relay's own sealed mandates: commitment = SHA-256 of the canonical JSON of
 * { domain: "bloom-mandate/1", mandate, salt }, byte for byte the SDK's commitMandate, so a clearing result names
 * the same commitments the two agents later sign into their relay receipt.
 *
 * Privacy, plainly:
 * - The log and the result carry commitments, the rule, the outcome and the cleared price. Never a limit.
 * - The even split clears only when the overlap leaves room for a price strictly inside both limits (bid - ask of
 *   at least 2 units). A touching overlap would have to clear AT someone's private number, so it falls back to
 *   the room instead ("overlap_too_thin").
 * - The even split is the plan's published rule, and it has a cost: each party knows its own limit, so from the
 *   midpoint it can compute the other party's limit exactly (other = 2 * price - own). `rule: "random-in-overlap"`
 *   avoids that: the price is drawn uniformly strictly inside the overlap from both parties' salts, so neither
 *   party controls it alone and each learns only that the other's limit lies beyond the price.
 * - v1 trust model: the clearer must see both openings to compare them, so it is a trusted party, as a
 *   clearinghouse is. A hardware-attested clearer, then a two-party secure comparison (the "millionaires' problem"
 *   has known protocols), remove that later. Nothing here claims more.
 */

export const MANDATE_DOMAIN = "bloom-mandate/1";
const ATOMIC = /^(0|[1-9][0-9]{0,29})$/;
const SALT = /^[0-9a-f]{64}$/;

export type PairRule = "even-split" | "random-in-overlap";
export type ClearingOutcome = "cleared" | "no_overlap" | "overlap_too_thin" | "opening_mismatch" | "incompatible";

/** One public log line. Built field by field; there is no member a limit could ride in. */
export type ClearingLogEntry = {
  kind: "pair";
  vertical: string;
  currency: string;
  buyerCommitment: string;
  sellerCommitment: string;
  rule: PairRule;
  outcome: ClearingOutcome;
  /** Only when cleared: the price both sides settle at, in atomic units. */
  priceAtomic: string | null;
  /** How many clearing steps it took: always 1 (cleared or not, the decision is immediate). */
  steps: 1;
  /** What happens next when it did not clear: today's room, inside both mandates. */
  next: "settle" | "negotiation_room" | "refused";
};

export function commitmentOf(opening: MandateOpening): string {
  return sha256Hex(canonicalize({ domain: MANDATE_DOMAIN, mandate: opening.mandate, salt: opening.salt }));
}

/** Seals a limit: the commitment to publish and the opening to keep. Same shape and hash as the SDK's commitMandate. */
export function sealIntent(mandate: Mandate, salt = randomBytes(32).toString("hex")): { commitment: string; opening: MandateOpening } {
  if (!ATOMIC.test(mandate.limitAtomic)) throw new Error("sealIntent: limitAtomic must be an atomic amount");
  if (!SALT.test(salt)) throw new Error("sealIntent: salt must be 32 bytes of lowercase hex");
  const opening = { mandate: { vertical: mandate.vertical, role: mandate.role, currency: mandate.currency, limitAtomic: mandate.limitAtomic }, salt };
  return { commitment: commitmentOf(opening), opening };
}

const opens = (o: MandateOpening, commitment: string) => {
  try {
    return ATOMIC.test(o.mandate.limitAtomic) && SALT.test(o.salt) && commitmentOf(o) === commitment;
  } catch {
    return false;
  }
};

/** Whether two sealed limits overlap (buyer's highest at or above seller's lowest, same vertical and currency). */
export function overlaps(buyer: Mandate, seller: Mandate): boolean {
  return buyer.role === "buyer" && seller.role === "seller" && buyer.vertical === seller.vertical && buyer.currency === seller.currency && BigInt(buyer.limitAtomic) >= BigInt(seller.limitAtomic);
}

/** A uniform draw strictly inside (ask, bid), keyed by both salts: neither party can steer it alone. */
function jointDraw(ask: bigint, bid: bigint, buyerSalt: string, sellerSalt: string): bigint {
  const width = bid - ask - 1n; // the prices strictly between ask and bid
  const seed = BigInt(`0x${sha256Hex(`bloom-clear/random-in-overlap|${buyerSalt}|${sellerSalt}`)}`);
  return ask + 1n + (seed % width);
}

/**
 * Clears one buyer against one seller in a single step. The openings are checked against the published
 * commitments first; a mismatch refuses the pair (somebody changed their limit after sealing).
 */
export function clearPair(
  buyer: { commitment: string; opening: MandateOpening },
  seller: { commitment: string; opening: MandateOpening },
  rule: PairRule = "even-split",
): ClearingLogEntry {
  const b = buyer.opening.mandate;
  const s = seller.opening.mandate;
  const base = { kind: "pair" as const, vertical: String(s.vertical), currency: String(s.currency), buyerCommitment: buyer.commitment, sellerCommitment: seller.commitment, rule, steps: 1 as const };
  if (!opens(buyer.opening, buyer.commitment) || !opens(seller.opening, seller.commitment)) return { ...base, outcome: "opening_mismatch", priceAtomic: null, next: "refused" };
  if (b.role !== "buyer" || s.role !== "seller" || b.vertical !== s.vertical || b.currency !== s.currency) return { ...base, outcome: "incompatible", priceAtomic: null, next: "refused" };
  const bid = BigInt(b.limitAtomic);
  const ask = BigInt(s.limitAtomic);
  if (bid < ask) return { ...base, outcome: "no_overlap", priceAtomic: null, next: "negotiation_room" };
  if (bid - ask < 2n) return { ...base, outcome: "overlap_too_thin", priceAtomic: null, next: "negotiation_room" };
  // Even split: the midpoint, rounded toward the seller; with a gap of at least 2 it is strictly inside both limits.
  const price = rule === "even-split" ? ask + (bid - ask) / 2n : jointDraw(ask, bid, buyer.opening.salt, seller.opening.salt);
  return { ...base, outcome: "cleared", priceAtomic: price.toString(), next: "settle" };
}

// ---------------------------------------------------------------------------------------------------------------
// Batch: McAfee's trade-reduction double auction
// ---------------------------------------------------------------------------------------------------------------

export type BatchFill = { buyerCommitment: string; sellerCommitment: string; buyerPaysAtomic: string; sellerGetsAtomic: string };
export type BatchResult = {
  kind: "batch";
  vertical: string;
  currency: string;
  rule: "mcafee-1992";
  /** k: the most trades any price could support; trades is k or k - 1 (the trade reduction). */
  efficientTrades: number;
  trades: number;
  /** "single_price" when everyone trades at p0, "trade_reduction" when the k-th pair is dropped. */
  pricing: "single_price" | "trade_reduction" | "none";
  fills: BatchFill[];
  /** What the clearer keeps under trade reduction: (buyer price - seller price) * trades, never negative. */
  surplusAtomic: string;
  refused: string[];
};

type Sealed = { commitment: string; opening: MandateOpening };

/**
 * McAfee's double auction (R. P. McAfee, "A dominant strategy double auction", Journal of Economic Theory 56(2),
 * 1992, pp. 434-450). Sort bids b(1) >= b(2) >= ... and asks s(1) <= s(2) <= ...; k is the largest index with
 * b(k) >= s(k). Candidate price p0 = (b(k+1) + s(k+1)) / 2. If s(k) <= p0 <= b(k), the k best pairs all trade at
 * p0. Otherwise the k-th pair is dropped: the other k - 1 buyers pay b(k) and the k - 1 sellers receive s(k).
 *
 * Why this rule: reporting your true limit is a dominant strategy for every participant (no price you pay or
 * receive depends on your own report while you trade), every trade is individually rational, and the clearer
 * never pays in (budget balanced or a small surplus). The cost is at most one lost trade, the least valuable one.
 *
 * Privacy, plainly: under trade reduction the prices ARE the dropped k-th buyer's and seller's limits, and p0 is a
 * function of the (k+1)-th pair's. That is what makes the rule truthful. The log names no one as their source and
 * no trading participant's own limit ever appears, but the limits of those excluded marginal participants are
 * disclosed through the price. Ties are broken by commitment, never by arrival order.
 */
export function clearBatch(buyers: Sealed[], sellers: Sealed[]): BatchResult {
  const refused: string[] = [];
  const valid = (x: Sealed, role: "buyer" | "seller") => {
    const ok = opens(x.opening, x.commitment) && x.opening.mandate.role === role;
    if (!ok) refused.push(x.commitment);
    return ok;
  };
  const bs = buyers.filter((x) => valid(x, "buyer"));
  const ss = sellers.filter((x) => valid(x, "seller"));
  const head = bs[0]?.opening.mandate ?? ss[0]?.opening.mandate;
  const vertical = String(head?.vertical ?? "");
  const currency = String(head?.currency ?? "");
  // One market per batch: anything in another vertical or currency is refused, not silently converted.
  const same = (x: Sealed) => {
    const ok = x.opening.mandate.vertical === vertical && x.opening.mandate.currency === currency;
    if (!ok) refused.push(x.commitment);
    return ok;
  };
  const tie = (a: Sealed, b: Sealed) => (a.commitment < b.commitment ? -1 : a.commitment > b.commitment ? 1 : 0);
  const lim = (x: Sealed) => BigInt(x.opening.mandate.limitAtomic);
  const B = bs.filter(same).sort((x, y) => (lim(y) > lim(x) ? 1 : lim(y) < lim(x) ? -1 : tie(x, y)));
  const S = ss.filter(same).sort((x, y) => (lim(x) > lim(y) ? 1 : lim(x) < lim(y) ? -1 : tie(x, y)));

  let k = 0;
  while (k < B.length && k < S.length && lim(B[k]!) >= lim(S[k]!)) k++;
  const result = (pricing: BatchResult["pricing"], trades: number, pay: bigint, get: bigint): BatchResult => ({
    kind: "batch",
    vertical,
    currency,
    rule: "mcafee-1992",
    efficientTrades: k,
    trades,
    pricing,
    fills: Array.from({ length: trades }, (_, i) => ({ buyerCommitment: B[i]!.commitment, sellerCommitment: S[i]!.commitment, buyerPaysAtomic: pay.toString(), sellerGetsAtomic: get.toString() })),
    surplusAtomic: ((pay - get) * BigInt(trades)).toString(),
    refused,
  });
  if (k === 0) return result("none", 0, 0n, 0n);
  const bk = lim(B[k - 1]!);
  const sk = lim(S[k - 1]!);
  if (k < B.length && k < S.length) {
    const p0 = (lim(B[k]!) + lim(S[k]!)) / 2n; // rounded down: integers only
    if (sk <= p0 && p0 <= bk) return result("single_price", k, p0, p0);
  }
  return k - 1 === 0 ? result("none", 0, 0n, 0n) : result("trade_reduction", k - 1, bk, sk);
}

// ---------------------------------------------------------------------------------------------------------------
// Multi-issue terms: the Nash bargaining point inside both ranges
// ---------------------------------------------------------------------------------------------------------------

/** One side's private range and preference on one issue (price, net days, SLA rank, term months, ...). */
export type IssueRange = { min: number; max: number; prefer: "high" | "low"; weight: number };
export type IssueLimits = Record<string, IssueRange>;
export type NashResult = { agreed: true; terms: Record<string, number> } | { agreed: false; reason: string };

/** A side's score in [0, 1]: 0 at its worst acceptable point (its disagreement point), 1 at its best. */
function score(limits: IssueLimits, terms: Record<string, number>): number {
  let total = 0;
  let weights = 0;
  for (const [issue, r] of Object.entries(limits)) {
    const span = r.max - r.min;
    const x = terms[issue]!;
    const s = span === 0 ? 1 : r.prefer === "high" ? (x - r.min) / span : (r.max - x) / span;
    total += r.weight * s;
    weights += r.weight;
  }
  return weights > 0 ? total / weights : 0;
}

/**
 * The Nash bargaining solution (J. Nash, "The Bargaining Problem", Econometrica 18(2), 1950): of all terms inside
 * BOTH sides' ranges, the one maximizing the product of the two sides' gains over their disagreement points (each
 * side's worst acceptable terms, score 0). Scores are weighted, linear per issue and normalized to each side's own
 * range. Issues take integer values in steps of `step` (1 by default). The search is exact: every grid point when
 * the grid has at most `maxGrid` points; otherwise every combination of the other issues (at most `maxGrid`) with
 * the finest issue solved exactly, because along one issue the Nash product is a quadratic whose maximum on the
 * grid sits at the grid points around its vertex or at an end. Too large even for that: refused, never
 * approximated. Ties go to the first point in search order, so the result is the same on every machine. Returns
 * only the terms: no range, weight or score.
 */
export function nashTerms(a: IssueLimits, b: IssueLimits, { step = {} as Record<string, number>, maxGrid = 200_000 } = {}): NashResult {
  const issues = Object.keys(a).sort();
  if (issues.length === 0 || issues.join() !== Object.keys(b).sort().join()) return { agreed: false, reason: "the two sides must score the same issues" };
  const grids: number[][] = [];
  for (const i of issues) {
    const ra = a[i]!;
    const rb = b[i]!;
    for (const r of [ra, rb]) if (!(Number.isFinite(r.min) && Number.isFinite(r.max) && r.min <= r.max && r.weight >= 0)) return { agreed: false, reason: `malformed range on ${i}` };
    const lo = Math.max(ra.min, rb.min);
    const hi = Math.min(ra.max, rb.max);
    if (lo > hi) return { agreed: false, reason: `no overlap on ${i}` };
    const d = step[i] ?? 1;
    if (!(d > 0) || (hi - lo) / d > 10_000_000) return { agreed: false, reason: `step too small on ${i}` };
    const first = Math.ceil(lo / d) * d;
    const g: number[] = [];
    for (let x = first; x <= hi; x += d) g.push(x);
    if (g.length === 0) return { agreed: false, reason: `no grid point inside both ranges on ${i}` };
    grids.push(g);
  }
  const product = (t: Record<string, number>) => score(a, t) * score(b, t);
  const termsOf = (idx: number[]) => Object.fromEntries(issues.map((i, n) => [i, grids[n]![idx[n]!]!]));
  const size = grids.reduce((n, g) => n * g.length, 1);
  // The issue solved exactly when the full grid is too big: the one with the most grid points.
  const line = size <= maxGrid ? -1 : grids.reduce((best, g, j) => (g.length > grids[best]!.length ? j : best), 0);
  const others = grids.reduce((n, g, j) => (j === line ? n : n * g.length), 1);
  if (others > maxGrid) return { agreed: false, reason: "too many term combinations to search exactly" };
  /** Grid indices on the line issue worth evaluating: both ends and the points around the quadratic's vertex. */
  const lineCandidates = (idx: number[]): number[] => {
    const g = grids[line]!;
    const n = g.length;
    if (n <= 3) return [...Array(n).keys()];
    const at = (k: number) => {
      const t = termsOf(Object.assign([...idx], { [line]: k }));
      return [score(a, t), score(b, t)] as const;
    };
    const [a0, b0] = at(0);
    const [a1, b1] = at(n - 1);
    // Scores are affine in the grid index k: sa(k) = a0 + da k, sb(k) = b0 + db k; the product's vertex is at
    // k* = -(a0 db + b0 da) / (2 da db) when it is a downward parabola (da db < 0).
    const da = (a1 - a0) / (n - 1);
    const db = (b1 - b0) / (n - 1);
    const out = new Set([0, n - 1]);
    if (da * db < 0) {
      const k = -(a0 * db + b0 * da) / (2 * da * db);
      for (const c of [Math.floor(k) - 1, Math.floor(k), Math.ceil(k), Math.ceil(k) + 1]) if (c >= 0 && c < n) out.add(c);
    }
    return [...out].sort((x, y) => x - y);
  };
  let best: number[] | null = null;
  let bestValue = -Infinity;
  const consider = (idx: number[]) => {
    const v = product(termsOf(idx));
    if (v > bestValue + 1e-12) {
      bestValue = v;
      best = [...idx];
    }
  };
  const radix = grids.map((g, j) => (j === line ? 1 : g.length));
  const total = line === -1 ? size : others;
  const idx = grids.map(() => 0);
  for (let n = 0; n < total; n++) {
    let rem = n;
    for (let j = grids.length - 1; j >= 0; j--) {
      idx[j] = rem % radix[j]!;
      rem = Math.floor(rem / radix[j]!);
    }
    if (line === -1) consider(idx);
    else for (const k of lineCandidates(idx)) consider(Object.assign([...idx], { [line]: k }));
  }
  return { agreed: true, terms: termsOf(best!) };
}
