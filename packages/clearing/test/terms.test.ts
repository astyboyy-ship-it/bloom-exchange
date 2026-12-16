import { describe, expect, it } from "vitest";
import { judge, newSigner, registry, sha256Hex, signClaim, type CheckerEntry, type Claim } from "@bloom-exchange/claim";
import { deterministicApex } from "../../core/src/bloom-bridge.ts";
import { provisionEnclave, retryClaimsMissing, runEnclave, type RunDeps } from "../../core/src/enclave.ts";
import { CounterpartyMandateSchema, type ClaimRequirement, type CounterpartyMandate } from "../../core/src/types.ts";
import { BUYER, ITEM, SELLER } from "../../core/test/fixtures.ts";
import { claimsGate, dealMayClose, type ClaimSource } from "../src/terms.ts";

// Synthetic fixture checkers, standing in for Bloom Ledger's deadline derivation and Bloom Gate's attestation
// checker (both live in other repos). Pure and offline, like any registered checker.
const DAY = 86_400_000;
const noticeRun: CheckerEntry["run"] = (claim) => {
  const i = (claim.inputs ?? {}) as { expiration_date?: string; notice_days?: number };
  const derived = typeof i.expiration_date === "string" && Number.isInteger(i.notice_days) ? new Date(Date.parse(`${i.expiration_date}T00:00:00.000Z`) - (i.notice_days as number) * DAY).toISOString().slice(0, 10) : null;
  return { checks: [{ id: "derivation_replays", ok: derived !== null && claim.value === derived }] };
};
const noticeChecker: CheckerEntry = { name: "fixture.notice-deadline", version: "1", sha256: sha256Hex(noticeRun.toString()), predicates: ["contract.notice_deadline"], run: noticeRun };
const gateRun: CheckerEntry["run"] = (claim) => {
  const i = (claim.inputs ?? {}) as { status?: string };
  return { checks: [{ id: "attestation_proven", ok: i.status === "PROVEN" && claim.value === true }] };
};
const gateChecker: CheckerEntry = { name: "fixture.gate-attestation", version: "1", sha256: sha256Hex(gateRun.toString()), predicates: ["tests.pass"], run: gateRun };
const checkers = registry(noticeChecker, gateChecker);

const CONTRACT = sha256Hex("synthetic SaaS order form #1");
const REPO_TREE = sha256Hex("synthetic repo tree");
const issuer = newSigner();

function claimOf(entry: CheckerEntry, fields: { subject: { kind: string; sha256: string }; predicate: string; value: unknown; inputs: unknown }, signer = issuer): Claim {
  const candidate = { ...fields, evidence: [{ sha256: fields.subject.sha256 }] };
  return signClaim({ ...candidate, ...judge(entry, candidate) }, signer);
}
const noticeDeadline = (expiration: string, noticeDays: number) => {
  const value = new Date(Date.parse(`${expiration}T00:00:00.000Z`) - noticeDays * DAY).toISOString().slice(0, 10);
  return claimOf(noticeChecker, { subject: { kind: "contract", sha256: CONTRACT }, predicate: "contract.notice_deadline", value, inputs: { expiration_date: expiration, notice_days: noticeDays } });
};
const gateAttestation = (status: "PROVEN" | "UNPROVEN") =>
  claimOf(gateChecker, { subject: { kind: "git-tree", sha256: REPO_TREE }, predicate: "tests.pass", value: true, inputs: { status } });

const RENEW_ONLY_WHILE_NOTICE_OPEN: ClaimRequirement = { predicate: "contract.notice_deadline", subject_sha256: CONTRACT, value: { after: "$now" }, label: "notice deadline still ahead" };
const PAY_WHEN_PROVEN: ClaimRequirement = { predicate: "tests.pass", subject_sha256: REPO_TREE, value: { eq: true }, label: "Gate attestation PROVEN" };

const NOW = new Date("2026-12-16T12:00:00.000Z");
const src = (claims: unknown[], extra: Partial<ClaimSource> = {}): ClaimSource => ({ claims, checkers, ...extra });

async function run(counterparty: CounterpartyMandate, deps: Partial<RunDeps> = {}, id?: string) {
  const rec = provisionEnclave({ id, owner: "e2", environment: "sandbox", source: "simulated", origin: "http://localhost:3000", peerName: "buyer", framework: "custom", item: ITEM, preferredRail: "stripe", initiator: SELLER, counterparty, message: "", probes: 0, now: NOW });
  await runEnclave(rec, { apex: deterministicApex, now: () => NOW, ...deps });
  return rec;
}

