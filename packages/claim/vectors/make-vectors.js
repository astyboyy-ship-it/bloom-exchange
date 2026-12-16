// Regenerates vectors.json: fixed keys, fixed times, synthetic contract text (never CUAD, never the blind set).
// Every Bloom repository runs these through its copy of the kernel; a copy that disagrees on any vector fails.
//   node packages/claim/vectors/make-vectors.js > packages/claim/vectors/vectors.json
import * as K from "../src/bloom-claim.js";
import { contractChecker, candidateFrom, locate } from "../src/contract-checks.js";

const AT = "2026-12-16T12:00:00.000Z";
const issuer = K.signerFromSeed("11".repeat(32));
const reviewer = K.signerFromSeed("22".repeat(32));
const page = [
  "MASTER SUBSCRIPTION AGREEMENT",
  "",
  '1. Term. This Agreement commences on January 1, 2024 (the "Effective Date") and shall continue for an initial term of three (3) years. Thereafter this Agreement shall automatically renew for successive one (1) year renewal terms unless either party gives the other written notice of non-renewal at least sixty (60) days prior to the end of the then-current term.',
  "",
  "2. Arbitration. Any dispute shall be resolved by binding arbitration. The arbitration period shall be automatically extended by thirty (30) days if the arbitrator so decides.",
].join("\n");
const plain = [
  "SERVICES AGREEMENT",
  "",
  "1. Services. Provider shall deliver the services described in each order form signed by both parties.",
  "",
  "2. Fees. Customer shall pay all fees within thirty (30) days of the invoice date. Late amounts bear interest at 1% per month.",
  "",
  "3. Termination. Either party may terminate this Agreement for material breach on written notice.",
].join("\n");
const sha = K.sha256Hex(page);
const sha2 = K.sha256Hex(plain);
const sources = { [sha]: { pages: [page] }, [sha2]: { pages: [plain] } };
const subject = { kind: "contract.text", sha256: sha, label: "synthetic-msa.txt" };
const subject2 = { kind: "contract.text", sha256: sha2, label: "synthetic-services.txt" };
const span = (q, p = page) => locate(p, q);

function admit(input, signer = issuer, prev, siblings = []) {
  const cand = candidateFrom(siblings.length ? { ...input, inputs: { ...(input.inputs ?? {}), cross_refs: siblings.map((c) => c.hash) } } : input);
  const d = K.judge(contractChecker, cand, { sources, siblings });
  return K.signClaim({ ...cand, ...d, ...(prev ? { prev } : {}) }, signer, { at: AT });
}

const qN = "sixty (60) days prior to the end of the then-current term";
const notice = admit({ subject, predicate: "contract.notice_period", readers: [
  { id: "rules", family: "rules", value: { n: 60, unit: "days" }, quote: qN, span: span(qN) },
  { id: "model-a", family: "family-a", value: { n: 60, unit: "days" }, quote: qN, span: span(qN) },
] });
const qR = "shall automatically renew for successive one (1) year renewal terms";
const renewal = admit({ subject, predicate: "contract.renewal_term", readers: [
  { id: "rules", family: "rules", value: { n: 1, unit: "years" }, quote: qR, span: span(qR) },
  { id: "model-a", family: "family-a", value: { n: 12, unit: "months" }, quote: qR, span: span(qR) },
] }, issuer, notice.hash, [notice]);
const qA = "The arbitration period shall be automatically extended by thirty (30) days";
const arbitration = admit({ subject, predicate: "contract.renewal_term", readers: [{ id: "rules", family: "rules", value: { n: 30, unit: "days" }, quote: qA, span: span(qA) }] });
const qE = 'This Agreement commences on January 1, 2024 (the "Effective Date") and shall continue for an initial term of three (3) years';
const expiry = admit({ subject, predicate: "contract.expiration_date", inputs: { derivation: { rule: "start_plus_term", start: "2024-01-01", term: { n: 3, unit: "years" }, minus_one_day: true } },
  readers: [{ id: "rules", family: "rules", value: "2026-12-31", quote: qE, span: span(qE) }] });
const wrongMath = admit({ subject, predicate: "contract.expiration_date", inputs: { derivation: { rule: "start_plus_term", start: "2024-01-01", term: { n: 3, unit: "years" } } },
  readers: [{ id: "rules", family: "rules", value: "2026-12-31", quote: qE, span: span(qE) }] });
