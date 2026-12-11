/**
 * Check what `npm pack` would actually ship.
 *
 * `files` is the only thing standing between the published package and a broken install: a module
 * or asset left out of it produces a plugin that loads and then fails at runtime. This asserts the
 * entries that matter instead of trusting the list by eye.
 *
 * Usage: node scripts/check-pack.mjs
 */
import { readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

/** Files a published plugin must contain, with the reason. */
const REQUIRED = [
  ["lib/index.js", "Host 入口"],
  ["lib/client.js", "浏览器面板"],
  ["lib/gateways/newapi/api.js", "网关实现"],
  ["lib/gateways/interface.md", "网关接口约定"],
  ["cordis.patch.yml", "bundle 补丁，缺了插件不会加载"],
  ["assets/icon.svg", "插件图标"],
  ["locale/en.json", "英文元数据"],
  ["locale/zh.json", "中文元数据"],
  ["docs/DETAIL.md", "插件详情页"],
  ["README.md", "说明"],
  ["LICENSE", "许可证"],
];

const problems = [];

/**
 * Whether one `files` entry ships `path`.
 *
 * npm accepts three shapes: an exact file, a directory (everything beneath it), and a glob. A
 * checker that only understood globs reported every file under `"lib"` as missing.
 * @param {string} entry @param {string} path
 */
function ships(entry, path) {
  if (entry === path) return true;
  if (!entry.includes("*")) return path.startsWith(`${entry}/`);
  const pattern = new RegExp(`^${entry
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*")}$`);
  return pattern.test(path);
}

for (const [path, why] of REQUIRED) {
  const covered = (manifest.files ?? []).some((entry) => ships(entry, path));
  if (!covered) problems.push(`${path} 不在 files 里（${why}）`);
}

for (const field of ["name", "version", "description", "license", "repository", "main", "exports", "dsh"]) {
  if (manifest[field] === undefined) problems.push(`package.json 缺 ${field}`);
}

if (manifest.dsh?.bundle?.patch !== "./cordis.patch.yml") {
  problems.push('dsh.bundle 必须是 {patch: "./cordis.patch.yml"}（写 true 会让安装失败）');
}

for (const entry of ["@deepseek-ai/dsh-llm", "@deepseek-ai/dsh-credentials"]) {
  if (manifest.peerDependencies?.[entry] === undefined) problems.push(`缺 peerDependency ${entry}`);
}

if (manifest.exports?.["./package.json"] === undefined) {
  problems.push('exports 必须暴露 "./package.json"，否则宿主读不到 dsh 元数据');
}

if (problems.length > 0) {
  console.error("打包清单有问题：");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`打包清单通过（${manifest.files.length} 项 files，${REQUIRED.length} 个必需文件）`);
