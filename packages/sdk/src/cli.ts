#!/usr/bin/env node
/**
 * bloom-verify: offline verification of a BLOOM-XCH settlement certificate.
 *
 *   npx @bloom-exchange/sdk verify receipt.json   without installing (the bin is bloom-verify once installed)
 *   bloom-verify receipt.json                     keys from the issuer's published Agent Card
 *   bloom-verify receipt.json --card card.json    air-gapped: keys from a saved Agent Card
 *   cat receipt.json | bloom-verify -             read the receipt from stdin
 *   bloom-verify receipt.json --json              machine-readable result
 *   bloom-verify receipt.json --trust-pq ML-DSA-65:<spki-base64url>
 *                                                 pins the issuer's post-quantum key out of band: a certificate
 *                                                 without that key's cosignature is refused as a downgrade. With
 *                                                 several keys on the card, name the key: --trust-pq <kid>=ALG:key
 *                                                 (repeatable). Without the flag, the card's own signed
 *                                                 cosignerPin, when it publishes one, is the pin.
 *
 * Accepts a bare certificate or any JSON that contains one under "certificate" (an enclave export).
 * Checks: canonical digest, certificate id, round hash chain, Ed25519 signature (and any post-quantum
 * cosignature, which must match the pin when there is one), both AP2 credential proofs, and that the Agent Card
 * supplying the keys verifies against its own published key.
 * Exit codes: 0 valid · 1 invalid · 2 usage or input error.
 */
import { readFile } from "node:fs/promises";
import { cardKeys, cardPin, verifyAgentCard, verifyCertificate } from "./verify.ts";
import { pinsFromFlags, pinText, type Pin } from "./agility.ts";
import type { AgentCard, SettlementCertificate } from "./types.ts";

const USAGE = "usage: bloom-verify <receipt.json | -> [--card <agent-card.json | url>] [--trust-pq [<kid>=]ALG:<spki-base64url>]… [--json]\n       npx @bloom-exchange/sdk verify <receipt.json> [--card …] [--trust-pq …] [--json]";

type Outcome = {
  valid: boolean;
  certificateId: string | null;
  issuer: string | null;
  keySource: string | null;
  cardValid: boolean | null;
  /** The issuer's post-quantum pin the certificate was held to ("ALG:key"), and where it came from. */
  pqPin: string | null;
  pinSource: "--trust-pq" | "agent card" | null;
  checks: Record<string, boolean>;
  reason?: string;
};

async function readSource(src: string): Promise<string> {
  if (src === "-") {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }
  if (/^https?:\/\//.test(src)) {
    const r = await fetch(src, { headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error(`${src} answered ${r.status}`);
    return r.text();
  }
  return readFile(src, "utf8");
}

function extractCertificate(doc: unknown): SettlementCertificate | null {
  if (!doc || typeof doc !== "object") return null;
  const o = doc as Record<string, unknown>;
  if (typeof o.certificateId === "string" && o.signature && o.rounds) return o as unknown as SettlementCertificate;
  if (o.certificate && typeof o.certificate === "object") return extractCertificate(o.certificate);
  return null;
}

export async function run(rawArgv: string[]): Promise<{ code: number; out: Outcome | null; message?: string }> {
  // `npx @bloom-exchange/sdk verify receipt.json` and `bloom-verify receipt.json` are the same command.
  const argv = rawArgv[0] === "verify" ? rawArgv.slice(1) : rawArgv;
  let cardSrc: string | undefined;
  const trustPq: string[] = [];
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--card" || a === "--trust-pq") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) return { code: 2, out: null, message: USAGE };
      if (a === "--card") cardSrc = v;
      else trustPq.push(v);
    } else if (!a.startsWith("--")) positional.push(a);
  }
  const receiptSrc = positional[0];
  if (!receiptSrc) return { code: 2, out: null, message: USAGE };

  let cert: SettlementCertificate | null;
  try {
    cert = extractCertificate(JSON.parse(await readSource(receiptSrc)));
  } catch (err) {
    return { code: 2, out: null, message: `cannot read receipt: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!cert) return { code: 2, out: null, message: "no BLOOM-XCH certificate found in the input" };

  const source = cardSrc ?? cert.issuer?.agentCard;
  if (!source) return { code: 2, out: null, message: "the certificate names no issuer Agent Card; pass --card" };
  let card: AgentCard;
  try {
    card = JSON.parse(await readSource(source)) as AgentCard;
  } catch (err) {
    return { code: 2, out: null, message: `cannot load Agent Card from ${source}: ${err instanceof Error ? err.message : String(err)}` };
  }
  const cardCheck = await verifyAgentCard(card);
  const keys = cardKeys(card);
  let pin: Pin | null;
  let pinSource: Outcome["pinSource"] = null;
  try {
    const flagged = pinsFromFlags(trustPq, keys.map((k) => k.kid));
    if (trustPq.length) {
      pin = flagged.get(cert.signature?.kid) ?? null;
      pinSource = "--trust-pq";
      // A pin for another key on the card says nothing about this certificate's key; fall back to the card's.
      if (!pin) ({ pin, pinSource } = fromCard(card));
    } else ({ pin, pinSource } = fromCard(card));
  } catch (err) {
    return { code: 2, out: null, message: err instanceof Error ? err.message : String(err) };
  }
  const result = await verifyCertificate(cert, keys, { pin });
  const valid = result.valid && cardCheck.valid;
  const out: Outcome = {
    valid,
    certificateId: cert.certificateId ?? null,
    issuer: cert.issuer?.name ?? null,
    keySource: source,
    cardValid: cardCheck.valid,
    pqPin: pin ? pinText(pin) : null,
    pinSource: pin ? pinSource : null,
    checks: { ...result.checks, agentCard: cardCheck.valid },
    ...(!valid && { reason: !cardCheck.valid ? "the Agent Card supplying the keys does not verify" : result.reason }),
  };
  return { code: valid ? 0 : 1, out };
}

function fromCard(card: AgentCard): { pin: Pin | null; pinSource: Outcome["pinSource"] } {
  const pin = cardPin(card);
  return { pin, pinSource: pin ? "agent card" : null };
}

function render(o: Outcome): string {
  const mark = (ok: boolean) => (ok ? "✓" : "✗");
  const rows = Object.entries(o.checks).map(([k, ok]) => `  ${mark(ok)} ${k}`);
  return [`${o.valid ? "VALID" : "INVALID"}  ${o.certificateId ?? "(no id)"}`, `  issuer  ${o.issuer ?? "?"}`, `  keys    ${o.keySource}`, ...(o.pqPin ? [`  pq pin  ${o.pqPin.slice(0, o.pqPin.indexOf(":"))} (from ${o.pinSource})`] : []), ...rows, ...(o.reason ? [`  reason  ${o.reason}`] : [])].join("\n");
}

// Run only when executed directly (the module is also imported by tests).
const direct = process.argv[1] && /cli\.(t|j)s$/.test(process.argv[1]);
if (direct) {
  const argv = process.argv.slice(2);
  void run(argv).then(({ code, out, message }) => {
    if (message) console.error(message);
    if (out) console.log(argv.includes("--json") ? JSON.stringify(out, null, 2) : render(out));
    process.exit(code);
  });
}
