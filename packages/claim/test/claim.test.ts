import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as K from "../src/bloom-claim.js";
import * as C from "../src/contract-checks.js";
import { admitContractField, defaultRegistry } from "../src/index.js";

const V = JSON.parse(readFileSync(new URL("../vectors/vectors.json", import.meta.url), "utf8"));
const sources = Object.fromEntries(Object.entries(V.sources).map(([k, pages]) => [k, { pages: pages as string[] }]));
const checkers = K.registry(C.contractChecker, K.reviewChecker(V.reviewers));

describe("bloom-claim/1 kernel", () => {
  it("passes every shared conformance vector", () => {
    for (const { name, claim, expect: want } of V.vectors) {
      const r = K.verifyClaim(claim, { checkers, context: { sources, siblings: V.vectors.map((x: { claim: unknown }) => x.claim) } });
      expect(r.status === "HELD" ? claim.verdict : r.status, name).toBe(want);
    }
  });

  it("canonical JSON matches bloom-exchange core byte for byte", async () => {
    const core = await import("../../core/src/canonical.ts");
    const samples = [{ b: 1, a: [true, null, "x"], c: { z: 1.5, y: "é" } }, [], {}, "s", 0, { k: [undefined, 1] }];
    for (const s of samples) expect(K.canonicalize(s)).toBe(core.canonicalize(s));
  });

  it("refuses to sign a malformed body and names the problem", () => {
    const s = K.newSigner();
    expect(() => K.signClaim({ predicate: "Bad Predicate" } as never, s)).toThrow(/predicate/);
    const ok = { subject: { kind: "x", sha256: "a".repeat(64) }, predicate: "tests.pass", value: true, evidence: [], checker: { name: "t", version: "1", sha256: "b".repeat(64) }, checks: [{ id: "c", ok: false }], verdict: "ADMITTED", tier: "consistent" };
    expect(() => K.signClaim(ok as never, s)).toThrow(/failed/);
  });

  it("links an issuer's claims into a hash chain and finds a break", () => {
    const s = K.signerFromSeed("33".repeat(32));
    const f = { subject: { kind: "x", sha256: "a".repeat(64) }, predicate: "tests.pass", value: true, evidence: [], checker: { name: "t", version: "1", sha256: "b".repeat(64) }, checks: [{ id: "c", ok: true }], verdict: "ADMITTED", tier: "consistent" };
    const chain = K.signChain([f, f, f], s, { at: "2026-12-16T12:00:00.000Z" });
    expect(K.chainProblems(chain)).toEqual([]);
    expect(K.chainProblems([chain[0], chain[2]]).length).toBe(1);
  });

  it("an unchecked claim is never ADMITTED unless the caller asked to check seals only", () => {
    const claim = V.vectors[0].claim;
    expect(K.verifyClaim(claim).status).toBe("REJECTED");
    expect(K.verifyClaim(claim, { allowUnchecked: true }).status).toBe("UNCHECKED");
  });

  it("only trusted issuers pass when a trust list is given", () => {
    const claim = V.vectors[0].claim;
    expect(K.verifyClaim(claim, { checkers, context: { sources }, trustedIssuers: [K.newSigner().publicKey] }).status).toBe("REJECTED");
  });

  it("a post-quantum cosignature verifies where the runtime supports it, and is refused (not skipped) where not", () => {
    const f = { subject: { kind: "x", sha256: "a".repeat(64) }, predicate: "tests.pass", value: true, evidence: [], checker: { name: "t", version: "1", sha256: "b".repeat(64) }, checks: [{ id: "c", ok: true }], verdict: "ADMITTED", tier: "consistent" };
    if (K.runtimeSupports("ML-DSA-65")) {
      const s = K.withCosigner(K.newSigner(), K.newCosigner("ML-DSA-65"));
      const c = K.signClaim(f, s);
      expect(K.sealProblems(c)).toEqual([]);
      expect(K.sealProblems({ ...c, cosignatures: undefined })).toContain("missing ML-DSA-65 cosignature");
    } else {
      const s = K.newSigner();
      const body = { ...f, schema: K.SCHEMA, issuer: s.publicKey, at: new Date().toISOString(), prev: K.GENESIS, algs: ["Ed25519", "ML-DSA-65"], cosigner_keys: ["AAAA"] };
      const hash = K.hashOf(body);
      const c = { ...body, hash, signature: s.sign(K.signingMessage(hash)), cosignatures: ["AAAA"] };
      expect(K.sealProblems(c).join()).toMatch(/cannot be checked on this runtime/);
    }
  });
});

