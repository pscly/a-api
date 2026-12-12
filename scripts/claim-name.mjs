/**
 * When a package name frees up, take it in one command.
 *
 * `dsh-api` is held by a placeholder package that declares itself "name reserved". npm's policy says
 * a squatted name may be removed at their discretion, and that removal puts the name back in the
 * public pool — first publisher wins. This script answers the only question that matters at that
 * moment ("is it free yet?") and, when it is, builds a correctly-renamed copy of this package and
 * publishes it.
 *
 * Usage:
 *   node scripts/claim-name.mjs --name dsh-api            # check only
 *   node scripts/claim-name.mjs --name dsh-api --publish  # publish when free
 *   node scripts/claim-name.mjs --name dsh-api --watch 600 --publish   # poll every 10 minutes
 *
 * A name counts as free when the registry answers 404. Being "unpublished but tombstoned" also
 * answers 404 and yet refuses a republish; the script reports the server's answer instead of
 * pretending it knows which case it is.
 * @module dsh-api/scripts/claim-name
 */
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

/** @param {string} name @param {...string} rest */
const arg = (name, ...rest) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? (rest[0] ?? undefined) : process.argv[index + 1];
};

const target = arg("--name", "dsh-api");
const shouldPublish = process.argv.includes("--publish");
const watchSeconds = Number(arg("--watch", "0")) || 0;

/** @param {string} name */
async function isFree(name) {
  const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name).replace(/^%40/, "@")}`, {
    headers: { Accept: "application/json" },
  });
  if (response.status === 404) return { free: true };
  if (response.status === 200) {
    const body = await response.json().catch(() => ({}));
    return { free: false, version: body?.["dist-tags"]?.latest ?? "?", modified: body?.time?.modified };
  }
  return { free: false, status: response.status };
}

/**
 * Build a renamed copy of this package under `name`, then publish it.
 *
 * The rename goes through `build-alias.mjs`, which changes the three places a DSH plugin's identity
 * lives (manifest name, client module id, patch row name) — a copy renamed by hand installs and
 * then fails to load.
 * @param {string} name
 */
async function claim(name) {
  const out = await mkdtemp(join(tmpdir(), "claim-"));
  const destination = join(out, name.replace("/", "-"));
  execFileSync(process.execPath, [join(root, "scripts", "build-alias.mjs"), name, destination], { stdio: "inherit" });
  try {
    execFileSync("npm", ["publish", destination, "--ignore-scripts"], { stdio: "inherit" });
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

const check = async () => {
  const state = await isFree(target);
  const at = new Date().toISOString().slice(11, 19);
  if (state.free) {
    console.log(`${at}  ${target} 可用（registry 返回 404）`);
    if (shouldPublish) {
      console.log(`正在以 ${target} 发布…`);
      await claim(target);
      console.log(`完成。用 npm view ${target} version 复核。`);
      return true;
    }
    return true;
  }
  console.log(`${at}  ${target} 仍被占用（latest=${state.version}，最后修改 ${state.modified ?? "未知"}）`);
  return false;
};

if ((await check()) === true || watchSeconds === 0) {
  process.exit(0);
}

const timer = setInterval(async () => {
  try {
    if ((await check()) === true) {
      clearInterval(timer);
      process.exit(0);
    }
  } catch (error) {
    console.log(`检查失败：${error instanceof Error ? error.message : error}`);
  }
}, watchSeconds * 1000);
