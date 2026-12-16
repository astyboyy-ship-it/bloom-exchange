import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Crypto-agility for BLOOM-XCH settlement certificates (bloom-sig agility, version 1; the same rules as Bloom
 * Harness, Boundary and Gate).
 *
 * Inside the certificate body (so the digest, and with it the Ed25519 signature, covers them):
 *   algs            the signature algorithms, in order. algs[0] is always "Ed25519" (the `signature` member).
 *                   At most two entries: Ed25519 today plus one post-quantum signature.
 *   cosigner_keys   when algs has a second entry: that key's SPKI DER, base64url, one per extra algorithm.
 *   checker         the code that judged the clearing: { name, version, sha256 }.
 * Beside `signature` and `seal` (outside the digest):
 *   cosignatures    one signature per extra algorithm over the same string as the Ed25519 one: signingInput(digest).
 *
 * A certificate without `algs` was minted before these fields existed: Ed25519 alone, verified exactly as before.
 * The SDK verifier refuses an unknown algorithm, and refuses a known one its runtime cannot check, never skipping it.
 */
export const PRIMARY_ALG = "Ed25519";

/** FIPS 204 (ML-DSA) and FIPS 205 (SLH-DSA, for long-lived root keys), by name and Node key type. */
export const SECOND_ALGS: Readonly<Record<string, string>> = {
  "ML-DSA-44": "ml-dsa-44",
  "ML-DSA-65": "ml-dsa-65",
  "ML-DSA-87": "ml-dsa-87",
  "SLH-DSA-SHA2-128s": "slh-dsa-sha2-128s",
  "SLH-DSA-SHA2-256s": "slh-dsa-sha2-256s",
  "SLH-DSA-SHAKE-128s": "slh-dsa-shake-128s",
  "SLH-DSA-SHAKE-256s": "slh-dsa-shake-256s",
};
export const KNOWN_ALGS: readonly string[] = [PRIMARY_ALG, ...Object.keys(SECOND_ALGS)];
export const MAX_ALGS = 2;

export type Checker = { name: string; version: string; sha256: string };
export type Agility = { algs?: string[]; cosigner_keys?: string[]; checker?: Checker };

/** A second, post-quantum signer whose signature rides beside the Exchange's Ed25519 one. */
export type Cosigner = { readonly alg: string; readonly publicKey: string; sign(message: string): string };

/** Whether this Node runtime can make keys of `alg` (ML-DSA and SLH-DSA need Node 24.7+ on OpenSSL 3.5). */
export function runtimeSupports(alg: string): boolean {
  if (alg === PRIMARY_ALG) return true;
  const type = SECOND_ALGS[alg];
  if (!type) return false;
  try {
    generateKeyPairSync(type as "ed25519");
    return true;
  } catch {
    return false;
  }
}

function cosignerOf(alg: string, key: KeyObject): Cosigner {
  const publicKey = (createPublicKey(key).export({ format: "der", type: "spki" }) as Buffer).toString("base64url");
  return { alg, publicKey, sign: (message) => sign(null, Buffer.from(message, "utf8"), key).toString("base64url") };
}

/** A new post-quantum cosigner and its PKCS#8 PEM. Throws when this runtime cannot make the key. */
export function newCosigner(alg = "ML-DSA-65"): { cosigner: Cosigner; pem: string } {
  const type = SECOND_ALGS[alg];
  if (!type) throw new Error(`unknown signature algorithm "${alg}"`);
  let privateKey: KeyObject;
  try {
    ({ privateKey } = generateKeyPairSync(type as "ed25519"));
  } catch {
    throw new Error(`this runtime cannot make ${alg} keys (Node 24.7 or later, built on OpenSSL 3.5, can)`);
  }
  return { cosigner: cosignerOf(alg, privateKey), pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
}

/**
 * A cosigner from a PKCS#8 PEM private key. With `alg` null the algorithm is read from the key itself; with an
 * `alg`, the key must be of that algorithm.
 */
export function cosignerFromPem(alg: string | null, pem: string): Cosigner {
  if (alg !== null && !SECOND_ALGS[alg]) throw new Error(`unknown signature algorithm "${alg}"`);
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error(`this runtime cannot read the ${alg ?? "post-quantum"} key (Node 24.7 or later, built on OpenSSL 3.5, can read ML-DSA and SLH-DSA keys)`);
  }
  const found = Object.entries(SECOND_ALGS).find(([, type]) => type === key.asymmetricKeyType)?.[0];
  if (!found) throw new Error(`the key holds a ${String(key.asymmetricKeyType)} key, not a post-quantum one (${Object.keys(SECOND_ALGS).join(", ")})`);
  if (alg !== null && found !== alg) throw new Error(`the key holds a ${found} key, not ${alg}`);
  return cosignerOf(found, key);
}

