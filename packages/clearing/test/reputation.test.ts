import { describe, expect, it } from "vitest";
import { newSigner, registry } from "@bloom-exchange/claim";
import { deterministicApex } from "../../core/src/bloom-bridge.ts";
import { exchangeKeys } from "../../core/src/crypto.ts";
import { provisionEnclave, runEnclave } from "../../core/src/enclave.ts";
import { chainRound } from "../../core/src/negotiation.ts";
import { mintCertificate } from "../../core/src/settlement.ts";
import { sealVault } from "../../core/src/vault.ts";
import { AgentKey } from "../../sdk/src/agent-key.ts";
import { inclusionProof, merkleRoot } from "../../sdk/src/merkle.ts";
import { receiptHash, signReceipt, type ReceiptPayload, type RelayReceipt } from "../../sdk/src/relay-protocol.ts";
import { BUYER, ITEM, SELLER } from "../../core/test/fixtures.ts";
import { clientIdentity, providerIdentity, reputation } from "../src/reputation.ts";
import { certificateToClaim, settlementChecker } from "../src/settlement-claim.ts";

let n = 0;
async function receipt(buyer: AgentKey, seller: AgentKey, cents: number, o: { relay?: string; currency?: string } = {}): Promise<ReceiptPayload> {
  n++;
  const r: RelayReceipt = {
    version: "bloom-relay-receipt/1",
    relay: o.relay ?? "https://relay.example",
    roomId: `room_${n}`,
    intentId: `int_${n}`,
    vertical: "saas.renewal",
    buyer: { pubkey: buyer.publicKey, mandateCommitment: "a".repeat(64) },
    seller: { pubkey: seller.publicKey, mandateCommitment: "b".repeat(64) },
    terms: { totalPriceAtomic: String(cents), currency: o.currency ?? "USD" },
    priceAtomic: String(cents),
    currency: o.currency ?? "USD",
    rounds: 1,
    openedAt: "2026-12-01T00:00:00.000Z",
    acceptedAt: "2026-12-01T00:01:00.000Z",
    transcriptHead: "c".repeat(64),
  };
  const hash = await receiptHash(r);
  return { hash, receipt: r, signatures: { buyer: await signReceipt(buyer, hash), seller: await signReceipt(seller, hash) }, clearedAt: r.acceptedAt, revoked: false, ledger: { leafIndex: 0, treeSize: 1, root: await merkleRoot([hash]), proof: await inclusionProof([hash], 0) } };
}

