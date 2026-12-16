/**
 * Release gate: replay the fixed suites for one role with the current primary model and a candidate, print one
 * table, and promote the candidate only if verified answers rise at the same or lower verified error and cost.
 *
 *   npm run release:gate -- --role negotiator --candidate fixture-fast \
 *     --registry packages/clearing/fixtures/registry.example.json [--profiles <file>] [--limit 40] [--apply] [--json]
 *
 * --apply writes the one-line change (the role's primary) back to --registry, only when the gate says PROMOTE and
 * the new registry passes every rule (the second model must stay in another family).
 *
 * Honest limits: replays use fixture providers (synthetic profiles), never a model API; suites that live outside
 * this repo (CUAD dev, Boundary scenarios) are listed and skipped; any suite naming a blind or held-out set is
 * refused. Built and tested against fixtures, not verified against live models.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

// Fully offline, like the test setup: memory store, no webhooks, no model keys.
for (const k of ["KV_REST_API_URL", "KV_REST_API_TOKEN", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "LLM_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "BLOOM_EXCHANGE_SETTLEMENT_WEBHOOK_URL"]) delete process.env[k];
process.env.COMMAND_PROVIDER = "simulation";

const { DEFAULT_REGISTRY_PATH, parseRegistry, promote, ROLES } = await import("../packages/clearing/src/models/registry.ts");
const { fixtureProvider, formatGate, GateRefused, runGate } = await import("../packages/clearing/src/release-gate.ts");
type Role = (typeof ROLES)[number];

const { values } = parseArgs({
  options: {
    role: { type: "string" },
    candidate: { type: "string" },
    registry: { type: "string", default: DEFAULT_REGISTRY_PATH },
    profiles: { type: "string", default: resolve(import.meta.dirname, "../packages/clearing/fixtures/replay-profiles.json") },
    limit: { type: "string" },
    apply: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  },
});

function fail(message: string, code = 2): never {
  process.stderr.write(`release-gate: ${message}\n`);
  process.exit(code);
}

if (!values.role || !(ROLES as readonly string[]).includes(values.role)) fail(`--role must be one of ${ROLES.join(", ")}`);
if (!values.candidate) fail("--candidate <model id> is required");
const role = values.role as Role;
const registryPath = resolve(values.registry!);
const registry = parseRegistry(JSON.parse(readFileSync(registryPath, "utf8")));
const profiles = (JSON.parse(readFileSync(resolve(values.profiles!), "utf8")) as { profiles: Record<string, Parameters<typeof fixtureProvider>[1]> }).profiles;
const limit = values.limit ? Number(values.limit) : undefined;
if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) fail("--limit must be a positive integer");

try {
  const run = await runGate({ registry, role, candidateId: values.candidate, providers: (id) => (profiles[id] ? fixtureProvider(id, profiles[id]) : null), limit });
  process.stdout.write(values.json ? `${JSON.stringify(run, null, 2)}\n` : `${formatGate(run)}\n`);
  if (values.apply && run.decision.promote) {
    const next = promote(registry, role, values.candidate);
    writeFileSync(registryPath, `${JSON.stringify(next, null, 2)}\n`);
    process.stdout.write(`applied: ${role}.primary = ${values.candidate} in ${registryPath}\n`);
  }
  process.exit(run.decision.promote ? 0 : 1);
} catch (err) {
  if (err instanceof GateRefused || (err instanceof Error && "code" in err)) fail(`${(err as Error & { code: string }).code}: ${err.message}`);
  throw err;
}
