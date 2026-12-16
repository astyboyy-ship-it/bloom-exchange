import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { cardKeys, cardPin, verifyCertificate, type AgentCard, type SettlementCertificate } from "@bloom-exchange/sdk";
import { run } from "../../sdk/src/cli.ts";
import { GET as cardRoute } from "../src/http/agent-card";
import { canonicalize } from "../src/canonical";
import { sha256Hex, signDigest } from "../src/crypto";
import { cosignerFromPem, exchangeCosigner, newCosigner, parsePin, pinOf, pinText, runtimeSupports, useCosigner } from "../src/agility";
import { rpc, sendParams } from "./fixtures";

/**
 * Pins: the Agent Card publishes the node's post-quantum key inside its signed card, the verifier holds a
 * certificate to that pin (or to one given with --trust-pq), and a node whose key is pinned refuses to mint without
 * it. ML-DSA cases run where this runtime can make ML-DSA keys (Node 24.7+ on OpenSSL 3.5).
 */
const PQ = runtimeSupports("ML-DSA-65");
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const cardOf = async () => (await (await cardRoute(new Request("http://localhost:3000/.well-known/agent-card.json"))).json()) as AgentCard;
const certOf = (task: Record<string, unknown>) => ((task.artifacts as { parts: { data: unknown }[] }[])[0]?.parts[0]?.data ?? null) as SettlementCertificate;
const mint = async () => certOf((await rpc("SendMessage", sendParams())).json.result!);

function resign(cert: SettlementCertificate, patch: Record<string, unknown>, drop: string[] = []): SettlementCertificate {
  const body: Record<string, unknown> = { ...cert, ...patch };
  for (const k of ["digest", "signature", "seal", "cosignatures", ...drop]) delete body[k];
  const digest = sha256Hex(canonicalize(body));
  return { ...body, digest, signature: { ...cert.signature, value: signDigest(digest) }, seal: cert.seal } as SettlementCertificate;
}

const ENV = ["BLOOM_EXCHANGE_PQ_KEY", "BLOOM_EXCHANGE_PQ_KEY_FILE", "BLOOM_EXCHANGE_PQ_ALG", "BLOOM_EXCHANGE_PQ_PIN"];
afterEach(() => {
  useCosigner(undefined);
  for (const k of ENV) delete process.env[k];
});

/** sovereign-init on this same runtime, in a fresh directory. */
function sovereignInit(args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "bloom-sovereign-"));
  const r = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(ROOT, "scripts/sovereign-init.ts"), "--dir", join(dir, "deploy"), ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, LICENSE_SIGNING_SECRET: "" } });
  return { ...r, dir: join(dir, "deploy") };
}

