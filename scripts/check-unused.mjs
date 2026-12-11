/**
 * Catch the class of mistake the tests cannot see: an import nothing uses.
 *
 * The audit that prompted this found three separate faults that a plain
 * `no-unused-vars` would have flagged before commit — a handler wired into the
 * props but never rendered, a config field read into the config but never
 * consulted, and a search field that did not exist on the object. `node --check`
 * only parses; it never notices any of them.
 *
 * Deliberately dependency-free: the package ships no devDependencies, and adding
 * a linter would make every contributor download one to run `npm test`.
 *
 * Usage: node scripts/check-unused.mjs
 */

import { readFile } from "node:fs/promises";
import { glob } from "node:fs/promises";

const SOURCES = ["lib/**/*.js", "scripts/**/*.js", "test/**/*.js"];

/** Names a file imports but never mentions again. */
function unusedImports(source) {
  const imports = [];
  const pattern =
    /^import\s+(?:(\w+)|\{([^}]+)\}|(\*\s+as\s+\w+))\s+from\s+["'][^"']+["'];?/gm;

  for (const match of source.matchAll(pattern)) {
    if (match[1] !== undefined) imports.push(match[1]);
    else if (match[2] !== undefined) {
      for (const part of match[2].split(",")) {
        // `{ a, b as c }` — the local name is what the file uses.
        const local = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (local !== undefined && /^\w+$/.test(local)) imports.push(local);
      }
    } else if (match[3] !== undefined) {
      const local = match[3].replace(/^\*\s+as\s+/, "").trim();
      if (/^\w+$/.test(local)) imports.push(local);
    }
  }

  const body = source.replace(pattern, "");
  return imports.filter((name) => {
    // A bare mention anywhere — including inside a template or a type comment —
    // is enough; this is a smell test, not a compiler.
    const used = new RegExp(`\\b${name}\\b`).test(body);
    return !used;
  });
}

const problems = [];
let checked = 0;

for (const pattern of SOURCES) {
  for await (const path of glob(pattern)) {
    const source = await readFile(path, "utf8");
    checked += 1;
    for (const name of unusedImports(source)) {
      problems.push(`${path}: 导入了但未使用 → ${name}`);
    }
  }
}

if (problems.length > 0) {
  console.error("发现未使用的导入：");
  for (const problem of problems) console.error(`  ${problem}`);
  console.error("\n这些通常意味着某个功能只接了一半：查一下是不是忘了调用。");
  process.exit(1);
}

console.log(`未使用导入检查通过（${checked} 个文件）`);
