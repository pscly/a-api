/**
 * Photograph the pages `render.mjs` produced.
 *
 * Element screenshot, not a page clip: the browser this runs in may draw its own chrome, and a
 * published image should contain the panel and nothing else.
 *
 * Usage:
 *   node scripts/screenshots/render.mjs
 *   python3 -m http.server 8099 --directory /tmp/dshapi-shot &
 *   node scripts/screenshots/capture.mjs --base http://127.0.0.1:8099
 *
 * `--cdp ws://…` photographs through a real browser (for example a fingerprint profile on another
 * machine); without it the script launches its own Chromium.
 * @module dsh-api/scripts/screenshots/capture
 */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

const require = createRequire(join(process.env.PLAYWRIGHT_ROOT ?? root, "package.json"));
const { chromium } = require("playwright-core");

const arg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
};

const base = arg("--base", "http://127.0.0.1:8099");
const cdp = arg("--cdp", "");
const outDir = arg("--out", join(root, "assets", "screenshots"));
const width = Number(arg("--width", "564"));

const PAGES = ["panel-models", "panel-account", "panel-usage", "panel-recharge", "panel-diagnose"];

mkdirSync(outDir, { recursive: true });

const browser = cdp === ""
  ? await chromium.launch()
  : await chromium.connectOverCDP(cdp);
const context = cdp === "" ? await browser.newContext() : browser.contexts()[0] ?? await browser.newContext();

for (const name of PAGES) {
  const page = await context.newPage();
  await page.setViewportSize({ width: width + 40, height: 1400 });
  await page.goto(`${base}/${name}.html`, { waitUntil: "load", timeout: 30000 });
  await page.waitForTimeout(350);
  // `[data-dshapi]` marks the scope on several nested wrappers, so the first one is the frame.
  const target = page.locator("[data-dshapi]").first();
  const box = await target.boundingBox();
  if (box === null) {
    console.log(`${name}: no panel node`);
    await page.close();
    continue;
  }
  const file = join(outDir, `${name.replace(/^panel-/, "")}.png`);
  // A full-page screenshot of the frame keeps long lists (36 models) intact; the panel itself is the
  // document body, so there is nothing else in the image.
  await page.screenshot({ path: file, fullPage: true });
  console.log(`${file} ${Math.round(box.width)}x${Math.round(box.height)}`);
  await page.close();
}

if (cdp === "") await browser.close();
