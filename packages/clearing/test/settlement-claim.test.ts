import { describe, expect, it } from "vitest";
import { newSigner, registry, signClaim, verifyClaim, type Claim } from "@bloom-exchange/claim";
import { deterministicApex } from "../../core/src/bloom-bridge.ts";
import { exchangeKeys } from "../../core/src/crypto.ts";
import { provisionEnclave, runEnclave } from "../../core/src/enclave.ts";
import { chainRound } from "../../core/src/negotiation.ts";
import { mintCertificate } from "../../core/src/settlement.ts";
import { sealVault } from "../../core/src/vault.ts";
import type { SettlementCertificate } from "../../core/src/types.ts";
import { verifyCertificate } from "../../sdk/src/verify.ts";
import { BUYER, ITEM, SELLER } from "../../core/test/fixtures.ts";
import { verifyCertificateSync } from "../src/certificate-sync.ts";
import { certificateCandidate, certificateToClaim, settlementChecker, SETTLEMENT_PREDICATE } from "../src/settlement-claim.ts";

const keys = () => [exchangeKeys().jwk];
const checkers = registry(settlementChecker);

async function settledCertificate(): Promise<{ cert: SettlementCertificate; openings: Record<string, unknown> }> {
  const rec = provisionEnclave({ owner: "e1", environment: "sandbox", source: "simulated", origin: "http://localhost:3000", peerName: "buyer", framework: "custom", item: ITEM, preferredRail: "stripe", initiator: SELLER, counterparty: BUYER, message: "", probes: 0 });
  await runEnclave(rec, { apex: deterministicApex });
  expect(rec.state).toBe("completed");
  const cert = rec.certificate!;
  const openings = { [cert.certificateId]: { initiator: { mandate: rec.vault.initiator, salt: rec.vault.salts.initiator }, counterparty: { mandate: rec.vault.counterparty, salt: rec.vault.salts.counterparty } } };
  return { cert, openings };
}

/** A certificate the provider's executive pushed below its own floor: validly signed, but not within the mandate. */
function overrideCertificate() {
  const vault = sealVault("e1-override", SELLER, BUYER, { initiator: "a".repeat(64), counterparty: "b".repeat(64) });
  const terms = { priceUsd: 39_000, netDays: 30, slaTier: "gold" as const };
  const round = chainRound([], "initiator", terms, "Accepted by executive override.", new Date("2026-12-16T10:00:00.000Z"));
  const cert = mintCertificate({ taskId: "xch_override", contextId: "ctx_o", environment: "sandbox", source: "simulated", origin: "http://localhost:3000", peer: { name: "p", framework: "custom" }, item: ITEM, terms, rounds: [round], vault, security: { trustScore: 100, verdict: "clean", threatsNeutralized: 0 }, override: true, preferredRail: "stripe", issuedAt: new Date("2026-12-16T10:00:01.000Z") });
  return { cert, vault };
}

