import { meetsRequirements, verifyClaim, type CheckerEntry, type Claim, type Requirement, type Status } from "@bloom-exchange/claim";
import type { ClaimsGate, ClaimsGateResult } from "../../core/src/enclave.ts";
import type { ClaimRequirement } from "../../core/src/types.ts";

/**
 * Claims as terms. A mandate may carry `required_claims` (the kernel's Requirement shape); a deal closes only when
 * every requirement is met by a claim that verifies offline right now: good seal, trusted issuer if a list is
 * given, registered checker with the same code hash, and a re-run that reaches the same ADMITTED verdict. A HELD,
 * REJECTED or unchecked claim never counts, whatever its own verdict field says.
 *
 * Time: a requirement { value: { after: "$now" } } is read against the clock the caller passes (the enclave's own
 * clock), so "renew only if the notice deadline is in the future" is decided at close time, not when the claim
 * was signed. The kernel resolves "$now" for `after` only.
 */

export type ClaimSource = {
  /** Claims offered for this deal: sealed bloom-claim/1 objects, from either side or a third party. */
  claims: unknown[];
  /** The checker registry the verifier trusts (e.g. registry(settlementChecker, contractChecker, gateChecker)). */
  checkers: Map<string, CheckerEntry>;
  /** What the checkers need to re-run (contract pages, the Exchange's keys, ...). */
  context?: Record<string, unknown>;
  /** When given, a claim from any other issuer is REJECTED. */
  trustedIssuers?: string[];
};

/** Verifies every offered claim once. The result feeds meetsRequirements, which never re-trusts a verdict field. */
export function verifiedClaims(src: ClaimSource): { claim: Claim; status: Status }[] {
  return src.claims.map((c) => ({ claim: c as Claim, status: verifyClaim(c, { checkers: src.checkers, context: src.context ?? {}, trustedIssuers: src.trustedIssuers }).status }));
}

/** Whether a deal with these requirements may close now, and if not, which requirement is missing and why. */
export function dealMayClose(requirements: readonly (ClaimRequirement | Requirement)[], src: ClaimSource, now: Date): ClaimsGateResult & { used: string[] } {
  const r = meetsRequirements(requirements as Requirement[], verifiedClaims(src), { now: now.toISOString() });
  return { ok: r.ok, missing: r.missing.map((m) => ({ requirement: m.requirement as ClaimRequirement, reason: m.reason })), used: r.used };
}

/** A gate for the enclave's RunDeps.claimsGate: the same check, run at the moment the room decides to close. */
export function claimsGate(src: ClaimSource): ClaimsGate {
  return (requirements, { now }) => {
    const { ok, missing } = dealMayClose(requirements, src, now);
    return { ok, missing };
  };
}
