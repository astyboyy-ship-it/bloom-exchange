/**
 * Crypto-agility checks for a certificate, with Web Crypto only (bloom-sig agility, version 1; see
 * @bloom-exchange/core's agility.ts for the fields). An older certificate without `algs` is Ed25519 alone. An
 * unknown algorithm is refused, and so is a known one this runtime's Web Crypto cannot check (most browsers cannot
 * check ML-DSA or SLH-DSA yet; Node 24.7+ can check ML-DSA): never skipped, never half-checked.
 */
export const PRIMARY_ALG = "Ed25519";
export const KNOWN_ALGS: readonly string[] = [
  PRIMARY_ALG,
  "ML-DSA-44",
  "ML-DSA-65",
  "ML-DSA-87",
  "SLH-DSA-SHA2-128s",
  "SLH-DSA-SHA2-256s",
  "SLH-DSA-SHAKE-128s",
  "SLH-DSA-SHAKE-256s",
];
export const MAX_ALGS = 2;
/** The post-quantum algorithms a second signature may use. */
export const SECOND_ALGS: readonly string[] = KNOWN_ALGS.slice(1);

/**
 * A pin ties a signer's post-quantum key to its Ed25519 key, so a verifier that holds the pin refuses an object
 * from that signer that drops the second signature (a downgrade) or carries another post-quantum key. Written as
 * text "ALG:spki-base64url", for example "ML-DSA-65:MIIH…".
 */
export type Pin = { alg: string; publicKey: string };
export const pinText = (p: Pin): string => `${p.alg}:${p.publicKey}`;

/** Parses "ALG:spki-base64url". Throws on an unknown algorithm or a malformed key. */
export function parsePin(text: string): Pin {
  const at = typeof text === "string" ? text.indexOf(":") : -1;
  if (at <= 0) throw new Error(`a pin is "ALG:spki-base64url", got "${String(text).slice(0, 40)}"`);
  const alg = text.slice(0, at).trim();
  const publicKey = text.slice(at + 1).trim();
  if (!SECOND_ALGS.includes(alg)) throw new Error(`unknown post-quantum algorithm "${alg}" in pin (known: ${SECOND_ALGS.join(", ")})`);
  if (!publicKey || publicKey.length > MAX_KEY_CHARS || !B64URL.test(publicKey)) throw new Error(`the ${alg} pin's key must be base64url SPKI DER`);
  return { alg, publicKey };
}

export function isPinText(t: unknown): t is string {
  try {
    parsePin(t as string);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pins from repeated command-line flags. With exactly one trusted Ed25519 key, a flag may be a bare "ALG:key";
 * otherwise each flag names its key: "<ed25519>=ALG:key", where <ed25519> is one of `trusted` (a kid or a public
 * key). Throws on a flag that names no trusted key, or on two pins for one key.
 */
export function pinsFromFlags(flags: readonly string[], trusted: readonly string[]): Map<string, Pin> {
  const out = new Map<string, Pin>();
  for (const f of flags) {
    const eq = f.indexOf("=");
    const colon = f.indexOf(":");
    let who: string;
    let text: string;
    if (eq > 0 && (colon < 0 || eq < colon)) {
      who = f.slice(0, eq);
      text = f.slice(eq + 1);
      if (!trusted.includes(who)) throw new Error(`--trust-pq names ${who}, which is not a trusted key`);
    } else {
      if (trusted.length !== 1) throw new Error(`--trust-pq "ALG:key" needs exactly one trusted key; with ${trusted.length}, write "<ed25519>=ALG:key"`);
      who = trusted[0]!;
      text = f;
    }
    if (out.has(who)) throw new Error(`two --trust-pq pins for ${who}`);
    out.set(who, parsePin(text));
  }
  return out;
}

const B64URL = /^[A-Za-z0-9_-]+$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_KEY_CHARS = 4096;
const MAX_SIG_CHARS = 65536;

function bytes(b64url: string): Uint8Array<ArrayBuffer> {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(b64url.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

class Unsupported extends Error {}

/** Web Crypto names ML-DSA by its parameter set ("ML-DSA-65"). SLH-DSA has no Web Crypto name yet, so it is refused. */
async function verifySecond(alg: string, spki: string, signature: string, message: string): Promise<boolean> {
  if (!alg.startsWith("ML-DSA-")) throw new Unsupported();
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("spki", bytes(spki), { name: alg } as Algorithm, false, ["verify"]);
  } catch (e) {
    if (e instanceof Error && (e.name === "NotSupportedError" || /not supported|unrecognized|unknown/i.test(e.message))) throw new Unsupported();
    return false;
  }
  try {
    return await crypto.subtle.verify({ name: alg } as Algorithm, key, bytes(signature), new TextEncoder().encode(message));
  } catch {
    return false;
  }
}

/**
 * Problems with a signed object's agility fields. `message` is what its Ed25519 signature covers. Call it only
 * after the digest and the Ed25519 signature check out. Empty for an older object that has none of the fields,
 * unless `pin` is given: a signer whose post-quantum key is pinned must carry that key and its signature, so an
 * Ed25519-only object from it is refused as a downgrade, and another post-quantum key is refused.
 */
export async function agilityProblems(o: Record<string, unknown>, message: string, pin?: Pin | null): Promise<string[]> {
  const p: string[] = [];
  const has = (k: string) => Object.hasOwn(o, k);
  if (pin) {
    const algs = Array.isArray(o.algs) ? o.algs : [];
    const keys = Array.isArray(o.cosigner_keys) ? o.cosigner_keys : [];
    if (algs[1] !== pin.alg) p.push(`this signer's ${pin.alg} key is pinned, but the object carries no ${pin.alg} signature: refused as a downgrade`);
    else if (keys[0] !== pin.publicKey) p.push(`cosigner_keys[0]: not the ${pin.alg} key pinned for this signer`);
  }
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
      if (!(await verifySecond(alg, (o.cosigner_keys as string[])[i]!, (o.cosignatures as string[])[i]!, message))) p.push(`cosignatures[${i}]: the ${alg} signature does not verify`);
    } catch {
      p.push(`cosignatures[${i}]: this runtime cannot check ${alg}, so the certificate is refused rather than half-checked`);
    }
  }
  return p;
}
