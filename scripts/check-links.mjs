/**
 * Check that every relative link in the documentation points at a file that exists.
 *
 * A README that links to a screenshot nobody committed is the most common way a repository looks
 * finished and is not; this runs in CI so the link and the file cannot drift apart.
 *
 * Usage: node scripts/check-links.mjs
 */
import { access, glob, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

const DOCS = ["README.md", "README.en.md", "DEVELOPMENT.md", "CHANGELOG.md", "docs/**/*.md", "lib/gateways/**/*.md"];
const LINK = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/** Files whose links are about the outside world, not this package. */
const EXTERNAL = /^(https?:|mailto:|#)/i;

const problems = [];
let checked = 0;
let links = 0;

for (const pattern of DOCS) {
  for await (const path of glob(pattern)) {
    const text = await readFile(path, "utf8");
    checked += 1;
    for (const match of text.matchAll(LINK)) {
      const target = match[1];
      if (EXTERNAL.test(target)) continue;
      links += 1;
      const clean = target.split("#")[0];
      if (clean === "") continue;
      const absolute = resolve(dirname(path), decodeURI(clean));
      try {
        await access(absolute);
      } catch {
        problems.push(`${path} → ${target}（解析为 ${relative(process.cwd(), absolute)}）`);
      }
    }
  }
}

if (problems.length > 0) {
  console.error("发现失效的相对链接：");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`链接检查通过（${checked} 个文档，${links} 个相对链接）`);