describe("post-quantum pins on BLOOM-XCH certificates", () => {
  it("a card with no post-quantum key publishes no pin, and its certificates verify as before", async () => {
    const card = await cardOf();
    expect(cardPin(card)).toBeNull();
    const r = await verifyCertificate(await mint(), cardKeys(card), { pin: cardPin(card) });
    expect(r.valid).toBe(true);
  });

  it("a pinned issuer's Ed25519-only certificate is refused as a downgrade, legacy or new", async () => {
    const card = await cardOf();
    const pin = { alg: "ML-DSA-65", publicKey: "AAAA" };
    const cert = await mint();
    for (const c of [cert, resign(cert, {}, ["algs", "cosigner_keys", "checker"])]) {
      const r = await verifyCertificate(c, cardKeys(card), { pin });
      expect(r.valid).toBe(false);
      expect(r.checks.signature).toBe(false);
      expect(r.reason).toMatch(/ML-DSA-65 key is pinned, but the object carries no ML-DSA-65 signature: refused as a downgrade/);
    }
  });

  it("a malformed pin on a card is an error, never ignored", async () => {
    const card = await cardOf();
    const ext = card.capabilities!.extensions!.find((e) => e.uri.includes("/settlement/"))!;
    (ext.params as Record<string, unknown>).cosignerPin = "FALCON-512:AAAA";
    expect(() => cardPin(card)).toThrow(/unknown post-quantum algorithm/);
  });

  it("BLOOM_EXCHANGE_PQ_PIN: a node whose key is pinned refuses to sign without that key", async () => {
    process.env.BLOOM_EXCHANGE_PQ_PIN = "ML-DSA-65:AAAA";
    expect(() => exchangeCosigner()).toThrow(/pins a ML-DSA-65 key, but the configured post-quantum key is missing: refusing to sign/);
    process.env.BLOOM_EXCHANGE_PQ_PIN = "not a pin";
    expect(() => exchangeCosigner()).toThrow(/a pin is/);
  });

  it.skipIf(PQ)("sovereign-init --pq fails cleanly where the runtime cannot make the key, and writes nothing", () => {
    const r = sovereignInit(["--pq", "ML-DSA-65"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/cannot make ML-DSA-65 keys.*Nothing was written/);
    expect(existsSync(r.dir)).toBe(false);
    const bad = sovereignInit(["--pq", "FALCON-512"]);
    expect(bad.status).toBe(2);
    expect(bad.stderr).toMatch(/unknown post-quantum algorithm "FALCON-512"/);
    expect(existsSync(bad.dir)).toBe(false);
  });

  describe.skipIf(!PQ)("with a real ML-DSA-65 key (Node 24.7+)", () => {
    it("the card publishes the node's pin inside its signed body, and a pinned certificate with the right key passes", async () => {
      const { cosigner } = newCosigner("ML-DSA-65");
      useCosigner(cosigner);
      const card = await cardOf();
      expect(cardPin(card)).toEqual(pinOf(cosigner));
      const cert = await mint();
      expect((await verifyCertificate(cert, cardKeys(card), { pin: cardPin(card) })).valid).toBe(true);
      const other = newCosigner("ML-DSA-65").cosigner;
      const r = await verifyCertificate(cert, cardKeys(card), { pin: pinOf(other) });
      expect(r.valid).toBe(false);
      expect(r.reason).toMatch(/not the ML-DSA-65 key pinned for this signer/);
      // The pin is covered by the card's own signature: editing it breaks the card.
      const { verifyAgentCard } = await import("@bloom-exchange/sdk");
      const ext = card.capabilities!.extensions!.find((e) => e.uri.includes("/settlement/"))!;
      (ext.params as Record<string, unknown>).cosignerPin = pinText(pinOf(other));
      expect((await verifyAgentCard(card)).valid).toBe(false);
    });

    it("cosignerFromPem reads the algorithm from the key, and refuses a mismatch", () => {
      const { cosigner, pem } = newCosigner("ML-DSA-65");
      expect(cosignerFromPem(null, pem).publicKey).toBe(cosigner.publicKey);
      expect(cosignerFromPem(null, pem).alg).toBe("ML-DSA-65");
      expect(() => cosignerFromPem("ML-DSA-44", pem)).toThrow(/holds a ML-DSA-65 key, not ML-DSA-44/);
    });

    it("keygen → sign → verify from the command line: sovereign-init --pq, BLOOM_EXCHANGE_PQ_KEY_FILE, bloom-verify --trust-pq", async () => {
      const init = sovereignInit(["--pq", "ML-DSA-65"]);
      expect(init.status, init.stderr).toBe(0);
      const pemPath = join(init.dir, "keys", "alpha.pq.pem");
      expect(statSync(pemPath).mode & 0o777).toBe(0o600);
      expect(readdirSync(join(init.dir, "keys")).sort()).toEqual(["alpha-operator.key", "alpha.pq.pem", "beta-operator.key", "beta.pq.pem"]);
      const record = JSON.parse(readFileSync(join(init.dir, "alpha-root-key.public.json"), "utf8")) as { pqPin: string };
      expect(init.stdout).toContain(record.pqPin);
      const pin = parsePin(record.pqPin);
      // Re-running keeps the key (and so the pin) unless --rotate.
      const again = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(ROOT, "scripts/sovereign-init.ts"), "--dir", init.dir, "--pq", "ML-DSA-65"], { encoding: "utf8", env: { ...process.env, LICENSE_SIGNING_SECRET: "" } });
      expect(again.status, again.stderr).toBe(0);
      expect(JSON.parse(readFileSync(join(init.dir, "alpha-root-key.public.json"), "utf8")).pqPin).toBe(record.pqPin);

      // The node signs with the key file, held to its own pin.
      process.env.BLOOM_EXCHANGE_PQ_KEY_FILE = pemPath;
      process.env.BLOOM_EXCHANGE_PQ_PIN = record.pqPin;
      const cert = await mint();
      expect(cert.algs).toEqual(["Ed25519", "ML-DSA-65"]);
      expect(cert.cosigner_keys).toEqual([pin.publicKey]);
      const card = await cardOf();
      const dir = mkdtempSync(join(tmpdir(), "bloom-pq-verify-"));
      writeFileSync(join(dir, "receipt.json"), JSON.stringify(cert));
      writeFileSync(join(dir, "card.json"), JSON.stringify(card));
      writeFileSync(join(dir, "downgrade.json"), JSON.stringify(resign(cert, { algs: ["Ed25519"] }, ["cosigner_keys"])));

      const byCard = await run([join(dir, "receipt.json"), "--card", join(dir, "card.json")]);
      expect(byCard).toMatchObject({ code: 0, out: { valid: true, pqPin: record.pqPin, pinSource: "agent card" } });
      const byFlag = await run([join(dir, "receipt.json"), "--card", join(dir, "card.json"), "--trust-pq", record.pqPin]);
      expect(byFlag).toMatchObject({ code: 0, out: { valid: true, pinSource: "--trust-pq" } });
      const named = await run([join(dir, "receipt.json"), "--card", join(dir, "card.json"), "--trust-pq", `${cert.signature.kid}=${record.pqPin}`]);
      expect(named.code).toBe(0);
      const otherPin = pinText(pinOf(newCosigner("ML-DSA-65").cosigner));
      const wrong = await run([join(dir, "receipt.json"), "--card", join(dir, "card.json"), "--trust-pq", otherPin]);
      expect(wrong.code).toBe(1);
      expect(wrong.out?.reason).toMatch(/not the ML-DSA-65 key pinned/);
      const downgrade = await run([join(dir, "downgrade.json"), "--card", join(dir, "card.json")]);
      expect(downgrade.code).toBe(1);
      expect(downgrade.out?.reason).toMatch(/refused as a downgrade/);
      expect((await run([join(dir, "receipt.json"), "--card", join(dir, "card.json"), "--trust-pq", "FALCON-512:AAAA"])).code).toBe(2);
      expect((await run([join(dir, "receipt.json"), "--card", join(dir, "card.json"), "--trust-pq"])).code).toBe(2);

      // Pinned to this key, the node refuses to mint with another one.
      process.env.BLOOM_EXCHANGE_PQ_KEY_FILE = join(init.dir, "keys", "beta.pq.pem");
      expect(() => exchangeCosigner()).toThrow(/configured post-quantum key is another one: refusing to sign/);
    });
  });
});