const absentOk = admit({ subject: subject2, predicate: "contract.auto_renew", readers: [{ id: "rules", family: "rules", value: null }, { id: "model-a", family: "family-a", value: null }] });
const absentOneFamily = admit({ subject: subject2, predicate: "contract.auto_renew", readers: [{ id: "a", family: "family-a", value: null }, { id: "b", family: "family-a", value: null }] });
const absentButStated = admit({ subject, predicate: "contract.auto_renew", readers: [{ id: "rules", family: "rules", value: null }, { id: "model-a", family: "family-a", value: null }] });
const disagree = admit({ subject, predicate: "contract.notice_period", readers: [
  { id: "rules", family: "rules", value: { n: 60, unit: "days" }, quote: qN, span: span(qN) },
  { id: "model-a", family: "family-a", value: { n: 60, unit: "days" }, quote: qN, span: span(qN) },
  { id: "model-b", family: "family-b", value: { n: 30, unit: "days" }, quote: qN, span: span(qN) },
] });
const offPage = admit({ subject, predicate: "contract.notice_period", readers: [{ id: "rules", family: "rules", value: { n: 60, unit: "days" }, quote: qN, span: [0, qN.length] }] });
const crossBad = admit({ subject, predicate: "contract.renewal_term", readers: [{ id: "rules", family: "rules", value: { n: 60, unit: "days" }, quote: qN, span: span(qN) }] }, issuer, undefined, [notice]);
const review = K.reviewClaim(arbitration, reviewer, { decision: "fix", fixedValue: null, at: AT });

const tampered = { ...notice, value: { n: 90, unit: "days" } };
const forged = K.signClaim({ ...K.bodyOf(notice), value: { n: 90, unit: "days" } }, issuer, { at: AT });
const badSig = { ...notice, signature: notice.signature.slice(0, 85) + (notice.signature.endsWith("A") ? "B" : "A") };
const unknownAlg = (() => { const b = { ...K.bodyOf(notice), algs: ["Ed25519", "RSA-2048"], cosigner_keys: ["AAAA"] }; return { ...b, hash: K.hashOf(b), signature: issuer.sign(K.signingMessage(K.hashOf(b))) }; })();
const strayCosig = { ...notice, cosignatures: ["AAAA"] };
const wrongChecker = (() => { const b = { ...K.bodyOf(notice), checker: { ...notice.checker, sha256: "0".repeat(64) } }; return K.signClaim(b, issuer, { at: AT }); })();
const tierInflated = K.signClaim({ ...K.bodyOf(expiry), tier: "dual_human" }, issuer, { at: AT });

const v = (name, claim, expect) => ({ name, claim, expect });
const vectors = {
  schema: "bloom-claim/1 vectors",
  kernel_version: K.KERNEL_VERSION,
  checker: { name: contractChecker.name, version: contractChecker.version, sha256: contractChecker.sha256 },
  reviewers: [reviewer.publicKey],
  sources: Object.fromEntries(Object.entries(sources).map(([k, s]) => [k, s.pages])),
  vectors: [
    v("notice period, two families agree", notice, "ADMITTED"),
    v("renewal term, 1 year equals 12 months, chained after notice", renewal, "ADMITTED"),
    v("arbitration extension is not a renewal term", arbitration, "HELD:clause_type"),
    v("end date from start plus term minus one day", expiry, "ADMITTED"),
    v("end date with the wrong date math", wrongMath, "HELD:derivation_replays"),
    v("not stated, admitted by absence proof", absentOk, "ADMITTED"),
    v("not stated, but both readers are one model family", absentOneFamily, "HELD:agreement"),
    v("not stated, but the contract has renewal language", absentButStated, "HELD:absence_search"),
    v("a third family disagrees", disagree, "HELD:agreement"),
    v("quote not at its stated span", offPage, "HELD:quote_on_page"),
    v("a renewal term no longer than the notice period it cites", crossBad, "HELD:cross_field"),
    v("a person's signed fix of a held claim", review, "ADMITTED"),
    v("value changed after signing", tampered, "REJECTED"),
    v("re-signed with a value the checker does not support", forged, "REJECTED"),
    v("signature altered", badSig, "REJECTED"),
    v("unknown signature algorithm", unknownAlg, "REJECTED"),
    v("cosignature without algs", strayCosig, "REJECTED"),
    v("checker hash is not the registered code", wrongChecker, "REJECTED"),
    v("tier above what the checks support", tierInflated, "REJECTED"),
  ],
  requirements: [
    { name: "notice of at most 90 days, reconciled", requirement: { predicate: "contract.notice_period", subject_sha256: sha, min_tier: "reconciled", value: { lte: 90 } }, expect: true },
    { name: "notice needs human review", requirement: { predicate: "contract.notice_period", subject_sha256: sha, min_tier: "human_reviewed" }, expect: false },
    { name: "end date after 2026-06-30", requirement: { predicate: "contract.expiration_date", value: { after: "2026-06-30" } }, expect: true },
    { name: "auto-renew stated", requirement: { predicate: "contract.auto_renew", subject_sha256: sha, value: { not_null: true } }, expect: false },
  ],
};
process.stdout.write(`${JSON.stringify(vectors, null, 2)}\n`);
