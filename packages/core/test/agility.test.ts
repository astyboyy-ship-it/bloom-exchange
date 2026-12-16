import { afterEach, describe, expect, it } from "vitest";
import { cardKeys, verifyCertificate, type AgentCard, type SettlementCertificate } from "@bloom-exchange/sdk";
import { GET as cardRoute } from "../src/http/agent-card";
import { canonicalize, signingInput } from "../src/canonical";
import { sha256Hex, signDigest } from "../src/crypto";
import { checkerOf, newCosigner, runtimeSupports, useCosigner, type Cosigner } from "../src/agility";
import { rpc, sendParams } from "./fixtures";

const keysOf = async () => cardKeys((await (await cardRoute(new Request("http://localhost:3000/.well-known/agent-card.json"))).json()) as AgentCard);
const certOf = (task: Record<string, unknown>) => ((task.artifacts as { parts: { data: unknown }[] }[])[0]?.parts[0]?.data ?? null) as SettlementCertificate;
const mint = async () => certOf((await rpc("SendMessage", sendParams())).json.result!);

/** Re-signs a certificate body with the Exchange's Ed25519 key, as a key holder could: sets any agility fields. */
function resign(cert: SettlementCertificate, patch: Record<string, unknown>, drop: string[] = []): SettlementCertificate {
  const body: Record<string, unknown> = { ...cert, ...patch };
  for (const k of ["digest", "signature", "seal", "cosignatures", ...drop]) delete body[k];
  const digest = sha256Hex(canonicalize(body));
  return { ...body, digest, signature: { ...cert.signature, value: signDigest(digest) }, seal: cert.seal } as SettlementCertificate;
}

afterEach(() => useCosigner(undefined));

describe("crypto-agility on BLOOM-XCH certificates", () => {
  it("a new certificate names its algorithm and the checker that judged the clearing, and verifies", async () => {
    const cert = await mint();
    expect(cert.algs).toEqual(["Ed25519"]);
    expect(cert.checker).toEqual(checkerOf());
    expect(cert.checker?.name).toBe("bloom-exchange");
    expect(cert.checker?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.hasOwn(cert, "cosignatures")).toBe(false);
    expect(await verifyCertificate(cert, await keysOf())).toEqual({ valid: true, checks: { digest: true, certificateId: true, chain: true, signature: true, ap2Proofs: true } });
  });

  it("a certificate minted before these fields existed still verifies, as Ed25519 alone", async () => {
    const legacy = resign(await mint(), {}, ["algs", "cosigner_keys", "checker"]);
    expect(Object.hasOwn(legacy, "algs")).toBe(false);
    expect((await verifyCertificate(legacy, await keysOf())).valid).toBe(true);
  });

  it("dropping the algs list from a new certificate breaks its digest (no silent downgrade)", async () => {
    const cert = await mint();
    const stripped = { ...cert } as Record<string, unknown>;
    delete stripped.algs;
    expect((await verifyCertificate(stripped as SettlementCertificate, await keysOf())).checks.digest).toBe(false);
  });

  it("an unknown algorithm is refused, not skipped, even under a good Ed25519 signature", async () => {
    const r = await verifyCertificate(resign(await mint(), { algs: ["Ed25519", "FALCON-512"], cosigner_keys: ["AAAA"] }), await keysOf());
    expect(r.valid).toBe(false);
    expect(r.checks.signature).toBe(false);
    expect(r.reason).toMatch(/unknown signature algorithm "FALCON-512"/);
    const q = await verifyCertificate(resign(await mint(), { algs: ["ML-DSA-65", "Ed25519"] }), await keysOf());
    expect(q.reason).toMatch(/algs\[0\]/);
  });

  it("a listed second algorithm with its cosignature stripped is refused; a cosignature with no algs list is too", async () => {
    const r = await verifyCertificate(resign(await mint(), { algs: ["Ed25519", "ML-DSA-65"], cosigner_keys: ["AAAA"] }), await keysOf());
    expect(r.valid).toBe(false);
    expect(r.reason).toMatch(/cosignatures: expected 1/);
    const legacy = { ...resign(await mint(), {}, ["algs", "checker"]), cosignatures: ["AAAA"] };
    expect((await verifyCertificate(legacy, await keysOf())).reason).toMatch(/cosignatures without an algs list/);
  });

  it("a malformed checker is refused", async () => {
    const r = await verifyCertificate(resign(await mint(), { checker: { name: "bloom-exchange", version: "1", sha256: "nope" } }), await keysOf());
    expect(r.valid).toBe(false);
    expect(r.reason).toMatch(/checker:/);
  });

  if (runtimeSupports("ML-DSA-65")) {
    it("ML-DSA-65 (FIPS 204): the cosignature is carried and checked; another key's cosignature is refused", async () => {
      const { cosigner } = newCosigner("ML-DSA-65");
      useCosigner(cosigner);
      const cert = await mint();
      expect(cert.algs).toEqual(["Ed25519", "ML-DSA-65"]);
      expect(cert.cosigner_keys).toEqual([cosigner.publicKey]);
      expect(cert.cosignatures).toHaveLength(1);
      expect((await verifyCertificate(cert, await keysOf())).valid).toBe(true);
      const swapped = { ...cert, cosignatures: [newCosigner("ML-DSA-65").cosigner.sign(signingInput(cert.digest))] };
      const r = await verifyCertificate(swapped, await keysOf());
      expect(r.valid).toBe(false);
      expect(r.reason).toMatch(/ML-DSA-65 signature does not verify/);
      const stripped = { ...cert } as Record<string, unknown>;
      delete stripped.cosignatures;
      expect((await verifyCertificate(stripped as SettlementCertificate, await keysOf())).reason).toMatch(/cosignatures: expected 1/);
    });
  } else {
    it("on a runtime that cannot check ML-DSA, a certificate carrying an ML-DSA cosignature is refused (fail closed)", async () => {
      const fake: Cosigner = { alg: "ML-DSA-65", publicKey: Buffer.from("not an ML-DSA key").toString("base64url"), sign: () => Buffer.from("sig").toString("base64url") };
      useCosigner(fake);
      const cert = await mint();
      expect(cert.algs).toEqual(["Ed25519", "ML-DSA-65"]);
      expect(cert.cosignatures).toHaveLength(1);
      const r = await verifyCertificate(cert, await keysOf());
      expect(r.valid).toBe(false);
      expect(r.checks.digest).toBe(true);
      expect(r.reason).toMatch(/cannot check ML-DSA-65/);
      expect(() => newCosigner("ML-DSA-65")).toThrow(/cannot make ML-DSA-65 keys/);
    });
  }
});
