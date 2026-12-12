/**
 * Rename this checkout in the three places a DSH plugin's identity lives.
 *
 * A plugin's package name appears three times, and the host matches on all of them:
 *
 *   package.json         "name"
 *   lib/client.js        window.__ModuleLoader__.load({ id })
 *   cordis.patch.yml     - insert: - name
 *
 * Miss one and the plugin installs but never loads (`ERR_MODULE_NOT_FOUND`), or loads and never
 * shows a panel. This script exists so a rename is one command rather than three edits and a memory
 * test; it refuses to write anything it could not find.
 *
 * Usage: node scripts/retype.mjs <包名>
 * @module dsh-apis/scripts/retype
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const name = process.argv[2];
if (name === undefined || !/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
  console.error("用法: node scripts/retype.mjs <包名>（小写字母、数字、. - _）");
  process.exit(1);
}

/**
 * Replace the identity in one file, and tell "already correct" apart from "pattern missing".
 *
 * Comparing the text before and after was wrong: when the value is already the target, the two are
 * equal and the script reported a missing pattern on a perfectly fine file.
 * @param {string} path @param {RegExp} pattern @param {string} replacement @param {string} what
 */
async function rewrite(path, pattern, replacement, what) {
  const before = await readFile(path, "utf8");
  if (!pattern.test(before)) {
    console.error(`没有改动 ${path}：没找到${what}`);
    process.exit(1);
  }
  const after = before.replace(pattern, replacement);
  if (after === before) {
    console.log(`${path} ✓（已是 ${name}）`);
    return;
  }
  await writeFile(path, after);
  console.log(`${path} ✓ 已改为 ${name}`);
}

await rewrite(
  join(root, "package.json"),
  /("name":\s*)"[^"]+"/,
  `$1"${name}"`,
  "package.json 的 name",
);

await rewrite(
  join(root, "lib", "client.js"),
  /window\.__ModuleLoader__\.load\(\{\n(?:\s*\/\/[^\n]*\n)*\s*id: "[^"]+",/,
  `window.__ModuleLoader__.load({\n  // The client module id must equal the package name; the host matches on it.\n  id: "${name}",`,
  "客户端模块 id",
);

await rewrite(
  join(root, "cordis.patch.yml"),
  /(\n\s+name: )"[^"]+"/,
  `$1"${name}"`,
  "cordis.patch.yml 的条目 name",
);

// The client test asserts the module id equals the package name; keep it honest.
await rewrite(
  join(root, "test", "client-load.mjs"),
  /equal\("模块 id 是包名", definition\.id, "[^"]+"\);/,
  `equal("模块 id 是包名", definition.id, "${name}");`,
  "client-load 测试里的期望值",
);

console.log(`\n三处标识已统一为 ${name}。接着跑：npm test`);