describe("E5: reputation from signed receipts and claims", () => {
  it("scores distinct counterparties and witnessed settled value, for both signers of a receipt", async () => {
    const [me, a, b] = await Promise.all([AgentKey.generate(), AgentKey.generate(), AgentKey.generate()]);
    const { scores, ignored } = await reputation({ receipts: [await receipt(me, a, 99_900), await receipt(b, me, 900)] });
    const mine = scores.get(me.publicKey)!;
    expect(mine).toMatchObject({ counterparties: 2, witnessedValueUsd: 1008, facts: 2 });
    expect(mine.score).toBeCloseTo(2 + Math.log10(1 + 999) + Math.log10(1 + 9), 3);
    expect(scores.get(a.publicKey)!.counterparties).toBe(1);
    expect(Object.values(ignored).every((x) => x === 0)).toBe(true);
  });

  it("cannot be raised by one party rating itself many times", async () => {
    const [me, honest] = await Promise.all([AgentKey.generate(), AgentKey.generate()]);
    const base = await receipt(me, honest, 50_000);
    const before = (await reputation({ receipts: [base] })).scores.get(me.publicKey)!.score;
    // 1. Fifty receipts with itself on both sides of the deal.
    const selfDeals = await Promise.all(Array.from({ length: 50 }, () => receipt(me, me, 1_000_000)));
    // 2. The same honest receipt submitted fifty more times.
    const replays = Array.from({ length: 50 }, () => structuredClone(base));
    const after = await reputation({ receipts: [base, ...selfDeals, ...replays] });
    expect(after.scores.get(me.publicKey)!.score).toBe(before);
    expect(after.ignored).toMatchObject({ self_counterparty: 50, duplicate: 50 });
  });

  it("many deals with one counterparty count as one counterparty: volume only adds its logarithm", async () => {
    const [me, friend] = await Promise.all([AgentKey.generate(), AgentKey.generate()]);
    const many = await Promise.all(Array.from({ length: 40 }, () => receipt(me, friend, 10_000)));
    const s = (await reputation({ receipts: many })).scores.get(me.publicKey)!;
    expect(s.counterparties).toBe(1);
    expect(s.facts).toBe(40);
    expect(s.score).toBeCloseTo(1 + Math.log10(1 + 4000), 3);
    expect(s.score).toBeLessThan(5);
  });

  it("ignores receipts that do not verify: an edited price, a missing signature, a revoked receipt", async () => {
    const [me, a] = await Promise.all([AgentKey.generate(), AgentKey.generate()]);
    const edited = await receipt(me, a, 100);
    edited.receipt.priceAtomic = "100000000";
    const unsigned = await receipt(me, a, 100);
    unsigned.signatures = { buyer: unsigned.signatures.buyer, seller: "" };
    const revoked = { ...(await receipt(me, a, 100)), revoked: true };
    const r = await reputation({ receipts: [edited, unsigned, revoked] });
    expect(r.scores.size).toBe(0);
    expect(r.ignored.unverifiable).toBe(3);
  });

  it("trusted relays and a value floor raise the price of fake counterparties", async () => {
    const me = await AgentKey.generate();
    const real = await receipt(me, await AgentKey.generate(), 2_500_000);
    const sybils = await Promise.all(Array.from({ length: 20 }, async () => receipt(me, await AgentKey.generate(), 100, { relay: "https://my-own-relay.example" })));
    const open = (await reputation({ receipts: [real, ...sybils] })).scores.get(me.publicKey)!;
    expect(open.counterparties).toBe(21);
    const trusted = await reputation({ receipts: [real, ...sybils] }, { trustedRelays: ["https://relay.example"] });
    expect(trusted.scores.get(me.publicKey)!.counterparties).toBe(1);
    expect(trusted.ignored.untrusted_witness).toBe(20);
    const floored = await reputation({ receipts: [real, ...sybils] }, { minValueUsd: 100 });
    expect(floored.scores.get(me.publicKey)!.counterparties).toBe(1);
  });

  it("a currency with no known USD value still counts as a counterparty, with no value (no exchange rate guessed)", async () => {
    const [me, a] = await Promise.all([AgentKey.generate(), AgentKey.generate()]);
    const s = (await reputation({ receipts: [await receipt(me, a, 500_000, { currency: "EUR" })] })).scores.get(me.publicKey)!;
    expect(s).toMatchObject({ counterparties: 1, witnessedValueUsd: 0, score: 1 });
  });

  it("a settlement certificate witnesses the client, never the provider whose own node signed it; held claims count for no one", async () => {
    const rec = provisionEnclave({ owner: "e5", environment: "sandbox", source: "simulated", origin: "http://localhost:3000", peerName: "acme-buyer", framework: "custom", item: ITEM, preferredRail: "stripe", initiator: SELLER, counterparty: BUYER, message: "", probes: 0 });
    await runEnclave(rec, { apex: deterministicApex });
    const cert = rec.certificate!;
    const claim = certificateToClaim(cert, newSigner());
    const opts = { checkers: registry(settlementChecker), context: { exchangeKeys: [exchangeKeys().jwk] } };
    const r = await reputation({ claims: [claim, claim] }, opts);
    expect(r.scores.get(clientIdentity(cert))).toMatchObject({ counterparties: 1, witnessedValueUsd: cert.terms.priceUsd });
    expect(r.scores.has(providerIdentity(cert))).toBe(false);
    expect(r.ignored).toMatchObject({ self_issued: 1, duplicate: 1 });
    // An executive-override certificate's claim is HELD: not admitted, so it counts for no one.
    const vault = sealVault("e5", SELLER, BUYER, { initiator: "a".repeat(64), counterparty: "b".repeat(64) });
    const terms = { priceUsd: 39_000, netDays: 30, slaTier: "gold" as const };
    const over = mintCertificate({ taskId: "xch_e5", contextId: "c", environment: "sandbox", source: "simulated", origin: "http://localhost:3000", peer: { name: "p", framework: "custom" }, item: ITEM, terms, rounds: [chainRound([], "initiator", terms, "override", new Date())], vault, security: { trustScore: 100, verdict: "clean", threatsNeutralized: 0 }, override: true, preferredRail: "stripe", issuedAt: new Date() });
    const held = await reputation({ claims: [certificateToClaim(over, newSigner())] }, opts);
    expect(held.scores.size).toBe(0);
    expect(held.ignored.unverifiable).toBe(1);
    // Without a checker registry, nothing a claim says is believed.
    expect((await reputation({ claims: [claim] })).ignored.unverifiable).toBe(1);
  });
});
