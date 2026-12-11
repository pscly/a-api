/**
 * Report exports nothing imports, inside this package.
 *
 * Not every export is dead: the client module's exports exist for the host's slot renderer and for
 * the render harness, and `index.js` re-exports `Config` for Cordis. So the check is deliberately
 * narrow — it looks at `lib/*.js` helpers and asks whether anything in `lib`, `test`, or `scripts`
 * mentions the name.
 *
 * Usage: node scripts/check-dead-exports.mjs
 */
import { glob, readFile } from "node:fs/promises";

/**
 * Files allowed to export things the package itself does not import, with the reason. Each entry
 * names a real consumer outside this package (the host, the browser module table, or a test).
 */
const ALLOWED = new Map([
  ["lib/index.js", "包入口：Config/name/inject 由 Cordis 读取"],
  ["lib/client.js", "浏览器模块：导出给宿主槽位与渲染脚本使用"],
  ["lib/adapter.js", "导出给测试：错误翻译与采样合并是纯函数，测试直接调用"],
  ["lib/health.js", "导出给测试：failureIn 是纯函数"],
  ["lib/panel-store.js", "导出给测试：normalizeState 是纯函数"],
]);

const sources = [];
for await (const path of glob("lib/**/*.js")) sources.push(path);
for await (const path of glob("test/**/*.mjs")) sources.push(path);
for await (const path of glob("scripts/**/*.mjs")) sources.push(path);

const texts = new Map();
for (const path of sources) texts.set(path, await readFile(path, "utf8"));

const problems = [];
let checked = 0;

for (const [path, source] of texts) {
  if (!path.startsWith("lib/")) continue;
  if (ALLOWED.has(path)) continue;
  checked += 1;

  const pattern = /^export (?:async )?(?:function|class|const|let)\s+([A-Za-z_$][\w$]*)/gm;
  for (const match of source.matchAll(pattern)) {
    const name = match[1];
    const used = [...texts.entries()].some(([other, text]) => {
      if (other === path) {
        // A self-reference outside the declaration counts as used (recursion, a factory).
        return new RegExp(`\\b${name}\\b`).test(text.slice(match.index + match[0].length));
      }
      return new RegExp(`\\b${name}\\b`).test(text);
    });
    if (!used) problems.push(`${path}: 导出但没人用 → ${name}`);
  }
}

if (problems.length > 0) {
  console.error("发现没人使用的导出：");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`导出检查通过（${checked} 个模块）`);
