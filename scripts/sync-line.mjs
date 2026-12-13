/**
 * Derive a sibling release line from this repository, completely.
 *
 * A DSH plugin's identity lives in more places than it looks, and every hand-copied one drifts:
 *
 *   package.json            name, repository/homepage/bugs, engines.dsh
 *   lib/client.js           window.__ModuleLoader__.load({ id })
 *   cordis.patch.yml        - insert: - name
 *   test/client-load.mjs    the assertion that id equals the package name
 *   README.md / .en.md      H1, the install command, the github: spec
 *   locale/{zh,en}.json     meta.title (what the market card shows)
 *   docs/DETAIL.md          H1, the install command
 *
 * Doing that by hand produced exactly the class of bug this script exists to prevent: a published
 * alias whose README still said `dsh-api`, a missing `engines.dsh` (the market reads it to show
 * "supported DSH versions"), and a locale title naming the wrong product.
 *
 * Usage:
 *   node scripts/sync-line.mjs --name a-apis --repo pscly/a-api --dir ../a-api
 *   node scripts/sync-line.mjs --name cn-api --repo pscly/cn-api --dir ../cn-api --version 0.2.6
 *
 * Then, in the target directory: npm install → node scripts/link-host.mjs → npm test → npm publish.
 * @module dsh-api/scripts/sync-line
 */
import { cp, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const arg = (flag, fallback) => {
  const index = process.argv.indexOf(flag);
  return index === -1 ? fallback : process.argv[index + 1];
};

const name = arg("--name");
const repo = arg("--repo");
const dir = arg("--dir");
const version = arg("--version", "0.2.6");
// The product name a reader sees is the repository's leaf (`a-api`), while the installable package
// is `a-apis`. Conflating the two is what put "a-apis · AI 网关" at the top of a page whose product
// is called a-api.
const title = arg("--title", repo.split("/").pop());

if (name === undefined || repo === undefined || dir === undefined) {
  console.error("用法: node scripts/sync-line.mjs --name <包名> --repo <owner/repo> --dir <目标目录> [--version x.y.z]");
  process.exit(1);
}
if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) {
  console.error(`包名不合法：${name}`);
  process.exit(1);
}

const target = resolve(root, dir);

/** Copy the shipped tree, minus version control and installed dependencies. */
await cp(root, target, {
  recursive: true,
  force: true,
  filter: (source) => {
    const relative = source.slice(root.length + 1);
    if (relative === "") return true;
    return !/^(\.git|node_modules)(\/|$)/.test(relative) && relative !== "package-lock.json";
  },
});

/** Report every substitution, so a silent no-op cannot pass for success. */
const log = [];

/**
 * Replace a pattern and record what happened. A pattern that no longer matches is a hard failure:
 * it means this script and the file it edits have drifted apart, which is exactly how identity bugs
 * ship.
 * @param {string} relative @param {RegExp} pattern @param {string} replacement @param {string} what
 */
async function edit(relative, pattern, replacement, what, optional = false) {
  const path = join(target, relative);
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    log.push(`跳过 ${relative}（无此文件）`);
    return;
  }
  if (!pattern.test(text)) {
    // Required edits failing means this script and the file have drifted apart — the class of bug
    // that ships a wrong package. An optional edit failing is simply "this file has no such line"
    // (the detail page carries no `github:` spec, for instance).
    if (optional) {
      log.push(`${relative}：无${what}，跳过`);
      return;
    }
    console.error(`${relative}：没找到${what}，同步中止（脚本与文件已不一致）`);
    process.exit(1);
  }
  const next = text.replace(pattern, replacement);
  if (next === text) {
    log.push(`${relative}：${what} 已是目标值`);
    return;
  }
  await writeFile(path, next);
  // Log the replacement, not the package name: several edits set the product title, and a log line
  // claiming "→ a-apis" for a line that now says "a-api" sends the next reader hunting a bug.
  const applied = typeof replacement === "string" ? replacement : what;
  log.push(`${relative}：${what} → ${String(applied).slice(0, 42).replace(/\n/g, " ")}`);
}

// 1) package.json: identity, home, and the two engine fields the market reads.
{
  const path = join(target, "package.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.name = name;
  manifest.version = version;
  manifest.repository = { type: "git", url: `git+https://github.com/${repo}.git` };
  manifest.homepage = `https://github.com/${repo}#readme`;
  manifest.bugs = { url: `https://github.com/${repo}/issues` };
  manifest.engines = { ...manifest.engines, dsh: manifest.dsh?.compatibility?.dsh ?? ">=0.2.2-rc.1 <0.3.0" };
  manifest.keywords = [...new Set([name, ...(manifest.keywords ?? [])])];
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  log.push(`package.json：name=${name} version=${version} engines.dsh=${manifest.engines.dsh}`);
}

// 2) The browser module id (the host matches on it) and the assertion that pins it.
await edit(
  "lib/client.js",
  /window\.__ModuleLoader__\.load\(\{\n(?:\s*\/\/[^\n]*\n)*\s*id: "[^"]+",/,
  `window.__ModuleLoader__.load({\n  // The client module id must equal the package name; the host matches on it.\n  id: "${name}",`,
  "客户端模块 id",
);
await edit("test/client-load.mjs", /equal\("模块 id 是包名", definition\.id, "[^"]+"\);/, `equal("模块 id 是包名", definition.id, "${name}");`, "id 断言");

// 3) The bundle patch row.
await edit("cordis.patch.yml", /(\n\s+name: )"[^"]+"/, `$1"${name}"`, "patch 条目 name");

// 4) Everything a reader or a market card sees.
// Whole first line, not "everything before the first ·": the detail page is "# AI 网关 · dsh-api",
// whose trailing product name sat after the separator and survived a partial replace.
await edit("README.md", /^# [^\n]+$/m, `# ${title} · AI 网关`, "H1");
await edit("README.en.md", /^# [^\n]+$/m, `# ${title} · AI Gateway`, "H1");
await edit("docs/DETAIL.md", /^# [^\n]+$/m, `# AI 网关 · ${title}`, "H1");

for (const readme of ["README.md", "README.en.md", "docs/DETAIL.md"]) {
  await edit(readme, /add (?:@[a-z0-9][a-z0-9._/-]*\/)?[a-z0-9][a-z0-9._-]*/, `add ${name}`, "安装命令");
  await edit(readme, /github:pscly\/[a-zA-Z0-9._-]+/, `github:${repo}`, "github: 规格", true);
  // The CI badge must point at this repository's workflow, or a reader clicks through to another
  // project's build status.
  await edit(readme, /pscly\/[a-zA-Z0-9._-]+\/actions\/workflows\/ci\.yml/g, `${repo}/actions/workflows/ci.yml`, "CI 徽章", true);
}
await edit("locale/zh.json", /"title": "[^"]+"/, `"title": "AI 网关 · ${name}"`, "meta.title");
await edit("locale/en.json", /"title": "[^"]+"/, `"title": "AI Gateway · ${name}"`, "meta.title");

console.log(log.join("\n"));
console.log(`\n${name} 已同步到 ${target}（${version}）`);
console.log("下一步：cd 到该目录 → npm install → node scripts/link-host.mjs → npm test → npm publish");
