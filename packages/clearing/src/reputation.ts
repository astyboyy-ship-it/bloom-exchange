import { verifyClaim, type CheckerEntry, type Claim } from "@bloom-exchange/claim";
import { receiptHash, verifyRelayReceipt, type RelayReceipt, type ReceiptPayload } from "../../sdk/src/relay-protocol.ts";
import type { SettlementCertificate } from "../../core/src/types.ts";
import { SETTLEMENT_PREDICATE } from "./settlement-claim.ts";

/**
 * Reputation from signed receipts and claims (opt-in; nothing in the Exchange reads it yet).
 *
 * Every settled deal leaves signed evidence anyone can check offline. This module turns that evidence into a score
 * per identity, counting only what it can verify:
 *   - relay receipts (bloom-relay-receipt/1): both parties' Ed25519 signatures, the canonical hash, not revoked,
 *     and the ledger inclusion proof when supplied, all checked with the SDK's own verifyRelayReceipt;
 *   - settlement claims (deal.within_mandates, E1): ADMITTED by verifyClaim with the caller's checkers and keys.
 *
 * A fact counts toward an identity P only when
 *   1. it verifies (unverifiable evidence is ignored, and said so),
 *   2. its other party is not P (a receipt with yourself on both sides is ignored),
 *   3. someone other than P signed it (self-issued evidence is ignored: a settlement certificate witnesses the
 *      client's conduct, but not the provider's, because the provider's own node signed it),
 *   4. it was not already counted (the same receipt or certificate submitted twice counts once).
 *
 * The score: for each distinct counterparty Q, 1 + log10(1 + witnessed settled value with Q in USD), summed over Q.
 * Each counterparty adds a step; volume with one counterparty only adds its logarithm. So repeating deals, or
 * re-submitting receipts, with one counterparty barely moves it, and rating yourself does not move it at all.
 *
 * Honest limit: identities are keys (receipts) or names the Exchange vouched for (certificates). Nothing here can
 * tell a fresh key from a fresh company, so a party that creates many keys and trades with them can still add one
 * step per fake counterparty. `trustedRelays` (only receipts logged by relays you trust, with an inclusion proof)
 * and `minValueUsd` (a counterparty counts only above a settled-value floor) raise the price of that; weighting
 * counterparties by their own reputation is the next step. Values in currencies without a known USD value count as
 * a counterparty with no value; no exchange rate is guessed.
 */

export type ReputationOptions = {
  /** For settlement claims: the checker registry and context (exchangeKeys) to verify them with. */
  checkers?: Map<string, CheckerEntry>;
  context?: Record<string, unknown>;
  /** For settlement claims: only these claim issuers. */
  trustedIssuers?: string[];
  /** For relay receipts: only these relays, and only with a passing ledger inclusion proof. */
  trustedRelays?: string[];
  /** A counterparty counts only if the witnessed value settled with it reaches this many USD. Default 0. */
  minValueUsd?: number;
  /** USD for an amount in a currency's smallest unit, or null when unknown. Default: USD cents, USDC 10^-6. */
  valueUsd?: (currency: string, atomic: string) => number | null;
};

export type ReputationScore = { identity: string; score: number; counterparties: number; witnessedValueUsd: number; facts: number };
export type IgnoredReason = "unverifiable" | "self_counterparty" | "self_issued" | "duplicate" | "untrusted_witness" | "below_min_value";
export type ReputationReport = { scores: Map<string, ReputationScore>; ignored: Record<IgnoredReason, number> };

type Fact = { id: string; parties: [string, string]; signers: string[]; valueUsd: number | null };

export const defaultValueUsd = (currency: string, atomic: string): number | null => {
  if (!/^(0|[1-9][0-9]{0,29})$/.test(atomic)) return null;
  const n = Number(atomic);
  if (currency === "USD") return n / 100;
  if (currency === "USDC") return n / 1_000_000;
  return null;
};

/** Identities a settlement certificate names, scoped by the Exchange key that signed it. */
export const providerIdentity = (cert: Pick<SettlementCertificate, "signature">) => `xch:${cert.signature.kid}:provider`;
export const clientIdentity = (cert: Pick<SettlementCertificate, "signature" | "parties">) => `xch:${cert.signature.kid}:client:${cert.parties.counterparty.agent}`;

