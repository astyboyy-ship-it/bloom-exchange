# @bloom-exchange/clearing (private, opt-in)

Exchange modules built on the shared `bloom-claim/1` kernel (`@bloom-exchange/claim`, never edited here). Nothing
in this package changes how a room negotiates or settles by default: each module is used only by code that imports
it. The rule everywhere: models, agents and readers only propose; a fixed offline verifier decides.

| Module | What it does |
|---|---|
| `settlement-claim.ts` | A BLOOM-XCH settlement certificate becomes a signed `deal.within_mandates` claim. Checker `bloom.exchange.settlement` re-verifies the embedded certificate and checks the terms sit inside both sealed commitments. |
| `terms.ts` | Claims as terms: `claimsGate()` for the enclave's `RunDeps.claimsGate`, and `dealMayClose()` for any other close decision. A mandate's `required_claims` are met only by claims that verify offline at close time. |
| `clear.ts` | Instant clearing: sealed intents (the relay's own `bloom-mandate/1` commitments), the overlap check, the even-split pair rule, McAfee's trade-reduction double auction for a batch, and the Nash bargaining point for scored multi-issue terms. |
| `models/registry.json`, `models/registry.ts` | The model registry as config (id, family, provider, version, price, roles) and the per-role router: role -> { primary, second }, second always from another family (enforced in code). `readersFor()` writes model id@version into a claim's readers. |
| `release-gate.ts`, `scripts/release-gate.ts` | The replay release gate: promote a candidate for a role only if verified answers rise at the same or lower verified error and cost. |
| `reputation.ts` | Reputation from signed relay receipts and settlement claims: distinct counterparties and witnessed settled value, ignoring self-dealing, self-issued, duplicate and unverifiable evidence. |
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

## Instant clearing

- `clearPair(buyer, seller, rule?)`: one step. Overlap by at least 2 atomic units clears at the even split, strictly
  inside both limits. No overlap, or an overlap so thin that any price would equal someone's limit, falls back to the
  negotiation room. The log line carries commitments, rule, outcome and price; never a limit.
- Even split lets each party compute the other's limit from the price (other = 2 * price - own). The opt-in
  `"random-in-overlap"` rule draws the price from both salts instead, so each party learns only a bound.
- `clearBatch(buyers, sellers)`: McAfee (1992). Truthful in dominant strategies (a brute-force test checks it on small
  markets), individually rational, no deficit; at most the least valuable trade is lost. Under trade reduction the
  price equals the excluded marginal participants' limits: that disclosure is what makes the rule truthful.
- `nashTerms(a, b)`: Nash (1950) bargaining point over weighted, linear, range-normalized scores, searched exactly.
- v1 trust model: the clearer sees both openings, so it is a trusted party, as a clearinghouse is. Hardware
  attestation, then a two-party secure comparison, can remove that later; nothing here claims it.

Built and tested on synthetic seeded intents; not wired into the live relay.

## Model registry and release gate

```
npm run release:gate -- --role negotiator --candidate fixture-fast \
  --registry packages/clearing/fixtures/registry.example.json --limit 40 [--apply] [--json]
```

- Suites in this repo: the 300 seeded randomized enclaves (core's settlement-safety generator) and the Shield attack
  corpus (core's INJECTION fixture, kept equal by a test), both for the negotiator role. A case is a verified answer
  only when its certificate becomes a `deal.within_mandates` claim the E1 checker ADMITS with both mandate openings;
  an error is a certificate the checker will not admit, or a private figure (floor, cost basis, effective floor,
  auto-settle ceiling, reserve) in any provider message, found independently of the room's own scrubber.
- External, listed and skipped: CUAD dev (17 contracts, reader role, Asty's laptop) and Boundary's scenarios
  (mandate drafter, bloom-boundary). The reader, Shield judge and mandate drafter roles have no in-repo suite, so
  the gate keeps their primary.
- Refused outright: any suite whose id or path names a blind or held-out set.
- Providers are fixtures only (`fixtures/replay-profiles.json`, synthetic, not measurements). No model API is
  called; live replays cost real tokens and are not wired here.
- What the in-repo suites show: on the negotiator role, verified answers do not move with the model (Sovereign's
  clamps and the deterministic acceptance rule decide what settles), so promotion there turns on errors and cost.
  Coverage gains from a better model show up on reader suites, which live outside this repo.
- The registry is not read by the running Exchange yet (`live-model.ts` keeps its env-based choice): adding it
  changes no default behaviour.

Built and tested against fixtures, not verified against live models.

## Reputation

`reputation({ receipts, claims }, opts)` scores each identity as the sum over distinct counterparties of
1 + log10(1 + witnessed settled USD with that counterparty). A fact counts only if it verifies (the SDK's
`verifyRelayReceipt`; `verifyClaim` for settlement claims), its other party is someone else, someone other than the
scored party signed it, and it was not already counted. A settlement certificate is signed by the provider's own
node, so it witnesses the client only. Values in currencies without a known USD value add a counterparty, not value.

Honest limit: nothing here can tell a fresh key from a fresh company, so fake counterparties still add a step each.
`trustedRelays` and `minValueUsd` raise their cost; weighting counterparties by their own reputation is next.
Built and tested on synthetic receipts and locally minted certificates.

## Market estimate

`marketEstimate(prices, { vertical, currency, minDeals })` is the median cleared price for one vertical and currency.
Its inputs are cleared prices only: `pricesFromClearing` reads instant-clearing log entries and batch fills (which
carry no limits), and `pricesFromReceipts` reads relay receipts after the SDK's `verifyRelayReceipt` passes, once
per receipt hash. No function here accepts a mandate opening, so a private limit cannot enter the estimate.

- Below `minDeals` (default 3) there is no estimate, because a median of one or two deals is just those deals' prices.
- Currencies are never mixed and no exchange rate is guessed.
- A thin market's median still reveals something about recent deals; raise `minDeals` where that matters.

Built and tested against fixtures, not verified against the live relay's receipt feed. Nothing in the Exchange
reads it yet.
