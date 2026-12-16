import { canonicalize } from "./canonical.ts";
import { sha256HexOf } from "./bytes.ts";
import { AgentKey, PUBKEY, SIGNATURE, verifyEd25519 } from "./agent-key.ts";
import { agilityProblems, PRIMARY_ALG, type Pin } from "./agility.ts";
import { commitmentOf, withinMandate, type MandateOpening } from "./mandate.ts";
import { authString, EMPTY_BODY_SHA256 } from "./relay-auth.ts";
import { verifyInclusion } from "./merkle.ts";

/**
 * The Bloom relay protocol: rooms, their hash-chained event transcript, and the dual-signed receipt. Both the relay
 * and every edge use these exact functions, so a receipt draft or a transcript hash is computed identically on
 * both sides and either party can check the other.
 *
 * State machine (enforced by the relay, re-checkable from the transcript):
 *   PROPOSED  -> COUNTERED | ACCEPTED | REJECTED | EXPIRED
 *   COUNTERED -> COUNTERED (until maxRounds counters) | ACCEPTED | REJECTED | EXPIRED
 *   ACCEPTED  -> CLEARED   (only on a valid, dual-signed canonical receipt)
 */
export type RoomStatus = "PROPOSED" | "COUNTERED" | "ACCEPTED" | "REJECTED" | "EXPIRED" | "CLEARED";
export const TERMINAL: readonly RoomStatus[] = ["REJECTED", "EXPIRED", "CLEARED"];
export type RoomEventType = "PROPOSE" | "COUNTER" | "ACCEPT" | "REJECT" | "SIGN" | "CLEAR" | "EXPIRE";

export type Party = { pubkey: string; mandateCommitment: string | null };

/**
 * One move. `by` is the author's public key ("relay" only for EXPIRE). `auth` is the author's own request
 * signature over the exact raw body, so anyone can check every move was made by that key: the relay cannot forge
 * a move, only refuse one.
 */
export type RoomEvent = {
  roomId: string;
  seq: number;
  type: RoomEventType;
  by: string;
  body: Record<string, unknown>;
  at: string;
  prevHash: string;
  hash: string;
  auth: { method: string; path: string; timestamp: string; nonce: string; signature: string; raw: string } | null;
};

export type Room = {
  id: string;
  /** The relay's public origin: part of every receipt, so a receipt names where it cleared. */
  relay: string;
  intentId: string;
  vertical: string;
  status: RoomStatus;
  buyer: Party;
  seller: Party;
  lastOffer: { terms: Record<string, unknown>; priceAtomic: string; currency: string; by: string; seq: number } | null;
  /** COUNTER events so far. */
  rounds: number;
  maxRounds: number;
  openedAt: string;
  expiresAt: string;
  accepted: { terms: Record<string, unknown>; priceAtomic: string; currency: string; at: string; eventHash: string } | null;
  signatures: { buyer?: PartySignature; seller?: PartySignature };
  receiptHash: string | null;
  transcriptHead: string;
  seq: number;
};

export const GENESIS_HASH = "0".repeat(64);

export function eventHash(e: Pick<RoomEvent, "roomId" | "seq" | "type" | "by" | "body" | "at" | "prevHash">): Promise<string> {
  return sha256HexOf(canonicalize({ domain: "bloom-room-event/1", roomId: e.roomId, seq: e.seq, type: e.type, by: e.by, body: e.body, at: e.at, prevHash: e.prevHash }));
}

/**
 * Re-checks a transcript end to end: the hash chain, and each authored move's request signature over its raw
 * body (and that the raw body is the body the chain hashed). Returns the first problem, or null.
 */