describe("contract checker parsers", () => {
  it("reads durations written as words, digits or both", () => {
    const d = (s: string) => C.parseDurations(s).map((x) => [x.n, x.unit]);
    expect(d("sixty (60) days")).toEqual([[60, "days"]]);
    expect(d("one hundred twenty (120) days")).toEqual([[120, "days"]]);
    expect(d("a one (1) year term and 30-day notice")).toEqual([[1, "years"], [30, "days"]]);
    expect(d("twelve months")).toEqual([[12, "months"]]);
    expect(d("ten (10) business days")).toEqual([[10, "business_days"]]);
    expect(d("sixty (90) days")).toEqual([]);
  });
  it("compares durations in the units that are exact", () => {
    expect(C.durationEquals({ n: 1, unit: "years" }, { n: 12, unit: "months" })).toBe(true);
    expect(C.durationEquals({ n: 2, unit: "weeks" }, { n: 14, unit: "days" })).toBe(true);
    expect(C.durationEquals({ n: 30, unit: "days" }, { n: 1, unit: "months" })).toBe(false);
  });
  it("reads dates in common contract forms and refuses impossible ones", () => {
    const d = (s: string) => C.parseDates(s).map((x) => x.iso);
    expect(d("January 1, 2024")).toEqual(["2024-01-01"]);
    expect(d("the 15th day of March, 2023")).toEqual(["2023-03-15"]);
    expect(d("Sept. 30, 2025 and 2025-10-01 and 12/31/2026")).toEqual(["2025-09-30", "2025-10-01", "2026-12-31"]);
    expect(d("February 30, 2024")).toEqual([]);
  });
  it("replays date math with month-end clamping", () => {
    expect(C.addTerm("2024-01-31", { n: 1, unit: "months" })).toBe("2024-02-29");
    expect(C.addTerm("2024-01-01", { n: 3, unit: "years" }, { minusOneDay: true })).toBe("2026-12-31");
  });
  it("joins hyphenated line breaks before comparing a quote", () => {
    expect(C.normalizeText("auto-\nmatically  renew")).toBe("automatically renew");
  });
  it("tells a renewal clause from arbitration, confidentiality and payment language", () => {
    expect(C.clauseKind("contract.renewal_term", "The arbitration period shall be automatically extended by thirty days.").ok).toBe(false);
    expect(C.clauseKind("contract.renewal_term", "Confidentiality obligations shall be extended for successive one year periods.").ok).toBe(false);
    expect(C.clauseKind("contract.notice_period", "Customer shall pay within thirty days of notice of the invoice.").ok).toBe(false);
    expect(C.clauseKind("contract.renewal_term", "This Agreement shall renew for successive one year terms.").ok).toBe(true);
  });
  it("a scanned page with no text layer blocks an absence proof", () => {
    const pages = ["SERVICES AGREEMENT. Provider shall deliver the services in each order form signed by both parties.", "   \u0000 ~~ ## ."];
    const sha = K.sha256Hex(pages.join("\f"));
    const c = admitContractField({ subject: { kind: "contract.text", sha256: sha }, predicate: "contract.auto_renew", sources: { [sha]: { pages } }, readers: [{ id: "a", family: "a", value: null }, { id: "b", family: "b", value: null }] }, K.newSigner());
    expect(c.verdict).toBe("HELD:text_readable");
  });
});

describe("bloom-verify command", () => {
  it("prints one line per claim and exits 0 when nothing is rejected, 1 when something is", () => {
    const dir = mkdtempSync(join(tmpdir(), "bloom-verify-"));
    for (const [sha, pages] of Object.entries(V.sources)) writeFileSync(join(dir, `${sha.slice(0, 8)}.pages.json`), JSON.stringify({ sha256: sha, pages }));
    const good = V.vectors.filter((v: { expect: string }) => v.expect !== "REJECTED" && !v.claim.checker.name.startsWith("bloom.review")).map((v: { claim: unknown }) => v.claim);
    writeFileSync(join(dir, "good.json"), JSON.stringify(good));
    const bin = new URL("../bin/bloom-verify.js", import.meta.url).pathname;
    const out = execFileSync(process.execPath, [bin, join(dir, "good.json"), "--sources", dir], { encoding: "utf8" });
    expect(out).toMatch(/rejected/);
    expect(out).toMatch(/0 rejected/);
    const bad = V.vectors.filter((v: { expect: string }) => v.expect === "REJECTED").map((v: { claim: unknown }) => v.claim);
    writeFileSync(join(dir, "bad.json"), JSON.stringify(bad));
    let code = 0;
    try {
      execFileSync(process.execPath, [bin, join(dir, "bad.json"), "--sources", dir], { encoding: "utf8" });
    } catch (e) {
      code = (e as { status: number }).status;
    }
    expect(code).toBe(1);
  });
});

describe("defaultRegistry", () => {
  it("holds the contract checker", () => {
    expect(defaultRegistry().has(`${C.NAME}@${C.VERSION}`)).toBe(true);
  });
});