/**
 * A pin ties a signer's post-quantum key to its Ed25519 key: "ALG:spki-base64url". A verifier holding it refuses
 * an object from that signer without that key's signature (a downgrade). The Agent Card publishes the Exchange's.
 */
export type Pin = { alg: string; publicKey: string };
const B64URL = /^[A-Za-z0-9_-]+$/;
export const pinText = (p: Pin): string => `${p.alg}:${p.publicKey}`;
export const pinOf = (c: Cosigner): Pin => ({ alg: c.alg, publicKey: c.publicKey });

/** Parses "ALG:spki-base64url". Throws on an unknown algorithm or a malformed key. */
export function parsePin(text: string): Pin {
  const at = typeof text === "string" ? text.indexOf(":") : -1;
  if (at <= 0) throw new Error(`a pin is "ALG:spki-base64url", got "${String(text).slice(0, 40)}"`);
  const alg = text.slice(0, at).trim();
  const publicKey = text.slice(at + 1).trim();
  if (!SECOND_ALGS[alg]) throw new Error(`unknown post-quantum algorithm "${alg}" in pin (known: ${Object.keys(SECOND_ALGS).join(", ")})`);
  if (!publicKey || publicKey.length > 4096 || !B64URL.test(publicKey)) throw new Error(`the ${alg} pin's key must be base64url SPKI DER`);
  return { alg, publicKey };
}

let override: { cosigner: Cosigner | null } | null = null;
let fromEnv: { pem: string; alg: string; cosigner: Cosigner } | null = null;

/** Sets (or, with null, turns off) the Exchange's cosigner in code; undefined goes back to the environment. */
export function useCosigner(c: Cosigner | null | undefined): void {
  override = c === undefined ? null : { cosigner: c };
}

/**
 * The Exchange's cosigner: one set with useCosigner, else BLOOM_EXCHANGE_PQ_KEY (a PKCS#8 PEM; "\n" escapes are
 * read as newlines) or BLOOM_EXCHANGE_PQ_KEY_FILE (a path to one), else none. The algorithm is read from the key;
 * BLOOM_EXCHANGE_PQ_ALG, when set, must agree. A configured key this runtime cannot read throws, so a node that was
 * asked to cosign never silently mints Ed25519-only certificates. When BLOOM_EXCHANGE_PQ_PIN ("ALG:key") is set,
 * the node's post-quantum key is pinned: no cosigner, or another key, throws instead of minting.
 */
export function exchangeCosigner(): Cosigner | null {
  const c = configuredCosigner();
  const pinned = process.env.BLOOM_EXCHANGE_PQ_PIN?.trim();
  if (pinned) {
    const pin = parsePin(pinned);
    if (!c || c.alg !== pin.alg || c.publicKey !== pin.publicKey) throw new Error(`BLOOM_EXCHANGE_PQ_PIN pins a ${pin.alg} key, but the configured post-quantum key ${c ? "is another one" : "is missing"}: refusing to sign without it`);
  }
  return c;
}