export async function verifyTranscript(events: RoomEvent[]): Promise<string | null> {
  let prev = GENESIS_HASH;
  for (const [i, e] of events.entries()) {
    if (e.seq !== i + 1) return `event ${e.seq}: out of sequence`;
    if (e.prevHash !== prev) return `event ${e.seq}: broken chain`;
    if ((await eventHash(e)) !== e.hash) return `event ${e.seq}: hash mismatch`;
    prev = e.hash;
    if (e.type === "EXPIRE") {
      if (e.by !== "relay" || e.auth) return `event ${e.seq}: only the relay records expiry`;
      continue;
    }
    if (!e.auth || !PUBKEY.test(e.by)) return `event ${e.seq}: unsigned move`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(e.auth.raw);
    } catch {
      return `event ${e.seq}: raw body is not JSON`;
    }
    if (canonicalize(parsed) !== canonicalize(e.body)) return `event ${e.seq}: raw body differs from the recorded body`;
    const bodyHash = e.auth.raw ? await sha256HexOf(e.auth.raw) : EMPTY_BODY_SHA256;
    if (!(await verifyEd25519(e.by, e.auth.signature, authString(e.auth.method, e.auth.path, e.auth.timestamp, e.auth.nonce, bodyHash)))) return `event ${e.seq}: signature does not verify`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------------------------------------

export const RECEIPT_VERSION = "bloom-relay-receipt/1";

export type RelayReceipt = {
  version: typeof RECEIPT_VERSION;
  relay: string;
  roomId: string;
  intentId: string;
  vertical: string;
  buyer: { pubkey: string; mandateCommitment: string };
  seller: { pubkey: string; mandateCommitment: string };
  terms: Record<string, unknown>;
  priceAtomic: string;
  currency: string;
  rounds: number;
  openedAt: string;
  acceptedAt: string;
  /** Hash of the ACCEPT event: the receipt binds the whole transcript up to acceptance. */
  transcriptHead: string;
};

/** The receipt both parties sign once a room is ACCEPTED. Deterministic: every edge derives the same one. */
export function receiptDraft(room: Room): RelayReceipt {
  if (!room.accepted) throw new Error("receiptDraft: the room has not been accepted");
  if (!room.buyer.mandateCommitment || !room.seller.mandateCommitment) throw new Error("receiptDraft: both mandate commitments are required");
  return {
    version: RECEIPT_VERSION,
    relay: room.relay,
    roomId: room.id,
    intentId: room.intentId,
    vertical: room.vertical,
    buyer: { pubkey: room.buyer.pubkey, mandateCommitment: room.buyer.mandateCommitment },
    seller: { pubkey: room.seller.pubkey, mandateCommitment: room.seller.mandateCommitment },
    terms: room.accepted.terms,
    priceAtomic: room.accepted.priceAtomic,
    currency: room.accepted.currency,
    rounds: room.rounds,
    openedAt: room.openedAt,
    acceptedAt: room.accepted.at,
    transcriptHead: room.accepted.eventHash,
  };
}

/** The figure a negotiation moves: the unit price for inference terms, the total otherwise (as in @bloom-exchange/schemas). */
export function offerPrice(terms: Record<string, unknown>): { priceAtomic: string; currency: string } {
  const price = terms.vertical === "api.inference" ? terms.unitPriceAtomic : terms.totalPriceAtomic;
  return { priceAtomic: typeof price === "string" ? price : "", currency: typeof terms.currency === "string" ? terms.currency : "" };
}

/**
 * Rebuilds the receipt from the signed transcript alone, trusting the relay only for the room's public metadata
 * (origin, intent, vertical, party keys), which an edge can check against the intent it answered. An edge signs
 * only if this equals `receiptDraft(room)`: a relay that misreports the accepted terms gets no signature.
 */
export async function receiptFromTranscript(room: Pick<Room, "relay" | "id" | "intentId" | "vertical" | "buyer" | "seller">, events: RoomEvent[]): Promise<RelayReceipt> {
  const problem = await verifyTranscript(events);
  if (problem) throw new Error(`transcript: ${problem}`);
  const acceptAt = events.findIndex((e) => e.type === "ACCEPT");
  if (acceptAt < 0) throw new Error("transcript: no ACCEPT");
  const before = events.slice(0, acceptAt);
  const offers = before.filter((e) => e.type === "PROPOSE" || e.type === "COUNTER");
  const last = offers.at(-1);
  if (!last || events[0]?.type !== "PROPOSE") throw new Error("transcript: no offer before ACCEPT");
  const terms = last.body.terms as Record<string, unknown>;
  const commitmentOfParty = (pubkey: string) => {
    const first = events.slice(0, acceptAt + 1).find((e) => e.by === pubkey && typeof e.body.mandateCommitment === "string");
    return (first?.body.mandateCommitment as string | undefined) ?? null;
  };
  const buyerC = commitmentOfParty(room.buyer.pubkey);
  const sellerC = commitmentOfParty(room.seller.pubkey);
  if (!buyerC || !sellerC) throw new Error("transcript: a mandate commitment is missing");
  const accept = events[acceptAt];
  return {
    version: RECEIPT_VERSION,
    relay: room.relay,
    roomId: room.id,
    intentId: room.intentId,
    vertical: room.vertical,
    buyer: { pubkey: room.buyer.pubkey, mandateCommitment: buyerC },
    seller: { pubkey: room.seller.pubkey, mandateCommitment: sellerC },
    terms,
    ...offerPrice(terms),
    rounds: before.filter((e) => e.type === "COUNTER").length,
    openedAt: events[0].at,
    acceptedAt: accept.at,
    transcriptHead: accept.hash,
  };
}

export const receiptHash = (r: RelayReceipt): Promise<string> => sha256HexOf(canonicalize(r));
export const receiptSigningInput = (hash: string) => `BLOOM-RELAY-RECEIPT-v1\n${hash}`;
export const signReceipt = (key: AgentKey, hash: string): Promise<string> => key.sign(receiptSigningInput(hash));
export const verifyReceiptSignature = (pubkey: string, hash: string, signature: string): Promise<boolean> => verifyEd25519(pubkey, signature, receiptSigningInput(hash));

/**
 * Crypto-agility for relay receipts (bloom-sig agility, version 1, per party). Each party's entry in `signatures`
 * is either a bare Ed25519 signature over receiptSigningInput(hash) (a receipt signed before these fields; verified
 * exactly as before), or an object:
 *   signature       Ed25519 over receiptSigningInputV2(hash, { algs, cosigner_keys }), so the party's own key binds
 *                   its algorithm list and post-quantum key and neither can be swapped or dropped by anyone else
 *   algs            ["Ed25519"] or ["Ed25519", <post-quantum algorithm>]
 *   cosigner_keys   the post-quantum key's SPKI DER, base64url (when algs has a second entry)
 *   cosignatures    that key's signature over the same v2 string (when algs has a second entry)
 * The buyer and the seller choose independently. An unknown algorithm, a stripped cosignature and, for a party
 * whose post-quantum key the verifier has pinned, an entry without it are refused.
 */
export type AgileReceiptSignature = { signature: string; algs: string[]; cosigner_keys?: string[]; cosignatures?: string[] };
export type PartySignature = string | AgileReceiptSignature;
/** A post-quantum signer for a party's receipt signature (core's Cosigner fits). */
export type ReceiptCosigner = { readonly alg: string; readonly publicKey: string; sign(message: string): string | Promise<string> };

export const receiptSigningInputV2 = (hash: string, agility: { algs: string[]; cosigner_keys?: string[] }) =>
  `BLOOM-RELAY-RECEIPT-v2\n${hash}\n${canonicalize(agility.cosigner_keys ? { algs: agility.algs, cosigner_keys: agility.cosigner_keys } : { algs: agility.algs })}`;

/**
 * Signs a receipt hash with the party's Ed25519 key and, given a cosigner, its post-quantum key too. With `pin`
 * (this party's own published pin), refuses to sign without the matching cosigner, so a pinned party never emits
 * a signature its counterparties would refuse as a downgrade.
 */
export async function signReceiptAgile(key: AgentKey, hash: string, opts: { cosigner?: ReceiptCosigner | null; pin?: Pin | null } = {}): Promise<AgileReceiptSignature> {
  const c = opts.cosigner ?? null;
  if (opts.pin && (!c || c.alg !== opts.pin.alg || c.publicKey !== opts.pin.publicKey)) throw new Error(`this party's ${opts.pin.alg} key is pinned; refusing to sign without that key`);
  const agility = c ? { algs: [PRIMARY_ALG, c.alg], cosigner_keys: [c.publicKey] } : { algs: [PRIMARY_ALG] };
  const message = receiptSigningInputV2(hash, agility);
  return { signature: await key.sign(message), ...agility, ...(c && { cosignatures: [await c.sign(message)] }) };
}

const ENTRY_FIELDS = ["algs", "cosigner_keys", "cosignatures", "signature"];

/** Problems with one party's signature entry over `hash` (empty when it verifies). `pin`: that party's pinned key. */
export async function partySignatureProblems(pubkey: string, hash: string, entry: unknown, pin?: Pin | null): Promise<string[]> {
  if (typeof entry === "string") {
    if (!SIGNATURE.test(entry) || !(await verifyReceiptSignature(pubkey, hash, entry))) return ["the Ed25519 signature does not verify"];
    return pin ? [`this party's ${pin.alg} key is pinned, but the signature carries no ${pin.alg} signature: refused as a downgrade`] : [];
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return ["missing"];
  const e = entry as Record<string, unknown>;
  const unknown = Object.keys(e).filter((k) => !ENTRY_FIELDS.includes(k));
  if (unknown.length) return [`unknown field ${unknown.map((k) => `"${k}"`).join(", ")}: refused`];
  if (!Array.isArray(e.algs)) return ["an object signature must list its algs"];
  if (typeof e.signature !== "string" || !SIGNATURE.test(e.signature)) return ["signature: expected an Ed25519 signature, base64url"];
  if (e.cosigner_keys !== undefined && !(Array.isArray(e.cosigner_keys) && e.cosigner_keys.every((k) => typeof k === "string"))) return ["cosigner_keys: expected a list of base64url keys"];
  if (!e.algs.every((a) => typeof a === "string")) return ["algs: expected algorithm names"];
  const message = receiptSigningInputV2(hash, { algs: e.algs as string[], ...(e.cosigner_keys !== undefined && { cosigner_keys: e.cosigner_keys as string[] }) });
  if (!(await verifyEd25519(pubkey, e.signature, message))) return ["the Ed25519 signature does not verify over this receipt and its algorithm list"];
  return agilityProblems(e, message, pin);
}

/** The algorithms a party's entry signed with: ["Ed25519"] for a bare signature. */
export const partyAlgs = (entry: unknown): string[] =>
  entry && typeof entry === "object" && Array.isArray((entry as { algs?: unknown }).algs) ? ((entry as { algs: unknown[] }).algs.filter((a) => typeof a === "string") as string[]) : [PRIMARY_ALG];

/** What GET /v1/receipts/:hash returns: everything needed to verify the receipt offline. */
export type ReceiptPayload = {
  hash: string;
  receipt: RelayReceipt;
  signatures: { buyer: PartySignature; seller: PartySignature };
  clearedAt: string;
  revoked: boolean;
  ledger: { leafIndex: number; treeSize: number; root: string; proof: string[] };
};

export type ReceiptCheck = "pass" | "fail";
export type ReceiptVerification = {
  /** The cryptographic checks all pass and the receipt is not revoked. */
  valid: boolean;
  checks: {
    canonicalHash: ReceiptCheck;
    buyerSignature: ReceiptCheck;
    sellerSignature: ReceiptCheck;
    /** "sealed": the mandates were not opened, so the bounds are committed to but not shown. */
    mandateBounds: ReceiptCheck | "sealed";
    /** "unavailable": no ledger proof was supplied (for example, a pasted receipt with no relay to ask). */
    ledgerInclusion: ReceiptCheck | "unavailable";
  };
  revoked: boolean;
  /** The algorithms each party signed with: ["Ed25519"], or ["Ed25519", <post-quantum algorithm>]. */
  algorithms: { buyer: string[]; seller: string[] };
  problems: string[];
};

/**
 * Verifies a receipt with no trust in the relay: canonical hash, both Ed25519 signatures, the Merkle inclusion
 * proof (when given) and, for each mandate opening supplied, that it opens that party's commitment and that the
 * cleared price sits inside it.
 */
export async function verifyRelayReceipt(
  input: { receipt: RelayReceipt; signatures: { buyer?: PartySignature; seller?: PartySignature }; hash?: string; ledger?: ReceiptPayload["ledger"] | null; revoked?: boolean },
  openings: MandateOpening[] = [],
  opts: { pins?: { buyer?: Pin | null; seller?: Pin | null } } = {},
): Promise<ReceiptVerification> {
  const problems: string[] = [];
  const r = input.receipt;
  const hash = await receiptHash(r).catch(() => "");
  const canonicalHash: ReceiptCheck = hash && (!input.hash || input.hash === hash) && r?.version === RECEIPT_VERSION ? "pass" : "fail";
  if (canonicalHash === "fail") problems.push(r?.version !== RECEIPT_VERSION ? "unknown receipt version" : "the receipt does not hash to the stated hash");
  const party = async (role: "buyer" | "seller"): Promise<ReceiptCheck> => {
    const entry = input.signatures?.[role];
    const found = !hash || !entry ? ["missing"] : await partySignatureProblems(r[role]?.pubkey, hash, entry, opts.pins?.[role]);
    if (!found.length) return "pass";
    problems.push(found.length === 1 && (found[0] === "missing" || found[0] === "the Ed25519 signature does not verify") ? `the ${role}'s signature does not verify` : `the ${role}'s signature: ${found.join("; ")}`);
    return "fail";
  };
  const buyerSignature = await party("buyer");
  const sellerSignature = await party("seller");

  let mandateBounds: ReceiptVerification["checks"]["mandateBounds"] = "sealed";
  for (const o of openings) {
    const party = o.mandate?.role === "buyer" ? r.buyer : o.mandate?.role === "seller" ? r.seller : null;
    const opens = party && (await commitmentOf(o).catch(() => "")) === party.mandateCommitment;
    const inside = opens && o.mandate.vertical === r.vertical && withinMandate(r.priceAtomic, r.currency, o.mandate);
    if (!inside) {
      mandateBounds = "fail";
      problems.push(opens ? `the cleared price is outside the ${o.mandate.role}'s mandate` : "a mandate opening does not match its commitment");
    } else if (mandateBounds !== "fail") mandateBounds = "pass";
  }

  let ledgerInclusion: ReceiptVerification["checks"]["ledgerInclusion"] = "unavailable";
  if (input.ledger) {
    const l = input.ledger;
    ledgerInclusion = hash && (await verifyInclusion(hash, l.leafIndex, l.treeSize, l.proof, l.root)) ? "pass" : "fail";
    if (ledgerInclusion === "fail") problems.push("the Merkle inclusion proof does not verify");
  }
  const revoked = input.revoked === true;
  if (revoked) problems.push("the relay marks this receipt revoked");
  const checks = { canonicalHash, buyerSignature, sellerSignature, mandateBounds, ledgerInclusion };
  const valid = canonicalHash === "pass" && buyerSignature === "pass" && sellerSignature === "pass" && mandateBounds !== "fail" && ledgerInclusion !== "fail" && !revoked;
  return { valid, checks, revoked, algorithms: { buyer: partyAlgs(input.signatures?.buyer), seller: partyAlgs(input.signatures?.seller) }, problems };
}
