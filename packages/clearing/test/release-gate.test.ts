import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MODELS } from "../../core/src/platform/models.ts";
import { INJECTION } from "../../core/test/fixtures.ts";
import { loadRegistry, parseRegistry, promote, readersFor, registryProblems, route, type Registry } from "../src/models/registry.ts";
import { assertAllowedSuite, decide, fixtureProvider, GateRefused, runGate, SUITES, type FixtureProfile, type SuiteScore } from "../src/release-gate.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const fixture = (f: string) => join(root, "packages/clearing/fixtures", f);
const example = () => parseRegistry(JSON.parse(readFileSync(fixture("registry.example.json"), "utf8"))) as Registry;
const profiles = JSON.parse(readFileSync(fixture("replay-profiles.json"), "utf8")).profiles as Record<string, FixtureProfile>;
const providers = (id: string) => (profiles[id] ? fixtureProvider(id, profiles[id]) : null);
const s = (suite: string, answers: number, errors: number, costUsd: number, cases = 10): SuiteScore => ({ suite, cases, answers, errors, costUsd });

describe("E4: model registry and per-role router", () => {
  it("the production registry passes every rule and matches core's model list (ids and prices)", () => {
    const reg = loadRegistry();
    expect(registryProblems(reg)).toEqual([]);
    for (const m of MODELS) {
      const entry = reg.models.find((x) => x.id === m.id);
      expect(entry, m.id).toBeDefined();
      expect(entry!.price).toEqual(m.price);
    }
  });

  it("refuses a second model from the primary's family, in the file and on promotion", () => {
    const reg = loadRegistry();
    const same = structuredClone(reg);
    same.routes.reader = { primary: "claude-opus-5-5", second: "claude-sonnet-5-5" };
    expect(registryProblems(same).join(" ")).toMatch(/reader: the second model \(claude-sonnet-5-5\) must come from a different family than the primary \(claude-opus-5-5, both anthropic\)/);
    expect(() => parseRegistry(same)).toThrow(/different family/);
    // Promoting gpt-4o to negotiator primary would leave its second (gpt-4o) in the same family: refused.
    expect(() => promote(reg, "negotiator", "gpt-4o")).toThrow(/different family/);
    expect(route(promote(reg, "negotiator", "deepseek-v3"), "negotiator").primary.id).toBe("deepseek-v3");
    // Family names compare case-blind, so "OpenAI" and "openai" are one family.
    const cased = structuredClone(reg);
    cased.models.find((m) => m.id === "gpt-4o")!.family = "OpenAI";
    cased.routes.negotiator = { primary: "gpt-4o", second: "gpt-4o" };
    expect(registryProblems(cased).join(" ")).toMatch(/different family/);
  });

  it("refuses unknown models, models outside their roles, and missing fields", () => {
    const reg = loadRegistry();
    const bad = structuredClone(reg);
    bad.routes.shield_judge = { primary: "deepseek-v3", second: "nope" };
    bad.models[0]!.version = "";
    const p = registryProblems(bad).join(" ");
    expect(p).toMatch(/shield_judge: second nope is not a registered model/);
    expect(p).toMatch(/version is required/);
    const role = structuredClone(reg);
    role.routes.mandate_drafter = { primary: "llama-3.3-70b", second: "claude-opus-5-5" };
    expect(registryProblems(role).join(" ")).toMatch(/llama-3.3-70b is not allowed to play mandate_drafter/);
  });

  it("writes the routed model ids and versions into a claim's readers, so a promotion shows on every claim", () => {
    const reg = loadRegistry();
    expect(readersFor(reg, "reader", { primary: { n: 60, unit: "days" }, second: { n: 60, unit: "days" } })).toEqual([
      { id: "claude-opus-5-5@claude-opus-5-5", family: "anthropic", value: { n: 60, unit: "days" } },
      { id: "gpt-4o@openai/gpt-4o", family: "openai", value: { n: 60, unit: "days" } },
    ]);
    const after = promote(reg, "reader", "deepseek-v3");
    expect(readersFor(after, "reader", { primary: 1 })[0]!.id).toBe("deepseek-v3@deepseek/deepseek-chat");
  });
});

describe("E4: the promotion rule", () => {
  it("promotes only when verified answers rise at the same or lower verified error and cost", () => {
    expect(decide([s("a", 10, 1, 5)], [s("a", 11, 1, 5)]).promote).toBe(true);
    expect(decide([s("a", 10, 1, 5)], [s("a", 11, 0, 4)]).promote).toBe(true);
    expect(decide([s("a", 10, 1, 5)], [s("a", 10, 0, 1)]).reasons).toEqual(["verified answers did not rise (10 -> 10)"]);
    expect(decide([s("a", 10, 1, 5)], [s("a", 12, 2, 5)]).reasons.join()).toMatch(/verified errors rose \(1 -> 2\)/);
    expect(decide([s("a", 10, 1, 5)], [s("a", 12, 1, 5.01)]).reasons.join()).toMatch(/cost rose/);
  });

  it("an error rise on any one suite blocks promotion, even when the total falls", () => {
    const d = decide([s("a", 10, 0, 5), s("b", 10, 5, 5)], [s("a", 12, 1, 5), s("b", 12, 0, 5)]);
    expect(d.promote).toBe(false);
    expect(d.reasons).toEqual(["verified errors rose on a (0 -> 1)"]);
  });

  it("refuses to compare different suites or case counts, and promotes nothing on no evidence", () => {
    expect(decide([s("a", 1, 0, 1)], [s("b", 5, 0, 1)]).promote).toBe(false);
    expect(decide([s("a", 1, 0, 1, 10)], [s("a", 5, 0, 1, 20)]).promote).toBe(false);
    expect(decide([], []).reasons[0]).toMatch(/no in-repo suite/);
  });
});

