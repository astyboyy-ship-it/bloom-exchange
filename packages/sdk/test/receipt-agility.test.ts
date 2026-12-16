import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withPrice, type ApiInferenceTerms } from "@bloom-exchange/schemas";
import { newCosigner, runtimeSupports, type Cosigner } from "@bloom-exchange/core/agility";
import {
  AgentKey,
  commitMandate,
  parsePin,
  partySignatureProblems,
  pinsFromFlags,
  pinText,
  receiptDraft,
  receiptHash,
  receiptSigningInputV2,
  RelayTransport,
  signReceipt,
  signReceiptAgile,
  verifyRelayReceipt,
  type AgileReceiptSignature,
  type Pin,
  type Room,
} from "@bloom-exchange/sdk";
import { bootRelay } from "../../../tests/relay-harness.ts";

/**
 * Crypto-agility on relay receipts: each party's signature entry carries its own algorithm list, post-quantum key
 * and cosignature, bound by that party's Ed25519 signature under the v2 message. Bare (v1) signatures verify as
 * before. ML-DSA cases need a runtime that can make ML-DSA keys (Node 24.7+ on OpenSSL 3.5) and are skipped elsewhere.
 */
const PQ = runtimeSupports("ML-DSA-65");

async function draft() {
  const [b, s] = await Promise.all([AgentKey.generate(), AgentKey.generate()]);
  const room = {
    id: "rm_000000000000000000000000",
    relay: "https://relay.example",
    intentId: "in_000000000000000000000000",
    vertical: "compute.gpu",
    status: "ACCEPTED",
    buyer: { pubkey: b.publicKey, mandateCommitment: "1".repeat(64) },
    seller: { pubkey: s.publicKey, mandateCommitment: "2".repeat(64) },
    accepted: { terms: { vertical: "compute.gpu", totalPriceAtomic: "850", currency: "USD" }, priceAtomic: "850", currency: "USD", at: "2026-11-19T12:00:00.000Z", eventHash: "3".repeat(64) },
    rounds: 1,
    openedAt: "2026-11-19T11:59:00.000Z",
  } as unknown as Room;
  const receipt = receiptDraft(room);
  return { b, s, receipt, hash: await receiptHash(receipt) };
}

/** An entry whose Ed25519 signature is genuine over whatever agility fields it names (as a party could make one). */
async function forged(key: AgentKey, hash: string, algs: string[], keys?: string[], cosignatures?: string[]): Promise<AgileReceiptSignature> {
  const agility = keys ? { algs, cosigner_keys: keys } : { algs };
  return { signature: await key.sign(receiptSigningInputV2(hash, agility)), ...agility, ...(cosignatures && { cosignatures }) };
}