async function receiptFacts(receipts: ReceiptPayload[], o: ReputationOptions, ignore: (r: IgnoredReason) => void): Promise<Fact[]> {
  const out: Fact[] = [];
  for (const p of receipts) {
    const r = p?.receipt as RelayReceipt | undefined;
    if (o.trustedRelays && (!r || !o.trustedRelays.includes(r.relay) || !p.ledger)) {
      ignore("untrusted_witness");
      continue;
    }
    const v = await verifyRelayReceipt({ receipt: r!, signatures: p.signatures ?? {}, hash: p.hash, ledger: p.ledger ?? null, revoked: p.revoked }).catch(() => null);
    if (!v?.valid) {
      ignore("unverifiable");
      continue;
    }
    out.push({ id: `receipt:${await receiptHash(r!)}`, parties: [r!.buyer.pubkey, r!.seller.pubkey], signers: [r!.buyer.pubkey, r!.seller.pubkey], valueUsd: (o.valueUsd ?? defaultValueUsd)(r!.currency, r!.priceAtomic) });
  }
  return out;
}

function claimFacts(claims: unknown[], o: ReputationOptions, ignore: (r: IgnoredReason) => void): Fact[] {
  const out: Fact[] = [];
  for (const c of claims) {
    const claim = c as Claim;
    if (claim?.predicate !== SETTLEMENT_PREDICATE || !o.checkers || verifyClaim(claim, { checkers: o.checkers, context: o.context ?? {}, trustedIssuers: o.trustedIssuers }).status !== "ADMITTED") {
      ignore("unverifiable");
      continue;
    }
    const cert = (claim.inputs as { certificate: SettlementCertificate }).certificate;
    // The certificate is signed by the provider's own Exchange node: it witnesses the client, not the provider.
    const provider = providerIdentity(cert);
    out.push({ id: `certificate:${cert.digest}`, parties: [provider, clientIdentity(cert)], signers: [provider], valueUsd: Number.isFinite(cert.terms.priceUsd) ? cert.terms.priceUsd : null });
  }
  return out;
}

export async function reputation(evidence: { receipts?: ReceiptPayload[]; claims?: unknown[] }, o: ReputationOptions = {}): Promise<ReputationReport> {
  const ignored: Record<IgnoredReason, number> = { unverifiable: 0, self_counterparty: 0, self_issued: 0, duplicate: 0, untrusted_witness: 0, below_min_value: 0 };
  const ignore = (r: IgnoredReason) => void ignored[r]++;
  const facts = [...(await receiptFacts(evidence.receipts ?? [], o, ignore)), ...claimFacts(evidence.claims ?? [], o, ignore)];

  const seen = new Set<string>();
  // identity -> counterparty -> { value, facts }
  const ledger = new Map<string, Map<string, { value: number; facts: number }>>();
  for (const f of facts) {
    if (seen.has(f.id)) {
      ignore("duplicate");
      continue;
    }
    seen.add(f.id);
    const [a, b] = f.parties;
    if (a === b) {
      ignore("self_counterparty");
      continue;
    }
    for (const [p, q] of [[a, b], [b, a]] as const) {
      if (!f.signers.some((s) => s !== p)) {
        ignore("self_issued");
        continue;
      }
      const row = ledger.get(p) ?? new Map();
      const cell = row.get(q) ?? { value: 0, facts: 0 };
      cell.value += f.valueUsd ?? 0;
      cell.facts++;
      row.set(q, cell);
      ledger.set(p, row);
    }
  }

  const scores = new Map<string, ReputationScore>();
  for (const [identity, row] of ledger) {
    let score = 0;
    let counterparties = 0;
    let value = 0;
    let n = 0;
    for (const cell of row.values()) {
      if (cell.value < (o.minValueUsd ?? 0)) {
        ignore("below_min_value");
        continue;
      }
      counterparties++;
      value += cell.value;
      n += cell.facts;
      score += 1 + Math.log10(1 + cell.value);
    }
    scores.set(identity, { identity, score: Math.round(score * 1000) / 1000, counterparties, witnessedValueUsd: Math.round(value * 100) / 100, facts: n });
  }
  return { scores, ignored };
}
