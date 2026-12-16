import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Reader } from "@bloom-exchange/claim";

/**
 * The model registry as config, and the per-role router on top of it.
 *
 * Models only propose; the verifier decides. So which model plays which role is a configuration choice that a
 * release gate can change on release day, never a code change. Two rules are enforced in code, not left to
 * whoever edits the JSON:
 *   1. every route names a primary and a second model, and the second comes from a different family, so two
 *      readers agreeing is evidence rather than one model agreeing with itself;
 *   2. a model may only sit in a route whose role it lists.
 * The routed model ids and versions go into a claim's `readers` (readersFor), so a changed model is visible on
 * every claim it touched, and Boundary can show it as drift.
 *
 * Opt-in: nothing in the running Exchange reads this registry yet (live-model.ts keeps its env-based choice), so
 * adding it changes no default behaviour.
 */

export const ROLES = ["reader", "negotiator", "shield_judge", "mandate_drafter"] as const;
export type Role = (typeof ROLES)[number];
export type ModelEntry = { id: string; family: string; provider: string; version: string; price: [number, number]; roles: string[] };
export type Route = { primary: string; second: string };
export type Registry = { schema: "bloom-models/1"; note?: string; models: ModelEntry[]; routes: Record<Role, Route> };

const ID = /^[a-z0-9][a-z0-9._/-]{0,127}$/;

/** The role a route's second slot plays: the reader's second is the "second_reader"; other roles keep their name. */
const secondRole = (role: Role) => (role === "reader" ? "second_reader" : role);

/** Every problem with a registry, or [] when it is usable. Never throws. */
export function registryProblems(r: unknown): string[] {
  const p: string[] = [];
  const reg = r as Registry;
  if (!reg || typeof reg !== "object") return ["the registry must be an object"];
  if (reg.schema !== "bloom-models/1") p.push('schema must be "bloom-models/1"');
  if (!Array.isArray(reg.models) || reg.models.length === 0) return [...p, "models must be a non-empty list"];
  const byId = new Map<string, ModelEntry>();
  for (const [i, m] of reg.models.entries()) {
    if (!m || typeof m.id !== "string" || !ID.test(m.id)) p.push(`models[${i}].id must be a lower-case id`);
    else if (byId.has(m.id)) p.push(`model ${m.id} is listed twice`);
    else byId.set(m.id, m);
    if (typeof m?.family !== "string" || !m.family.trim()) p.push(`models[${i}].family is required (the second-family rule depends on it)`);
    if (typeof m?.version !== "string" || !m.version.trim()) p.push(`models[${i}].version is required (it is written into every claim the model touches)`);
    if (!Array.isArray(m?.price) || m.price.length !== 2 || !m.price.every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0)) p.push(`models[${i}].price must be [input, output] USD per million tokens`);
    if (!Array.isArray(m?.roles)) p.push(`models[${i}].roles must be a list`);
  }
  if (!reg.routes || typeof reg.routes !== "object") return [...p, "routes must map each role to { primary, second }"];
  for (const role of Object.keys(reg.routes)) if (!(ROLES as readonly string[]).includes(role)) p.push(`unknown role "${role}"`);
  for (const role of ROLES) {
    const route = reg.routes[role];
    if (!route) {
      p.push(`route for ${role} is missing`);
      continue;
    }
    const primary = byId.get(route.primary);
    const second = byId.get(route.second);
    if (!primary) p.push(`${role}: primary ${route.primary} is not a registered model`);
    if (!second) p.push(`${role}: second ${route.second} is not a registered model`);
    if (!primary || !second) continue;
    if (!primary.roles.includes(role)) p.push(`${role}: ${primary.id} is not allowed to play ${role}`);
    if (!second.roles.includes(secondRole(role))) p.push(`${role}: ${second.id} is not allowed to play ${secondRole(role)}`);
    if (primary.family.trim().toLowerCase() === second.family.trim().toLowerCase())
      p.push(`${role}: the second model (${second.id}) must come from a different family than the primary (${primary.id}, both ${primary.family})`);
  }
  return p;
}

export class RegistryError extends Error {
  code = "BAD_MODEL_REGISTRY";
}

export function parseRegistry(json: unknown): Registry {
  const p = registryProblems(json);
  if (p.length) throw new RegistryError(`model registry refused: ${p.join("; ")}`);
  return json as Registry;
}

export const DEFAULT_REGISTRY_PATH = fileURLToPath(new URL("./registry.json", import.meta.url));

export function loadRegistry(path = DEFAULT_REGISTRY_PATH): Registry {
  return parseRegistry(JSON.parse(readFileSync(path, "utf8")));
}

export function modelEntry(reg: Registry, id: string): ModelEntry {
  const m = reg.models.find((x) => x.id === id);
  if (!m) throw new RegistryError(`model ${id} is not registered`);
  return m;
}

/** The router: the primary and second model for a role, from a registry that passed every rule. */
export function route(reg: Registry, role: Role): { primary: ModelEntry; second: ModelEntry } {
  const r = reg.routes[role];
  if (!r) throw new RegistryError(`no route for ${role}`);
  return { primary: modelEntry(reg, r.primary), second: modelEntry(reg, r.second) };
}

/**
 * The readers block of a claim for one role: which model (id@version, family) proposed which value. A promoted
 * model shows up here on every claim it touches, which is how a model change becomes visible drift.
 */
export function readersFor(reg: Registry, role: Role, values: { primary: unknown; second?: unknown }): Reader[] {
  const { primary, second } = route(reg, role);
  const out: Reader[] = [{ id: `${primary.id}@${primary.version}`, family: primary.family, value: values.primary }];
  if ("second" in values) out.push({ id: `${second.id}@${second.version}`, family: second.family, value: values.second });
  return out;
}

/**
 * Flips one line: the candidate becomes the role's primary. The result is checked by the same rules, so a
 * promotion that would leave the second model in the primary's family is refused; swap the second first.
 */
export function promote(reg: Registry, role: Role, candidate: string): Registry {
  const next: Registry = { ...reg, routes: { ...reg.routes, [role]: { ...reg.routes[role], primary: candidate } } };
  return parseRegistry(next);
}

/** USD for a token count on a registered model. */
export function costUsd(m: ModelEntry, usage: { input: number; output: number }): number {
  return (usage.input * m.price[0] + usage.output * m.price[1]) / 1_000_000;
}
