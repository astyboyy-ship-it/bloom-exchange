import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The sha256 a bloom-claim/1 checker entry carries: a hash over the exact source files of the code that judges,
 * path and content, read once at module load (the same idea as core's checkerOf). A changed rule, a changed
 * verifier or a changed helper changes the hash, so a claim judged by older code is REJECTED as "checker hash
 * differs" instead of being silently re-judged by new rules.
 *
 * `files` are paths relative to `base` (an import.meta.url). A file that cannot be read throws at load: a checker
 * whose own code is missing must not register under a made-up hash.
 */
export function sourceHash(base: string, files: readonly string[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort()) {
    const body = readFileSync(fileURLToPath(new URL(f, base)));
    h.update(`${f.replace(/^(\.\.?\/)+/, "")}\0${createHash("sha256").update(body).digest("hex")}\n`);
  }
  return h.digest("hex");
}
