# @bloom-exchange/clearing (private, opt-in)

Exchange modules built on the shared `bloom-claim/1` kernel (`@bloom-exchange/claim`, never edited here). Nothing
in this package changes how a room negotiates or settles by default: each module is used only by code that imports
it. The rule everywhere: models, agents and readers only propose; a fixed offline verifier decides.

| Module | What it does |
|---|---|
| `settlement-claim.ts` | A BLOOM-XCH settlement certificate becomes a signed `deal.within_mandates` claim. Checker `bloom.exchange.settlement` re-verifies the embedded certificate and checks the terms sit inside both sealed commitments. |
| `terms.ts` | Claims as terms: `claimsGate()` for the enclave's `RunDeps.claimsGate`, and `dealMayClose()` for any other close decision. A mandate's `required_claims` are met only by claims that verify offline at close time. |
| `certificate-sync.ts` | A synchronous node:crypto twin of the SDK's `verifyCertificate` (a kernel checker must be synchronous). A test pins it to the SDK verifier's results. |

## Settlement claims

```ts
import { certificateToClaim, settlementChecker } from "@bloom-exchange/clearing";
import { registry, verifyClaim } from "@bloom-exchange/claim";

const claim = certificateToClaim(certificate, signer);              // ADMITTED, or HELD:<check>
verifyClaim(claim, { checkers: registry(settlementChecker), context: { exchangeKeys: cardKeys(agentCard) } });
```

Checks, in order: `certificate_valid`, `binds_certificate`, `within_mandates`. An executive override is not within
the provider's mandate, so such a certificate's claim is held. A verifier holding the mandate openings (mandate and
salt per side, `context.mandateOpenings[certificateId]`) gets an independent recomputation with Sovereign's own
`verifySettlement`; without them it relies on the Exchange's signed compliance block, so the Exchange is a trusted
party here, as a clearinghouse is.

Built and tested against locally minted certificates (sandbox keys), not verified against a live Exchange node.

## Claims as terms

A mandate (either side) may carry `required_claims`, the kernel's Requirement shape:

```ts
{ ...buyerMandate, required_claims: [
  { predicate: "contract.notice_deadline", subject_sha256: contractHash, value: { after: "$now" }, label: "notice deadline still ahead" },
  { predicate: "tests.pass", subject_sha256: treeHash, value: { eq: true }, label: "Gate attestation PROVEN" },
] }
await runEnclave(rec, { apex, claimsGate: claimsGate({ claims, checkers, context, trustedIssuers }) });
```

- A mandate without `required_claims` clears exactly as before; the gate is never consulted.
- With them, agreed terms close only when every requirement is met by a claim that verifies now (seal, issuer,
  checker hash, same verdict on re-run). Otherwise the task holds as `claims_missing`, and the operator detail
  names each missing requirement and why. `retryClaimsMissing(rec, deps)` re-checks later (for example once a
  Gate attestation is PROVEN) and closes the same agreed terms by the usual rule, without renegotiating.
- Fail closed: a requirement with no gate configured, a gate that throws, or a gate whose answer contradicts
  itself holds the deal. An executive override cannot settle a missing claim.
- `$now` is read from the enclave's clock at close time. The kernel resolves `$now` for `after` only.
- The relay does not run this check: it never sees mandates (they stay sealed at the agent's edge), so an edge
  agent calls `dealMayClose()` itself before it ACCEPTs.

The E2 tests use small synthetic fixture checkers for `contract.notice_deadline` and `tests.pass`; the real
checkers live in Bloom Ledger and Bloom Gate.
