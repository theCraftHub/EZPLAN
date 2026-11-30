/** Windows and macOS ignore capitals in file names: "./Board" can find board.ts there, so no two
 * source files may share a name apart from capitals or the script extension. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const SKIP = new Set(["node_modules", "dist", ".git", ".results", ".superpowers"]);
const SCRIPT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

function walk(dir: string, out: string[]) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name) || e.name.startsWith(".")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
}

describe("file names", () => {
  it("no two files in the same folder differ only by capitals or script extension", () => {
    const files: string[] = [];
    for (const top of ["app", "shared", "server", "worker", "selfhost"]) walk(join(ROOT, top), files);
    const seen = new Map<string, string>();
    const clashes: string[] = [];
    for (const f of files) {
      const key = f.replace(SCRIPT, "").toLowerCase();
      const other = seen.get(key);
      if (other && other !== f) clashes.push(`${other} and ${f}`);
      else seen.set(key, f);
    }
    expect(clashes).toEqual([]);
  });
});