describe("E2: claims as terms", () => {
  it("a mandate without required_claims closes exactly as before, and the gate is never consulted", async () => {
    let consulted = 0;
    const spy = () => {
      consulted++;
      throw new Error("must not be called");
    };
    // The same enclave id seeds the same guard band, so the two runs differ only in the gate.
    const plain = await run(BUYER, {}, "xch_e2_same");
    const gated = await run(BUYER, { claimsGate: spy }, "xch_e2_same");
    expect(consulted).toBe(0);
    expect(gated.state).toBe(plain.state);
    expect(gated.state).toBe("completed");
    expect(gated.agreedTerms).toEqual(plain.agreedTerms);
    expect(gated.rounds.map((r) => [r.by, r.terms, r.message])).toEqual(plain.rounds.map((r) => [r.by, r.terms, r.message]));
    expect(gated.certificate?.terms).toEqual(plain.certificate?.terms);
  });

  it("renews only if the notice deadline claim is admitted and still in the future", async () => {
    const buyer = { ...BUYER, required_claims: [RENEW_ONLY_WHILE_NOTICE_OPEN] };
    // No claim offered: the agreed deal holds and names what is missing.
    const none = await run(buyer, { claimsGate: claimsGate(src([])) });
    expect(none.state).toBe("input_required");
    expect(none.exception?.kind).toBe("claims_missing");
    expect(none.exception?.detail).toMatch(/notice deadline still ahead \[contract\.notice_deadline\]: no admitted claim/);
    expect(none.certificate).toBeNull();
    expect(none.agreedTerms).not.toBeNull();
    // Deadline 2027-01-01 (expires 2027-03-02, 60 days' notice): ahead of the 2026-12-16 clock, so it closes.
    const open = await run(buyer, { claimsGate: claimsGate(src([noticeDeadline("2027-03-02", 60)])) });
    expect(open.state).toBe("completed");
    expect(open.certificate).not.toBeNull();
    // Deadline 2026-11-30: admitted, but already passed, so the renewal holds.
    const late = await run(buyer, { claimsGate: claimsGate(src([noticeDeadline("2027-01-29", 60)])) });
    expect(late.state).toBe("input_required");
    expect(late.exception?.detail).toMatch(/value does not meet the requirement/);
  });

  it("a claim the verifier does not admit never counts: tampered, held, wrong subject or untrusted issuer", async () => {
    const buyer = { ...BUYER, required_claims: [RENEW_ONLY_WHILE_NOTICE_OPEN] };
    const good = noticeDeadline("2027-03-02", 60);
    const tampered = { ...good, value: "2027-06-01" };
    const wrongMath = claimOf(noticeChecker, { subject: { kind: "contract", sha256: CONTRACT }, predicate: "contract.notice_deadline", value: "2027-06-01", inputs: { expiration_date: "2027-03-02", notice_days: 60 } });
    expect(wrongMath.verdict).toBe("HELD:derivation_replays");
    const otherContract = claimOf(noticeChecker, { subject: { kind: "contract", sha256: sha256Hex("another contract") }, predicate: "contract.notice_deadline", value: "2027-01-01", inputs: { expiration_date: "2027-03-02", notice_days: 60 } });
    for (const claims of [[tampered], [wrongMath], [otherContract]]) {
      expect((await run(buyer, { claimsGate: claimsGate(src(claims)) })).state).toBe("input_required");
    }
    expect((await run(buyer, { claimsGate: claimsGate(src([good], { trustedIssuers: [newSigner().publicKey] })) })).state).toBe("input_required");
    expect((await run(buyer, { claimsGate: claimsGate(src([good], { trustedIssuers: [issuer.publicKey] })) })).state).toBe("completed");
  });

  it("pays when the Gate attestation is PROVEN, and only then", async () => {
    const buyer = { ...BUYER, required_claims: [PAY_WHEN_PROVEN] };
    const unproven = gateAttestation("UNPROVEN");
    expect(unproven.verdict).toBe("HELD:attestation_proven");
    const rec = await run(buyer, { claimsGate: claimsGate(src([unproven])) });
    expect(rec.state).toBe("input_required");
    expect(rec.exception?.detail).toMatch(/Gate attestation PROVEN \[tests\.pass\]/);
    const agreed = rec.agreedTerms;
    // Still unproven: retrying keeps it held and never renegotiates.
    await retryClaimsMissing(rec, { claimsGate: claimsGate(src([unproven])), now: () => NOW });
    expect(rec.state).toBe("input_required");
    // The attestation arrives PROVEN: the same agreed terms close, with no new round.
    const rounds = rec.rounds.length;
    await retryClaimsMissing(rec, { claimsGate: claimsGate(src([unproven, gateAttestation("PROVEN")])), now: () => NOW });
    expect(rec.state).toBe("completed");
    expect(rec.rounds.length).toBe(rounds);
    expect(rec.certificate?.terms.priceUsd).toBe(agreed?.priceUsd);
  });

  it("fails closed: a required claim with no verifier configured, or a verifier that throws, holds the deal", async () => {
    const buyer = { ...BUYER, required_claims: [PAY_WHEN_PROVEN] };
    const noGate = await run(buyer);
    expect(noGate.state).toBe("input_required");
    expect(noGate.exception?.detail).toMatch(/no claim verifier is configured/);
    const broken = await run(buyer, {
      claimsGate: () => {
        throw new Error("boom");
      },
    });
    expect(broken.exception?.detail).toMatch(/the claim verifier failed/);
    // A gate that says ok but still lists a missing requirement is not trusted.
    const contradictory = await run(buyer, { claimsGate: (reqs) => ({ ok: true, missing: [{ requirement: reqs[0]!, reason: "x" }] }) });
    expect(contradictory.state).toBe("input_required");
    // The provider's executive cannot override a missing claim: there are no terms to settle on without it.
    const { decideException } = await import("../../core/src/enclave.ts");
    await expect(decideException(noGate, "override", "exec")).rejects.toThrow(/no terms to settle on/);
  });

  it("the provider's own mandate can require claims too, and both sides' requirements must hold", async () => {
    const rec = provisionEnclave({ owner: "e2", environment: "sandbox", source: "simulated", origin: "http://localhost:3000", peerName: "buyer", framework: "custom", item: ITEM, preferredRail: "stripe", initiator: { ...SELLER, required_claims: [RENEW_ONLY_WHILE_NOTICE_OPEN] }, counterparty: { ...BUYER, required_claims: [PAY_WHEN_PROVEN] }, message: "", probes: 0, now: NOW });
    await runEnclave(rec, { apex: deterministicApex, now: () => NOW, claimsGate: claimsGate(src([gateAttestation("PROVEN")])) });
    expect(rec.state).toBe("input_required");
    expect(rec.exception?.detail).toMatch(/^Required claims not met: initiator requires notice deadline still ahead/);
    expect(rec.exception?.detail).not.toMatch(/counterparty requires/);
  });

  it("dealMayClose reads $now at close time and reports which claims it used", () => {
    const claim = noticeDeadline("2027-03-02", 60); // deadline 2027-01-01
    expect(dealMayClose([RENEW_ONLY_WHILE_NOTICE_OPEN], src([claim]), new Date("2026-12-31T23:00:00.000Z"))).toMatchObject({ ok: true, used: [claim.hash] });
    expect(dealMayClose([RENEW_ONLY_WHILE_NOTICE_OPEN], src([claim]), new Date("2027-01-01T09:00:00.000Z")).ok).toBe(false);
  });

  it("the mandate schema accepts well-formed requirements and refuses malformed ones", () => {
    expect(CounterpartyMandateSchema.safeParse({ ...BUYER, required_claims: [PAY_WHEN_PROVEN, RENEW_ONLY_WHILE_NOTICE_OPEN] }).success).toBe(true);
    expect(CounterpartyMandateSchema.safeParse({ ...BUYER, required_claims: [{ predicate: "Tests Pass" }] }).success).toBe(false);
    expect(CounterpartyMandateSchema.safeParse({ ...BUYER, required_claims: [{ predicate: "tests.pass", value: { eq: true, gte: 1 } }] }).success).toBe(false);
    expect(CounterpartyMandateSchema.safeParse({ ...BUYER, required_claims: [{ predicate: "tests.pass", trust_me: true }] }).success).toBe(false);
    expect(CounterpartyMandateSchema.safeParse({ ...BUYER, required_claims: [] }).success).toBe(false);
  });
});