describe("E1: a settlement certificate as a bloom-claim/1 claim", () => {
  it("a good certificate becomes an ADMITTED claim that verifies offline", async () => {
    const { cert } = await settledCertificate();
    const claim = certificateToClaim(cert, newSigner());
    expect(claim.predicate).toBe(SETTLEMENT_PREDICATE);
    expect(claim.verdict).toBe("ADMITTED");
    expect(claim.checker).toEqual({ name: "bloom.exchange.settlement", version: "1.0.0", sha256: settlementChecker.sha256 });
    expect(verifyClaim(claim, { checkers, context: { exchangeKeys: keys() } }).status).toBe("ADMITTED");
  });

  it("the openings, when a verifier holds them, independently confirm the terms sit inside both commitments", async () => {
    const { cert, openings } = await settledCertificate();
    const claim = certificateToClaim(cert, newSigner(), { mandateOpenings: openings as never });
    expect(claim.verdict).toBe("ADMITTED");
    expect(verifyClaim(claim, { checkers, context: { exchangeKeys: keys(), mandateOpenings: openings } }).status).toBe("ADMITTED");
    // A wrong salt does not open the commitment: the re-run holds, so the ADMITTED claim is REJECTED as a mismatch.
    const id = cert.certificateId;
    const bad = { [id]: { ...(openings[id] as object), counterparty: { mandate: BUYER, salt: "f".repeat(64) } } };
    expect(verifyClaim(claim, { checkers, context: { exchangeKeys: keys(), mandateOpenings: bad } }).status).toBe("REJECTED");
  });

  it("a tampered certificate is REJECTED by verifyClaim, however it is re-sealed", async () => {
    const { cert } = await settledCertificate();
    const signer = newSigner();
    const claim = certificateToClaim(cert, signer);
    // 1. Editing the price inside the sealed claim breaks the claim's own hash.
    const edited = structuredClone(claim) as Claim & { inputs: { certificate: SettlementCertificate } };
    edited.inputs.certificate.terms.priceUsd = 1;
    expect(verifyClaim(edited, { checkers, context: { exchangeKeys: keys() } }).status).toBe("REJECTED");
    // 2. Re-sealing the edited claim with a valid signature: the certificate digest no longer matches, the re-run
    //    holds at certificate_valid, and the claim's ADMITTED verdict is REJECTED as a mismatch.
    const tamperedCert = structuredClone(cert);
    tamperedCert.terms.priceUsd = 1;
    const body: Record<string, unknown> = { ...claim, inputs: { certificate: tamperedCert } };
    delete body.hash;
    delete body.signature;
    const resealed = signClaim(body as never, signer);
    const r = verifyClaim(resealed, { checkers, context: { exchangeKeys: keys() } });
    expect(r.status).toBe("REJECTED");
    expect(r.problems.join(" ")).toMatch(/re-run verdict HELD:certificate_valid/);
    // 3. An honest claim about the tampered certificate is HELD at certificate_valid, never admitted.
    expect(certificateToClaim(tamperedCert, signer).verdict).toBe("HELD:certificate_valid");
  });

  it("a certificate settled outside a mandate (executive override) is HELD at within_mandates", () => {
    const { cert, vault } = overrideCertificate();
    expect(cert.compliance.initiator).toBe("executive_override");
    const claim = certificateToClaim(cert, newSigner());
    expect(claim.verdict).toBe("HELD:within_mandates");
    expect(claim.checks).toEqual([
      { id: "certificate_valid", ok: true },
      { id: "binds_certificate", ok: true },
      { id: "within_mandates", ok: false },
    ]);
    expect(verifyClaim(claim, { checkers, context: { exchangeKeys: keys() } }).status).toBe("HELD");
    // The openings show the same thing independently: the price is below the provider's floor.
    const openings = { [cert.certificateId]: { initiator: { mandate: vault.initiator, salt: vault.salts.initiator }, counterparty: { mandate: vault.counterparty, salt: vault.salts.counterparty } } };
    expect(certificateToClaim(cert, newSigner(), { mandateOpenings: openings }).verdict).toBe("HELD:within_mandates");
  });

  it("a forged ADMITTED verdict on an override certificate is REJECTED", () => {
    const { cert } = overrideCertificate();
    const forged = signClaim({ ...certificateCandidate(cert), checker: { name: settlementChecker.name, version: settlementChecker.version, sha256: settlementChecker.sha256 }, checks: [{ id: "certificate_valid", ok: true }, { id: "binds_certificate", ok: true }, { id: "within_mandates", ok: true }], verdict: "ADMITTED", tier: "consistent" }, newSigner());
    expect(verifyClaim(forged, { checkers, context: { exchangeKeys: keys() } }).status).toBe("REJECTED");
  });

  it("a claim checked without the Exchange's keys cannot be admitted (the verifier must name the Exchange it trusts)", async () => {
    const { cert } = await settledCertificate();
    const claim = certificateToClaim(cert, newSigner());
    expect(verifyClaim(claim, { checkers, context: {} }).status).toBe("REJECTED");
    expect(certificateToClaim(cert, newSigner(), { keys: [] }).verdict).toBe("HELD:certificate_valid");
  });

  it("a claim judged by other code (a changed checker hash) is REJECTED", async () => {
    const { cert } = await settledCertificate();
    const claim = certificateToClaim(cert, newSigner());
    const other = registry({ ...settlementChecker, sha256: "0".repeat(64) });
    expect(verifyClaim(claim, { checkers: other, context: { exchangeKeys: keys() } }).problems).toContain("checker hash differs from the registered code");
  });

  it("the synchronous verifier gives exactly the SDK verifier's result on good and tampered certificates", async () => {
    const { cert } = await settledCertificate();
    const { cert: over } = overrideCertificate();
    const variants: [string, (c: SettlementCertificate) => void][] = [
      ["untouched", () => {}],
      ["price", (c) => void (c.terms.priceUsd += 1)],
      ["round message", (c) => void (c.rounds.chain[0]!.message = "edited")],
      ["round count", (c) => void (c.rounds.count += 1)],
      ["certificate id", (c) => void (c.certificateId = "BLOOM-XCH-0000-0000-0000-0000")],
      ["signature kid", (c) => void (c.signature.kid = "nope")],
      ["signature value", (c) => void (c.signature.value = c.signature.value.slice(0, -2) + "AA")],
      ["ap2 proof", (c) => void (c.ap2.paymentMandate.proof.proofValue = "AAAA")],
      ["unknown alg", (c) => void (c.algs = ["Ed25519", "RSA-1024"])],
    ];
    for (const base of [cert, over]) {
      for (const [name, edit] of variants) {
        const c = structuredClone(base);
        edit(c);
        const a = await verifyCertificate(c as never, keys());
        const b = verifyCertificateSync(c, keys());
        expect({ name, ...b }, name).toEqual({ name, ...a });
      }
    }
    expect(verifyCertificateSync({}, keys()).valid).toBe(false);
  });
});