describe("relay receipts: per-party crypto-agility", () => {
  it("a receipt signed with bare Ed25519 signatures verifies exactly as before", async () => {
    const { b, s, receipt, hash } = await draft();
    const r = await verifyRelayReceipt({ receipt, hash, signatures: { buyer: await signReceipt(b, hash), seller: await signReceipt(s, hash) } });
    expect(r).toMatchObject({ valid: true, algorithms: { buyer: ["Ed25519"], seller: ["Ed25519"] }, problems: [] });
  });

  it("an agile entry binds its algorithm list: Ed25519-only under v2 verifies, mixed with a bare one", async () => {
    const { b, s, receipt, hash } = await draft();
    const buyer = await signReceiptAgile(b, hash);
    expect(buyer).toEqual({ signature: expect.any(String), algs: ["Ed25519"] });
    expect((await verifyRelayReceipt({ receipt, hash, signatures: { buyer, seller: await signReceipt(s, hash) } })).valid).toBe(true);
    // The v2 signature does not verify as a v1 one, and a v1 one cannot be dressed up as v2.
    expect(await partySignatureProblems(b.publicKey, hash, buyer.signature)).toEqual(["the Ed25519 signature does not verify"]);
    expect(await partySignatureProblems(b.publicKey, hash, { signature: await signReceipt(b, hash), algs: ["Ed25519"] })).toEqual(["the Ed25519 signature does not verify over this receipt and its algorithm list"]);
  });

  it("refuses an unknown algorithm, even under the party's own good Ed25519 signature", async () => {
    const { b, s, receipt, hash } = await draft();
    const buyer = await forged(b, hash, ["Ed25519", "FALCON-512"], ["AAAA"], ["AAAA"]);
    const r = await verifyRelayReceipt({ receipt, hash, signatures: { buyer, seller: await signReceipt(s, hash) } });
    expect(r.valid).toBe(false);
    expect(r.checks.buyerSignature).toBe("fail");
    expect(r.problems.join(" ")).toMatch(/buyer's signature: algs: unknown signature algorithm "FALCON-512"/);
  });

  it("refuses a stripped cosignature, an unknown field, and a second algorithm dropped after signing", async () => {
    const { b, hash } = await draft();
    const listed = await forged(b, hash, ["Ed25519", "ML-DSA-65"], ["AAAA"]); // no cosignatures: stripped
    expect((await partySignatureProblems(b.publicKey, hash, listed)).join(" ")).toMatch(/a stripped cosignature is refused/);
    const withExtra = { ...(await forged(b, hash, ["Ed25519"])), note: "x" };
    expect(await partySignatureProblems(b.publicKey, hash, withExtra)).toEqual(['unknown field "note": refused']);
    const dropped = { ...listed, algs: ["Ed25519"] } as Record<string, unknown>;
    delete dropped.cosigner_keys;
    expect(await partySignatureProblems(b.publicKey, hash, dropped)).toEqual(["the Ed25519 signature does not verify over this receipt and its algorithm list"]);
  });

  it("refuses a pinned party's Ed25519-only signature as a downgrade, bare or agile", async () => {
    const { b, s, receipt, hash } = await draft();
    const pin: Pin = { alg: "ML-DSA-65", publicKey: "AAAA" };
    for (const buyer of [await signReceipt(b, hash), await signReceiptAgile(b, hash)]) {
      const r = await verifyRelayReceipt({ receipt, hash, signatures: { buyer, seller: await signReceipt(s, hash) } }, [], { pins: { buyer: pin } });
      expect(r.valid).toBe(false);
      expect(r.problems.join(" ")).toMatch(/ML-DSA-65 key is pinned, but the signature carries no ML-DSA-65 signature: refused as a downgrade|ML-DSA-65 key is pinned, but the object carries no ML-DSA-65 signature: refused as a downgrade/);
    }
    // A pinned party refuses to sign without its pinned key.
    await expect(signReceiptAgile(b, hash, { pin })).rejects.toThrow(/pinned; refusing to sign/);
  });

  it("parses pins and --trust-pq flags strictly", () => {
    expect(parsePin("ML-DSA-65:AbC_-1")).toEqual({ alg: "ML-DSA-65", publicKey: "AbC_-1" });
    expect(pinText({ alg: "ML-DSA-65", publicKey: "AbC" })).toBe("ML-DSA-65:AbC");
    expect(() => parsePin("FALCON-512:AAAA")).toThrow(/unknown post-quantum algorithm/);
    expect(() => parsePin("Ed25519:AAAA")).toThrow(/unknown post-quantum algorithm/);
    expect(() => parsePin("ML-DSA-65:not base64!")).toThrow(/base64url/);
    expect(pinsFromFlags(["ML-DSA-65:AAAA"], ["kid1"]).get("kid1")).toEqual({ alg: "ML-DSA-65", publicKey: "AAAA" });
    expect(() => pinsFromFlags(["ML-DSA-65:AAAA"], ["kid1", "kid2"])).toThrow(/exactly one trusted key/);
    expect(pinsFromFlags(["kid2=ML-DSA-44:BBBB"], ["kid1", "kid2"]).get("kid2")).toEqual({ alg: "ML-DSA-44", publicKey: "BBBB" });
    expect(() => pinsFromFlags(["kid9=ML-DSA-44:BBBB"], ["kid1", "kid2"])).toThrow(/not a trusted key/);
    expect(() => pinsFromFlags(["ML-DSA-65:AAAA", "ML-DSA-65:BBBB"], ["kid1"])).toThrow(/two --trust-pq pins/);
  });
});

describe.skipIf(!PQ)("relay receipts with a real ML-DSA-65 cosignature (Node 24.7+)", () => {
  let cosigner: Cosigner;
  beforeAll(() => {
    cosigner = newCosigner("ML-DSA-65").cosigner;
  });

  it("a party's ML-DSA-65 cosignature verifies, and passes against its pin", async () => {
    const { b, s, receipt, hash } = await draft();
    const buyer = await signReceiptAgile(b, hash, { cosigner, pin: { alg: cosigner.alg, publicKey: cosigner.publicKey } });
    expect(buyer.algs).toEqual(["Ed25519", "ML-DSA-65"]);
    const signatures = { buyer, seller: await signReceipt(s, hash) };
    const pin = { alg: cosigner.alg, publicKey: cosigner.publicKey };
    expect(await verifyRelayReceipt({ receipt, hash, signatures }, [], { pins: { buyer: pin } })).toMatchObject({ valid: true, algorithms: { buyer: ["Ed25519", "ML-DSA-65"], seller: ["Ed25519"] } });
  });

  it("refuses another ML-DSA key than the pinned one, a stripped cosignature, and a swapped cosignature", async () => {
    const { b, s, receipt, hash } = await draft();
    const buyer = await signReceiptAgile(b, hash, { cosigner });
    const seller = await signReceipt(s, hash);
    const other = newCosigner("ML-DSA-65").cosigner;
    const wrong = await verifyRelayReceipt({ receipt, hash, signatures: { buyer, seller } }, [], { pins: { buyer: { alg: "ML-DSA-65", publicKey: other.publicKey } } });
    expect(wrong.valid).toBe(false);
    expect(wrong.problems.join(" ")).toMatch(/not the ML-DSA-65 key pinned for this signer/);
    const stripped = { ...buyer } as Record<string, unknown>;
    delete stripped.cosignatures;
    expect((await verifyRelayReceipt({ receipt, hash, signatures: { buyer: stripped as unknown as AgileReceiptSignature, seller } })).problems.join(" ")).toMatch(/stripped cosignature is refused/);
    const swapped = { ...buyer, cosignatures: [other.sign(receiptSigningInputV2(hash, { algs: buyer.algs, cosigner_keys: buyer.cosigner_keys }))] };
    expect((await verifyRelayReceipt({ receipt, hash, signatures: { buyer: swapped, seller } })).problems.join(" ")).toMatch(/the ML-DSA-65 signature does not verify/);
  });

  describe("through the relay", () => {
    let relay: Awaited<ReturnType<typeof bootRelay>>;
    beforeAll(async () => {
      relay = await bootRelay();
    });
    afterAll(() => relay.close());

    it("SIGNs and CLEARs with an ML-DSA-65 cosigned entry, stores it, and refuses an unknown algorithm", async () => {
      const spec: ApiInferenceTerms = { vertical: "api.inference", model: "llama-4-70b", maxInputTokens: 128_000, maxOutputTokens: 4_096, latencySlaMs: 800, unitPriceAtomic: "350", currency: "USD" };
      const seller = new RelayTransport({ baseUrl: relay.url, key: await AgentKey.generate() });
      const buyer = new RelayTransport({ baseUrl: relay.url, key: await AgentKey.generate() });
      const intent = await seller.publishIntent({ vertical: "api.inference", role: "seller", capabilityTags: [], spec, ttlSeconds: 3_600 });
      const bm = await commitMandate({ vertical: "api.inference", role: "buyer", currency: "USD", limitAtomic: "400" });
      const sm = await commitMandate({ vertical: "api.inference", role: "seller", currency: "USD", limitAtomic: "200" });
      const { room } = await buyer.openRoom({ intentId: intent.id, terms: withPrice(spec, "300"), mandateCommitment: bm.commitment });
      await seller.sendEvent(room.id, { type: "ACCEPT", mandateCommitment: sm.commitment });
      const { receipt, hash } = await buyer.prepareReceipt(room.id);
      await expect(buyer.sendEvent(room.id, { type: "SIGN", signature: await forged(buyer.key, hash, ["Ed25519", "FALCON-512"], ["AAAA"], ["AAAA"]) })).rejects.toMatchObject({ status: 422, code: "bad_signature" });
      const mine = await signReceiptAgile(buyer.key, hash, { cosigner });
      await buyer.sendEvent(room.id, { type: "SIGN", signature: mine });
      const theirs = await signReceipt(seller.key, hash);
      const out = await seller.sendEvent(room.id, { type: "CLEAR", receipt: receipt as unknown as Record<string, unknown>, signatures: { buyer: mine, seller: theirs } });
      expect(out.room.status).toBe("CLEARED");
      const v = await buyer.verifyReceipt(hash, [], { pins: { buyer: { alg: "ML-DSA-65", publicKey: cosigner.publicKey } } });
      expect(v).toMatchObject({ valid: true, algorithms: { buyer: ["Ed25519", "ML-DSA-65"], seller: ["Ed25519"] } });
      expect(v.payload.signatures.buyer).toEqual(mine);
    });
  });
});
