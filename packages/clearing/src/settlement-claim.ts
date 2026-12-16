import { judge, signClaim, type Claim, type ClaimBody, type CheckerEntry, type Signer } from "@bloom-exchange/claim";
import { exchangeKeys, sha256Hex } from "../../core/src/crypto.ts";
import { verifySettlement } from "../../core/src/settlement.ts";
import { commitment, type SealedVault } from "../../core/src/vault.ts";
import type { CounterpartyMandate, InitiatorMandate, SettlementCertificate, Terms } from "../../core/src/types.ts";
import type { Jwk } from "../../sdk/src/types.ts";
import { verifyCertificateSync } from "./certificate-sync.ts";
import { sourceHash } from "./source-hash.ts";

/**
 * The Exchange's bloom-claim/1 adapter: a BLOOM-XCH settlement certificate becomes one signed claim,
 * "deal.within_mandates", that any Bloom product can require and any verifier can re-check offline.
 *
 * The claim embeds the whole certificate in `inputs.certificate`. The checker re-runs, with no model and no network:
 *   certificate_valid   the certificate verifies under the Exchange's published keys: digest, id, round chain,
 *                       Ed25519 signature with crypto-agility, both AP2 proofs (verifyCertificateSync, the SDK
 *                       verifier's synchronous twin)
 *   binds_certificate   the claim is about exactly this certificate (subject.sha256 is its digest) and says true
 *   within_mandates     the terms sit inside both sealed commitments: the certificate's signed compliance says
 *                       within_mandate for both sides (an executive override is NOT within the provider's mandate,
 *                       so it is held), and, when the verifier holds the openings (mandate + salt per side), both
 *                       commitments open and Sovereign's own verifySettlement finds no violation
 *
 * Context the verifier passes:
 *   exchangeKeys     Jwk[]: the Exchange's published Ed25519 keys (cardKeys(agentCard) in the SDK). Without them the
 *                    certificate cannot verify, so a re-run holds and a claim made with them is REJECTED as a
 *                    mismatch: a verifier must say which Exchange it trusts.
 *   mandateOpenings  optional { [certificateId]: { initiator: { mandate, salt }, counterparty: { mandate, salt } } }
 *
 * Honest limit: commitments hide the mandates, so a third party without the openings relies on the Exchange's
 * signed compliance block for "inside both mandates" (the Exchange is a trusted party here, as a clearinghouse is).
 * A party holding the openings gets the independent recomputation; if the Exchange lied, that party's re-run holds
 * where the claim says ADMITTED, and verifyClaim REJECTS the claim.
 */

export const SETTLEMENT_PREDICATE = "deal.within_mandates";
export const SETTLEMENT_SUBJECT_KIND = "settlement-certificate";

export type MandateOpenings = {
  initiator: { mandate: InitiatorMandate; salt: string };
  counterparty: { mandate: CounterpartyMandate; salt: string };
};
export type SettlementContext = { exchangeKeys?: Jwk[]; mandateOpenings?: Record<string, MandateOpenings> };

// The code that judges: this file, the verifier twin, and the core modules whose rules it re-runs.
const JUDGING_SOURCES = [
  "./settlement-claim.ts",
  "./certificate-sync.ts",
  "./source-hash.ts",
  "../../core/src/settlement.ts",
  "../../core/src/vault.ts",
  "../../core/src/canonical.ts",
  "../../core/src/agility.ts",
  "../../core/src/resources.ts",
  "../../core/src/types.ts",
];

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Opens both commitments and re-runs Sovereign's final gate. False on any mismatch or violation. */
function openingsHold(cert: SettlementCertificate, o: MandateOpenings): boolean {
  if (!isObj(o) || !isObj(o.initiator) || !isObj(o.counterparty)) return false;
  if (commitment(sha256Hex, o.initiator.mandate, o.initiator.salt) !== cert.parties.initiator.mandateCommitment) return false;
  if (commitment(sha256Hex, o.counterparty.mandate, o.counterparty.salt) !== cert.parties.counterparty.mandateCommitment) return false;
  const vault = {
    initiator: o.initiator.mandate,
    counterparty: o.counterparty.mandate,
    salts: { initiator: o.initiator.salt, counterparty: o.counterparty.salt },
    guardBand: { initiator: 0, counterparty: 0 },
    allocation: cert.resources?.allocation ?? null,
  } as SealedVault;
  const terms: Terms = { priceUsd: cert.terms.priceUsd, netDays: cert.terms.netDays, slaTier: cert.terms.slaTier };
  // No override: a deal the provider's executive pushed past its mandate is, by definition, not within it.
  return verifySettlement(terms, vault, false).violations.length === 0;
}

function run(claim: ClaimBody, context: Record<string, unknown>) {
  const ctx = context as SettlementContext;
  const inputs = claim.inputs as { certificate?: SettlementCertificate } | undefined;
  const cert = isObj(inputs) && isObj(inputs.certificate) ? (inputs.certificate as SettlementCertificate) : null;
  const keys = Array.isArray(ctx.exchangeKeys) ? ctx.exchangeKeys : [];
  let valid = false;
  let binds = false;
  let within = false;
  if (cert) {
    valid = verifyCertificateSync(cert, keys).valid;
    binds = claim.subject?.kind === SETTLEMENT_SUBJECT_KIND && claim.subject?.sha256 === cert.digest && claim.value === true;
    try {
      const signed = cert.compliance?.initiator === "within_mandate" && cert.compliance?.counterparty === "within_mandate";
      const opening = isObj(ctx.mandateOpenings) ? ctx.mandateOpenings[cert.certificateId] : undefined;
      within = signed && (opening === undefined || openingsHold(cert, opening));
    } catch {
      within = false;
    }
  }
  return {
    checks: [
      { id: "certificate_valid", ok: valid },
      { id: "binds_certificate", ok: binds },
      { id: "within_mandates", ok: within },
    ],
  };
}

export const settlementChecker: CheckerEntry = {
  name: "bloom.exchange.settlement",
  version: "1.0.0",
  sha256: sourceHash(import.meta.url, JUDGING_SOURCES),
  predicates: [SETTLEMENT_PREDICATE],
  run,
};

export type ToClaimOptions = { keys?: Jwk[]; mandateOpenings?: Record<string, MandateOpenings>; at?: string; prev?: string; readers?: ClaimBody["readers"] };

/** The unsigned candidate a certificate becomes, before the checker decides. */
export function certificateCandidate(cert: SettlementCertificate) {
  return {
    subject: { kind: SETTLEMENT_SUBJECT_KIND, sha256: cert.digest, label: cert.certificateId },
    predicate: SETTLEMENT_PREDICATE,
    value: true,
    evidence: [{ sha256: cert.digest, ref: { certificateId: cert.certificateId, chainHead: cert.rounds.chainHead } }],
    inputs: { certificate: cert },
  };
}

/**
 * Turns a certificate into a signed claim. The checker decides the verdict (ADMITTED, or HELD naming the check);
 * the signer only seals what the checker decided. `keys` defaults to this node's own published key, the right
 * choice when the Exchange that minted the certificate issues the claim.
 */
export function certificateToClaim(cert: SettlementCertificate, signer: Signer, opts: ToClaimOptions = {}): Claim {
  const candidate = certificateCandidate(cert);
  const keys = opts.keys ?? [exchangeKeys().jwk];
  const decided = judge(settlementChecker, candidate as Partial<ClaimBody>, { exchangeKeys: keys, mandateOpenings: opts.mandateOpenings });
  return signClaim({ ...candidate, ...(opts.readers && { readers: opts.readers }), ...decided }, signer, { at: opts.at, prev: opts.prev });
}
