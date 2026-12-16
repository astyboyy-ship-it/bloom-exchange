import { createPublicKey, verify } from "node:crypto";
import { canonicalize, certificateIdFrom, certificateIdInput, GENESIS, signingInput } from "../../core/src/canonical.ts";
import { KNOWN_ALGS, MAX_ALGS, PRIMARY_ALG, verifyCosignature } from "../../core/src/agility.ts";
import { sha256Hex } from "../../core/src/crypto.ts";
import type { Jwk, VerificationResult } from "../../sdk/src/types.ts";

/**
 * A synchronous, node:crypto twin of the SDK's verifyCertificate (packages/sdk/src/verify.ts).
 *
 * Why a twin: a bloom-claim/1 checker's run() is synchronous (the kernel's judge() and verifyClaim() call it
 * without awaiting), while the SDK verifier is async because it runs on Web Crypto in browsers too. The twin makes
 * exactly the same five checks in the same order (digest, certificateId, chain, signature incl. crypto-agility,
 * ap2Proofs) with the same canonical JSON and signing strings imported from core. A test runs both verifiers over
 * good and tampered certificates and requires identical results, so the two cannot drift silently.
 *
 * One known difference, on the strict side for browsers only: the SDK refuses SLH-DSA cosignatures because Web
 * Crypto has no name for them; Node can check them, so the twin verifies them. Both refuse an unknown algorithm and
 * a known one the runtime cannot check (fail closed, never skipped).
 */

const B64URL = /^[A-Za-z0-9_-]+$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_KEY_CHARS = 4096;
const MAX_SIG_CHARS = 65536;

type Cert = Record<string, unknown> & {
  digest: string;
  signature: { alg: string; kid: string; value: string };
  certificateId: string;
  taskId: string;
  issuedAt: string;
  rounds: { count: number; chainHead: string; chain: { n: number; by: string; terms: unknown; message: string; at: string; prevHash: string; hash: string }[] };
  ap2: { checkoutMandate: Credential; paymentMandate: Credential };
};
type Credential = Record<string, unknown> & { proof: Record<string, unknown> & { verificationMethod?: string; proofValue: string } };

