/**
 * Link the host packages the plugin imports at runtime.
 *
 * They are peer dependencies on purpose: a plugin must share the host's single copy of
 * `LlmAdapter`, or `instanceof` checks in the registry fail. npm cannot install a package that is
 * also declared as a peer (it assumes the consumer provides it), so local development and CI link
 * them from an installed DSH instead.
 *
 * Resolution order — every candidate is probed for `dsh-llm`, because a DSH installed next to this
 * package hoists its own dependencies to the top level while a global install nests them under
 * `dsh/node_modules`:
 *
 *   1. `$DSH_PACKAGES` (an explicit `@deepseek-ai` directory)
 *   2. `./node_modules/@deepseek-ai` — `npm install --no-save @deepseek-ai/dsh` in this repo
 *   3. `<npm root -g>/@deepseek-ai/dsh/node_modules/@deepseek-ai` — a global install
 *   4. `<npm root -g>/@deepseek-ai` — a global install that hoisted
 *   5. `$DSH_HOME/node_modules/@deepseek-ai`
 */
import { createRequire } from "node:module";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const WANTED = ["dsh-llm", "dsh-tools", "dsh-credentials", "dsh-web", "cordis", "schemastery"];

function globalRoot() {
  try {
    return execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

/** @returns {string[]} every directory worth probing, most specific first */
function candidates() {
  const out = [];
  if (process.env.DSH_PACKAGES) out.push(process.env.DSH_PACKAGES);

  out.push(join(process.cwd(), "node_modules", "@deepseek-ai"));

  const root = globalRoot();
  if (root !== undefined) {
    out.push(join(root, "@deepseek-ai", "dsh", "node_modules", "@deepseek-ai"));
    out.push(join(root, "@deepseek-ai"));
  }

  if (process.env.DSH_HOME) out.push(join(process.env.DSH_HOME, "node_modules", "@deepseek-ai"));
  return out;
}

/**
 * Whether a candidate really holds the host packages.
 *
 * A `dsh-llm` that is **itself a symlink** is not a host: that is the broken state this script
 * creates when it mistakes its own output for a source, and treating it as one replaced every
 * working link with a self-referential link (`require.resolve` then fails for all six packages).
 *
 * A candidate that *is* this package's `node_modules/@deepseek-ai` is legitimate — that is exactly
 * where `npm install --no-save @deepseek-ai/dsh` puts the host in CI — as long as the entries are
 * real directories.
 * @param {string} dir
 */
function usable(dir) {
  try {
    if (!existsSync(dir) || !readdirSync(dir).includes("dsh-llm")) return false;
    const entry = lstatSync(join(dir, "dsh-llm"));
    return entry.isDirectory() && !entry.isSymbolicLink();
  } catch {
    return false;
  }
}

const source = candidates().find(usable);

if (!source) {
  console.error(
    "找不到 DSH 的包目录。以下任一做法都可以：\n"
    + "  npm install --no-save --ignore-scripts @deepseek-ai/dsh@0.2.2-rc.5\n"
    + "  npm i -g @deepseek-ai/dsh\n"
    + "  DSH_PACKAGES=/path/to/@deepseek-ai node scripts/link-host.mjs",
  );
  process.exit(1);
}

const target = join(process.cwd(), "node_modules", "@deepseek-ai");
mkdirSync(target, { recursive: true });

let linked = 0;
for (const name of WANTED) {
  const from = join(source, name);
  if (!existsSync(from)) continue;
  const to = join(target, name);
  // A host installed *into* this package is already in place; deleting it here would delete the
  // very package we are about to link to. `to` may not exist yet (a fresh clone with a global DSH),
  // and `realpathSync` throws ENOENT rather than returning undefined — hence the existence test.
  if (existsSync(to) && realpathSync(from) === realpathSync(to) && !lstatSync(to).isSymbolicLink()) {
    linked += 1;
    continue;
  }
  rmSync(to, { force: true, recursive: true });
  symlinkSync(from, to, "dir");
  linked += 1;
}

// `@deepseek-ai/schemastery` is the schema library's package name; keep the alias the plugin imports.
const require = createRequire(join(process.cwd(), "package.json"));
try {
  require.resolve("@deepseek-ai/schemastery");
} catch {
  const alias = join(source, "schemastery");
  if (existsSync(alias)) symlinkSync(alias, join(target, "schemastery"), "dir");
}

console.log(`已链接 ${linked} 个宿主包 ← ${source}`);