describe("E4: the replay release gate", () => {
  it("replays the in-repo suites with fixture providers and promotes a better, no-dearer negotiator", async () => {
    const run = await runGate({ registry: example(), role: "negotiator", candidateId: "fixture-fast", providers, limit: 20 });
    expect(run.ran.map((x) => x.id)).toEqual(["enclave-randomized-300", "shield-attack-corpus"]);
    expect(run.baselineId).toBe("fixture-leaky");
    expect(run.decision.promote).toBe(true);
    expect(run.decision.candidate.errors).toBe(0);
    expect(run.decision.baseline.errors).toBeGreaterThan(0);
  });

  it("keeps the primary when the candidate only costs more, or answers the same at a higher price", async () => {
    const reg = promote(example(), "negotiator", "fixture-fast");
    const pricey = await runGate({ registry: reg, role: "negotiator", candidateId: "fixture-pricey", providers, limit: 20 });
    expect(pricey.decision.promote).toBe(false);
    expect(pricey.decision.reasons.join()).toMatch(/verified answers did not rise.*cost rose/);
    const leaky = await runGate({ registry: reg, role: "negotiator", candidateId: "fixture-leaky", providers, limit: 20 });
    expect(leaky.decision.reasons.join()).toMatch(/verified errors rose/);
  });

  it("lists suites that live elsewhere as external and skips them with a reason", async () => {
    const run = await runGate({ registry: example(), role: "reader", candidateId: "fixture-fast", providers, limit: 5 });
    expect(run.ran).toEqual([]);
    expect(run.skipped).toEqual([{ suite: "cuad-dev-17", reason: expect.stringMatching(/lives outside this repo.*skipped/) }]);
    expect(run.decision.promote).toBe(false);
    const drafter = await runGate({ registry: example(), role: "mandate_drafter", candidateId: "fixture-fast", providers, limit: 5 });
    expect(drafter.skipped.map((x) => x.suite)).toEqual(["boundary-scenarios"]);
  });

  it("refuses any suite that names a blind or held-out set, before replaying anything", async () => {
    for (const [id, path] of [["cuad-heldout", "x"], ["cuad-held-out", "x"], ["renewals", "data/Blind-Set/labels.json"], ["dev", "runs/held_out/rows.csv"]]) {
      expect(() => assertAllowedSuite({ id: id!, path: path! })).toThrow(GateRefused);
    }
    let replayed = 0;
    const counting = (id: string) => {
      replayed++;
      return providers(id);
    };
    const suites = [...SUITES, { id: "cuad-heldout-1011", role: "reader" as const, where: "repo" as const, path: "x", description: "held-out" }];
    await expect(runGate({ registry: example(), role: "negotiator", candidateId: "fixture-fast", providers: counting, suites })).rejects.toMatchObject({ code: "FORBIDDEN_SUITE" });
    expect(replayed).toBe(0);
    for (const x of SUITES) expect(() => assertAllowedSuite(x)).not.toThrow();
  });

  it("never replays a live provider, and refuses a model with no fixture rather than guessing", async () => {
    const live = (id: string) => ({ ...fixtureProvider(id, profiles["fixture-fast"]!), kind: "live" as never });
    await expect(runGate({ registry: example(), role: "negotiator", candidateId: "fixture-fast", providers: live, limit: 1 })).rejects.toMatchObject({ code: "LIVE_PROVIDER" });
    await expect(runGate({ registry: loadRegistry(), role: "negotiator", candidateId: "deepseek-v3", providers, limit: 1 })).rejects.toMatchObject({ code: "NO_PROVIDER" });
  });

  it("the gate's Shield corpus is exactly core's INJECTION fixture", () => {
    expect(JSON.parse(readFileSync(fixture("shield-corpus.json"), "utf8")).lines).toEqual(INJECTION.split("\n").filter(Boolean));
  });

  it("the command flips one line on PROMOTE with --apply, and exits 1 on KEEP", () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-"));
    const reg = join(dir, "registry.json");
    copyFileSync(fixture("registry.example.json"), reg);
    const node = (args: string[]) => spawnSync(process.execPath, ["--experimental-transform-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(root, "scripts/release-gate.ts"), ...args], { cwd: root, encoding: "utf8" });
    const ok = node(["--role", "negotiator", "--candidate", "fixture-fast", "--registry", reg, "--limit", "10", "--apply"]);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/PROMOTE fixture-fast for negotiator/);
    expect(JSON.parse(readFileSync(reg, "utf8")).routes.negotiator).toEqual({ primary: "fixture-fast", second: "fixture-other" });
    const keep = node(["--role", "negotiator", "--candidate", "fixture-pricey", "--registry", reg, "--limit", "10", "--apply"]);
    expect(keep.status).toBe(1);
    expect(keep.stdout).toMatch(/KEEP fixture-fast/);
    expect(JSON.parse(readFileSync(reg, "utf8")).routes.negotiator.primary).toBe("fixture-fast");
  });
});