function ed25519(jwk: Jwk | undefined, signature: string, message: string): boolean {
  if (!jwk || typeof signature !== "string" || typeof jwk.x !== "string") return false;
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
    return verify(null, Buffer.from(message, "utf8"), key, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

function credentialOk(c: Credential, keys: Jwk[]): boolean {
  const kid = c.proof?.verificationMethod?.split("#")[1];
  const key = keys.find((k) => k.kid === kid);
  if (!key) return false;
  const { proofValue, ...proofBase } = c.proof;
  return ed25519(key, proofValue, canonicalize({ ...c, proof: proofBase }));
}

/** Synchronous mirror of the SDK's agilityProblems: same rules, same order, node:crypto for the second signature. */
export function agilityProblemsSync(o: Record<string, unknown>, message: string): string[] {
  const p: string[] = [];
  const has = (k: string) => Object.hasOwn(o, k);
  if (has("checker")) {
    const c = o.checker as Record<string, unknown> | null;
    const ok =
      typeof c === "object" && c !== null && !Array.isArray(c) && Object.keys(c).sort().join(",") === "name,sha256,version" &&
      typeof c.name === "string" && c.name.length > 0 && c.name.length <= 64 &&
      typeof c.version === "string" && c.version.length > 0 && c.version.length <= 64 &&
      typeof c.sha256 === "string" && HEX64.test(c.sha256);
    if (!ok) p.push("checker: expected { name, version, sha256 } naming the code that judged it");
  }
  if (!has("algs")) {
    if (has("cosigner_keys") || has("cosignatures")) p.push("cosignatures without an algs list: refused");
    return p;
  }
  const algs = o.algs;
  if (!Array.isArray(algs) || algs.length === 0 || algs.length > MAX_ALGS || !algs.every((a) => typeof a === "string")) return [...p, `algs: expected a list of 1 to ${MAX_ALGS} algorithm names`];
  if (new Set(algs).size !== algs.length) p.push("algs: an algorithm is listed twice");
  const unknown = (algs as string[]).filter((a) => !KNOWN_ALGS.includes(a));
  if (unknown.length) p.push(`algs: unknown signature algorithm ${unknown.map((a) => `"${a}"`).join(", ")}; refused rather than skipped`);
  if (algs[0] !== PRIMARY_ALG) p.push(`algs[0]: expected "${PRIMARY_ALG}" (the signature member)`);
  if (p.length) return p;
  const extra = (algs as string[]).slice(1);
  if (extra.length === 0) {
    if (has("cosigner_keys") || has("cosignatures")) p.push("cosigner_keys and cosignatures must be absent when algs lists only Ed25519");
    return p;
  }
  const list = (v: unknown, max: number) => Array.isArray(v) && v.length === extra.length && v.every((s) => typeof s === "string" && s.length > 0 && s.length <= max && B64URL.test(s));
  if (!list(o.cosigner_keys, MAX_KEY_CHARS)) p.push(`cosigner_keys: expected ${extra.length} base64url public key(s), one per extra algorithm`);
  if (!list(o.cosignatures, MAX_SIG_CHARS)) p.push(`cosignatures: expected ${extra.length} base64url signature(s), one per extra algorithm (a stripped cosignature is refused)`);
  if (p.length) return p;
  for (let i = 0; i < extra.length; i++) {
    const alg = extra[i]!;
    try {
      if (!verifyCosignature(alg, (o.cosigner_keys as string[])[i]!, message, (o.cosignatures as string[])[i]!)) p.push(`cosignatures[${i}]: the ${alg} signature does not verify`);
    } catch {
      p.push(`cosignatures[${i}]: this runtime cannot check ${alg}, so the certificate is refused rather than half-checked`);
    }
  }
  return p;
}

/** The SDK's verifyCertificate, synchronously. Never throws: a malformed certificate is simply not valid. */
export function verifyCertificateSync(certificate: unknown, keys: Jwk[]): VerificationResult {
  const checks = { digest: false, certificateId: false, chain: false, signature: false, ap2Proofs: false };
  let agility: string[] = [];
  try {
    const cert = certificate as Cert;
    const { digest, signature } = cert;
    const body: Record<string, unknown> = { ...cert };
    delete body.digest;
    delete body.signature;
    delete body.seal;
    delete body.cosignatures;
    checks.digest = sha256Hex(canonicalize(body)) === digest;

    const chain = cert.rounds.chain;
    let prev = chain[0]?.prevHash ?? GENESIS;
    let chainOk = chain.length > 0 && chain.length === cert.rounds.count;
    for (const r of chain) {
      const h = sha256Hex(canonicalize({ n: r.n, by: r.by, terms: r.terms, message: r.message, at: r.at, prevHash: r.prevHash }));
      if (r.prevHash !== prev || h !== r.hash) chainOk = false;
      prev = r.hash;
    }
    checks.chain = chainOk && prev === cert.rounds.chainHead;
    checks.certificateId = certificateIdFrom(sha256Hex(certificateIdInput(cert.taskId, cert.rounds.chainHead, cert.issuedAt))) === cert.certificateId;

    const key = keys.find((k) => k.kid === signature.kid);
    const ok = Boolean(key) && signature.alg === "EdDSA" && ed25519(key, signature.value, signingInput(digest));
    if (ok && checks.digest) agility = agilityProblemsSync(cert, signingInput(digest));
    checks.signature = ok && agility.length === 0;
    checks.ap2Proofs = credentialOk(cert.ap2.checkoutMandate, keys) && credentialOk(cert.ap2.paymentMandate, keys);
  } catch (err) {
    return { valid: false, checks, reason: err instanceof Error ? err.message : "malformed certificate" };
  }
  const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  return { valid: failed.length === 0, checks, ...(failed.length && { reason: `failed: ${failed.join(", ")}${agility.length ? ` (${agility.join("; ")})` : ""}` }) };
}