function configuredCosigner(): Cosigner | null {
  if (override) return override.cosigner;
  const file = process.env.BLOOM_EXCHANGE_PQ_KEY_FILE?.trim();
  let pem = process.env.BLOOM_EXCHANGE_PQ_KEY?.trim();
  if (pem && file) throw new Error("set BLOOM_EXCHANGE_PQ_KEY or BLOOM_EXCHANGE_PQ_KEY_FILE, not both");
  if (!pem && file) {
    try {
      pem = readFileSync(file, "utf8").trim();
    } catch {
      throw new Error(`BLOOM_EXCHANGE_PQ_KEY_FILE: cannot read ${file}`);
    }
  }
  if (!pem) return null;
  const alg = process.env.BLOOM_EXCHANGE_PQ_ALG?.trim() || null;
  if (fromEnv && fromEnv.pem === pem && fromEnv.alg === (alg ?? "")) return fromEnv.cosigner;
  fromEnv = { pem, alg: alg ?? "", cosigner: cosignerFromPem(alg, pem.replace(/\\n/g, "\n")) };
  return fromEnv.cosigner;
}

/** The fields a certificate body gets before it is hashed. */
export function algFields(c: Cosigner | null): { algs: string[]; cosigner_keys?: string[] } {
  return c ? { algs: [PRIMARY_ALG, c.alg], cosigner_keys: [c.publicKey] } : { algs: [PRIMARY_ALG] };
}

/** The cosignatures over `message` (the same string the Ed25519 signature covers). Empty without a cosigner. */
export function cosign(c: Cosigner | null, message: string): { cosignatures?: string[] } {
  return c ? { cosignatures: [c.sign(message)] } : {};
}

/** Node-side check of a cosignature (the SDK has its own Web Crypto one). Throws when the runtime cannot check `alg`. */
export function verifyCosignature(alg: string, publicKey: string, message: string, signature: string): boolean {
  const type = SECOND_ALGS[alg];
  if (!type) return false;
  let key: KeyObject;
  try {
    key = createPublicKey({ key: Buffer.from(publicKey, "base64url"), format: "der", type: "spki" });
  } catch {
    if (!runtimeSupports(alg)) throw new Error(`this runtime cannot check ${alg}`);
    return false;
  }
  if (key.asymmetricKeyType !== type) return false;
  try {
    return verify(null, Buffer.from(message, "utf8"), key, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

let cached: Checker | null = null;
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * The code that judged a clearing: @bloom-exchange/core's name, version and a sha256 over its own module files
 * (path and content, sorted: src/*.ts in a checkout, dist/*.js when installed). A bundled deployment, where those
 * files are not on disk, pins its release with BLOOM_EXCHANGE_CHECKER_SHA256; failing both, the hash covers the
 * judging functions' own source as deployed (`judges`).
 */
export function checkerOf(judges: readonly ((...a: never[]) => unknown)[] = []): Checker {
  const pinned = process.env.BLOOM_EXCHANGE_CHECKER_SHA256?.trim().toLowerCase();
  if (pinned && HEX64.test(pinned)) return { name: "bloom-exchange", version: version(), sha256: pinned };
  if (cached) return cached;
  let sha256: string;
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const f = join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (e.isFile() && /\.(ts|js|mjs)$/.test(f) && !f.endsWith(".d.ts")) files.push(f);
      }
    };
    walk(here);
    if (!files.length) throw new Error("no module files");
    const h = createHash("sha256");
    for (const f of files.map((f) => relative(here, f).split(sep).join("/")).sort()) h.update(`${f}\0${createHash("sha256").update(readFileSync(join(here, f))).digest("hex")}\n`);
    sha256 = h.digest("hex");
  } catch {
    sha256 = createHash("sha256").update(judges.map((f) => f.toString()).join("\n")).digest("hex");
  }
  cached = { name: "bloom-exchange", version: version(), sha256 };
  return cached;
}

function version(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return String((JSON.parse(readFileSync(join(dirname(here), "package.json"), "utf8")) as { version?: unknown }).version ?? "0.0.0");
  } catch {
    return "0.0.0";
  }
}
