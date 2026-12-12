/**
 * Build an installable copy of this plugin under another package name.
 *
 * Why this exists: a DSH plugin's client module id must equal its **package name**, and the bundle
 * patch row's `name` must equal the installed specifier. So a "just alias it" package cannot work —
 * renaming needs the three places to change together. This script does exactly that against a copy
 * of the package, leaving the checkout untouched:
 *
 *   lib/client.js        window.__ModuleLoader__.load({ id: "<name>" })
 *   cordis.patch.yml     - insert: - name: "<name>"
 *   package.json         "name": "<name>"
 *
 * Everything else is byte-for-byte the same plugin, so an alias is a working install rather than a
 * name-squatting stub.
 *
 * Usage:
 *   node scripts/build-alias.mjs s-api /tmp/dsh-alias/s-api
 *   npm publish /tmp/dsh-alias/s-api --access public
 * @module dsh-api/scripts/build-alias
 */
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

/** Directories and files a published plugin needs; the rest is development-only. */
const SHIP = [
  "lib",
  "assets/icon.svg",
  "cordis.patch.yml",
  "docs",
  "locale",
  "CHANGELOG.md",
  "DEVELOPMENT.md",
  "LICENSE",
  "README.en.md",
  "README.md",
  "screenshots.json",
  "package.json",
];

const [name, destination] = process.argv.slice(2);

if (name === undefined || destination === undefined) {
  console.error("用法: node scripts/build-alias.mjs <包名> <输出目录>");
  process.exit(1);
}

// Unscoped: lowercase letters, digits, `. - _`. Scoped: `@scope/name`, each half the same rule.
if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) {
  console.error(`包名不合法：${name}（小写字母、数字、. - _；作用域写作 @scope/name）`);
  process.exit(1);
}

const out = resolve(destination);
await mkdir(out, { recursive: true });

for (const entry of SHIP) {
  await cp(join(root, entry), join(out, entry), { recursive: true });
}

// 1) package.json: the name, and the repository/homepage cannot claim the other package's URL.
const manifest = JSON.parse(await readFile(join(out, "package.json"), "utf8"));
manifest.name = name;
manifest.description = manifest.description.includes("dsh-api")
  ? manifest.description
  : `dsh-api: ${manifest.description}`;
manifest.repository = { type: "git", url: "git+https://github.com/pscly/dsh-api.git" };
manifest.homepage = "https://github.com/pscly/dsh-api#readme";
manifest.bugs = { url: "https://github.com/pscly/dsh-api/issues" };
// Every alias must be findable by the name people search for.
manifest.keywords = [...new Set([...(manifest.keywords ?? []), name, "dsh-api"])];
await writeFile(join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

// 2) client module id.
const clientPath = join(out, "lib", "client.js");
const client = await readFile(clientPath, "utf8");
const patchedClient = client.replace(
  /window\.__ModuleLoader__\.load\(\{\n(?:\s*\/\/[^\n]*\n)*\s*id: "[^"]+",/,
  `window.__ModuleLoader__.load({\n  // The client module id must equal the package name.\n  id: "${name}",`,
);
if (patchedClient === client) {
  console.error("没找到 __ModuleLoader__.load 的 id 行，别名包的浏览器模块会加载不上");
  process.exit(1);
}
await writeFile(clientPath, patchedClient);

// 3) README heading: a copy that still says "# dsh-api" ships the wrong product name to users.
for (const readme of ["README.md", "README.en.md"]) {
  const path = join(out, readme);
  try {
    const text = await readFile(path, "utf8");
    await writeFile(path, text.replace(/^# [^\n]+? · /, `# ${name} · `));
  } catch {
    // A copy without that file is not an error; the rest of the manifest is what installs.
  }
}

// 4) bundle patch row name.
const patchPath = join(out, "cordis.patch.yml");
const patch = await readFile(patchPath, "utf8");
const patchedPatch = patch.replace(/(\n\s+name: )"[^"]+"/, `$1"${name}"`);
if (patchedPatch === patch) {
  console.error("没找到 cordis.patch.yml 里的 name 行，装上去会 ERR_MODULE_NOT_FOUND");
  process.exit(1);
}
await writeFile(patchPath, patchedPatch);

console.log(`已生成 ${name} → ${out}`);
console.log(`校验：grep -n 'id: "${name}"' ${join(out, "lib", "client.js")}`);
