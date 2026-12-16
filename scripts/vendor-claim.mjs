// Copies the bloom-claim/1 kernel into another Bloom repository, byte for byte, and pins every file's SHA-256.
// The copy's conformance test fails if any file is edited there instead of here.
//   node scripts/vendor-claim.mjs ../bloom-harness ../bloom-boundary ../bloom-gate ../bloom-scout
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "claim");
const FILES = [
  "README.md", "src/bloom-claim.js", "src/bloom-claim.d.ts", "src/contract-checks.js", "src/contract-checks.d.ts", "src/index.js", "src/index.d.ts",
  "bin/bloom-verify.js", "schema/bloom-claim-1.schema.json", "vectors/vectors.json", "test/conformance.test.js",
];
let from = "working tree";
try {
  from = execFileSync("git", ["-C", pkg, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
} catch {}
const version = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
for (const target of process.argv.slice(2)) {
  const out = join(target, "vendor", "bloom-claim");
  const files = {};
  for (const f of FILES) {
    mkdirSync(dirname(join(out, f)), { recursive: true });
    copyFileSync(join(pkg, f), join(out, f));
    files[f] = createHash("sha256").update(readFileSync(join(pkg, f))).digest("hex");
  }
  writeFileSync(join(out, "package.json"), `${JSON.stringify({ name: "bloom-claim-vendored", private: true, type: "module", version }, null, 2)}\n`);
  writeFileSync(join(out, "PINNED.json"), `${JSON.stringify({ from: `bloom-exchange packages/claim ${version} (${from})`, files }, null, 2)}\n`);
  console.log(`${target}: ${FILES.length} files pinned`);
}
