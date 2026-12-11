/**
 * Assert the three identity places agree, and that they agree with the package name.
 *
 * This is the failure mode a rename produces: `package.json` says one name, the client module says
 * another, and the host silently loads nothing. A test that diffs them is cheaper than debugging it.
 *
 * Usage: node scripts/check-identity.mjs
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const client = await readFile(join(root, "lib", "client.js"), "utf8");
const patch = await readFile(join(root, "cordis.patch.yml"), "utf8");

const problems = [];

const clientId = /window\.__ModuleLoader__\.load\(\{\n(?:\s*\/\/[^\n]*\n)*\s*id: "([^"]+)",/.exec(client)?.[1];
if (clientId === undefined) problems.push("lib/client.js 里找不到 __ModuleLoader__.load 的 id");
else if (clientId !== manifest.name) problems.push(`客户端模块 id "${clientId}" ≠ 包名 "${manifest.name}"`);

const patchName = /- insert:\s*\n\s+- id: [^\n]+\n\s+name: "([^"]+)"/.exec(patch)?.[1];
if (patchName === undefined) problems.push("cordis.patch.yml 里找不到条目的 name");
else if (patchName !== manifest.name) problems.push(`patch 条目 name "${patchName}" ≠ 包名 "${manifest.name}"`);

if (manifest.dsh?.bundle?.patch !== "./cordis.patch.yml") {
  problems.push('dsh.bundle 必须是 {patch: "./cordis.patch.yml"}');
}
if (manifest.exports?.["./client"] === undefined) {
  problems.push('exports 缺 "./client"，宿主加载不到面板');
}

if (problems.length > 0) {
  console.error("标识不一致：");
  for (const problem of problems) console.error(`  ${problem}`);
  console.error("\n改完跑一次 node scripts/retype.mjs <包名>，不要手改。");
  process.exit(1);
}
console.log(`标识一致（${manifest.name}：package.json / client id / patch name）`);
