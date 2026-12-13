/**
 * Render the panel to static HTML, one file per tab, for the reference screenshots.
 *
 * The panel is a client module: it only appears inside DSH's settings page, which has no address
 * of its own. Driving the real app to photograph it is slow and fragile, so this script renders the
 * same components the app renders, with the host's own stylesheet and synthetic data. That is
 * repeatable and diffable, and it is exactly what `test/client-render.mjs` asserts against.
 *
 * Usage:
 *   node scripts/screenshots/render.mjs > /dev/null      # writes /tmp/dshapi-shot/*.html
 *   node scripts/screenshots/render.mjs --out DIR
 *
 * Requires `react` and `react-dom/server` resolvable from the repository root (dev only; not a
 * runtime dependency).
 * @module dsh-api/scripts/screenshots/render
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DIAGNOSE, STATUS, TOPUP, USAGE } from "./fixtures.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

/** Where the host's own CSS lives, so the harness uses real tokens rather than invented colors. */
const THEME_DIR = join(
  process.env.DSH_INSTALL_DIR ?? "/usr/lib/node_modules/@deepseek-ai/dsh",
  "node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles",
);

const require = createRequire(join(root, "package.json"));
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

/**
 * Load `lib/client.js` the way the browser does.
 *
 * The module registers itself through `window.__ModuleLoader__.load({id, factory})` and asks the
 * factory for `react`. Handing it a `require` that returns this React is the whole trick, and it is
 * why the harness needs no bundler.
 */
function loadClient() {
  const source = readFileSync(join(root, "lib", "client.js"), "utf8");
  let captured;
  const window = {
    __ModuleLoader__: { load: (definition) => { captured = definition; } },
    localStorage: {
      store: new Map(),
      getItem(key) { return this.store.has(key) ? this.store.get(key) : null; },
      setItem(key, value) { this.store.set(key, String(value)); },
    },
  };
  // eslint-disable-next-line no-new-func
  new Function("window", "console", source)(window, console);
  const module = captured.factory((name) => {
    if (name === "react") return React;
    throw new Error(`the panel asked for an unexpected module: ${name}`);
  });
  return { module, window };
}

/** The panel's own stylesheet, lifted out of the module so the harness can inline it. */
function panelCss(source) {
  const match = /const STYLES_CSS = `([\s\S]*?)`;\n/.exec(source);
  if (match === null) throw new Error("STYLES_CSS not found in lib/client.js");
  return match[1];
}

function themeCss() {
  const parts = [];
  for (const file of ["base.css", "design-platform.css"]) {
    try {
      parts.push(readFileSync(join(THEME_DIR, file), "utf8"));
    } catch {
      // A missing theme file only costs fidelity; the panel's own tokens have fallbacks.
    }
  }
  return parts.join("\n");
}

const PAGES = [
  // First run: what a new install actually shows. Worth a fixture of its own — it is the screen
  // users meet before anything else works, and it is where the site address gets set.
  { name: "panel-signin", tab: "account", title: "首次上手", signIn: true },
  { name: "panel-models", tab: "models", title: "模型市场" },
  { name: "panel-account", tab: "account", title: "账号与令牌" },
  { name: "panel-usage", tab: "usage", title: "用量" },
  { name: "panel-recharge", tab: "recharge", title: "充值" },
  { name: "panel-diagnose", tab: "diagnose", title: "诊断" },
];

function pageHtml({ title, tab, body, css, theme, dark }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${title}</title>
<style>${css}</style>
<style>${theme}</style>
<style>
  html, body { margin: 0; padding: 0; background: var(--dsw-alias-bg-base, #fff); }
  body { padding: 14px; font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  .shot-frame { width: 564px; }
</style>
</head>
<body${dark ? " data-ds-dark-theme" : ""} data-dshapi-shot="${tab}">
<div class="shot-frame" data-dshapi>${body}</div>
</body>
</html>`;
}

const outIndex = process.argv.indexOf("--out");
const outDir = outIndex === -1 ? "/tmp/dshapi-shot" : process.argv[outIndex + 1];
mkdirSync(outDir, { recursive: true });

const source = readFileSync(join(root, "lib", "client.js"), "utf8");
const css = panelCss(source);
const theme = themeCss();

for (const page of PAGES) {
  // A fresh module per page: the store is module-level, so a shared instance would leak the
  // previous page's tab and data into this one.
  const { module, window } = loadClient();
  window.localStorage.setItem("dsh-api:tab", page.tab);
  module.statusStore.state = page.signIn === true
    ? { ...STATUS, loggedIn: false, expired: false, unconfigured: true, apiBase: "https://api.example.com", hasKey: false, keyMasked: "", quota: null, usedQuota: null, shouldShowSignIn: true }
    : STATUS;
  module.statusStore.error = "";

  // Tabs that fetch on mount need their data before render; SSR never runs effects, so `Section`
  // takes a fixture seam instead.
  const body = renderToStaticMarkup(
    React.createElement(module.Section, { fixtures: { usage: USAGE, topup: TOPUP, diagnose: DIAGNOSE } }),
  );
  const html = pageHtml({
    title: page.title,
    tab: page.tab,
    body,
    css,
    theme,
    dark: process.env.DARK === "1",
  });
  const file = join(outDir, `${page.name}.html`);
  writeFileSync(file, html);
  console.log(`${file} (${html.length} bytes)`);
}
