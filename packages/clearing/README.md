# @bloom-exchange/clearing (private, opt-in)

Exchange modules built on the shared `bloom-claim/1` kernel (`@bloom-exchange/claim`, never edited here). Nothing
in this package changes how a room negotiates or settles by default: each module is used only by code that imports
it. The rule everywhere: models, agents and readers only propose; a fixed offline verifier decides.

| Module | What it does |
|---|---|
| `settlement-claim.ts` | A BLOOM-XCH settlement certificate becomes a signed `deal.within_mandates` claim. Checker `bloom.exchange.settlement` re-verifies the embedded certificate and checks the terms sit inside both sealed commitments. |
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
