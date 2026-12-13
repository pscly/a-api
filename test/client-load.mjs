/**
 * The client module, loaded the way a browser loads it, and rendered without a browser.
 *
 * Two things are being pinned here:
 *
 * 1. **the module contract** — `window.__ModuleLoader__.load({id, factory})`, a factory that asks the
 *    host for `react`, and the exports the host slots need;
 * 2. **crash resistance** — a plugin's slot entry is blanked when its component throws, so every
 *    component has to survive the half-loaded answers a real panel meets: `state` null, an empty
 *    model list, a snapshot from an older version with fields missing.
 *
 * `react-dom/server` is a dev-only dependency; the test skips itself when it is absent rather than
 * failing a fresh clone that has not installed it.
 * @module dsh-api/test/client-load
 */
import { equal, group, ok, report } from "./assert.mjs";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DIAGNOSE, STATUS, TOPUP, USAGE } from "../scripts/screenshots/fixtures.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "package.json"));

let React;
let renderToStaticMarkup;
try {
  React = require("react");
  renderToStaticMarkup = require("react-dom/server").renderToStaticMarkup;
} catch (error) {
  // CI sets DSHAPI_REQUIRE_CLIENT so the panel is always rendered there; a silent skip would let a
  // broken panel ship green. Locally the test skips, because react is a devDependency and a
  // `NODE_ENV=production` shell legitimately does not install it.
  if (process.env.DSHAPI_REQUIRE_CLIENT === "1") {
    console.error(`面板测试需要 react / react-dom：${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
  console.log("跳过：没有装 react / react-dom（npm i -D react react-dom，或取消 NODE_ENV=production 之后再跑）");
  process.exit(0);
}

/**
 * Load `lib/client.js` with a fake loader and a minimal `window`.
 *
 * The module registers itself into `window.__ModuleLoader__`; handing the captured factory a
 * `require` that answers `react` is the entire integration, which is the point — a panel that
 * needed anything else from the host would be documented in `package.json`'s `dsh.client.inject`.
 */
function loadClient({ storage = new Map() } = {}) {
  const source = readFileSync(join(root, "lib", "client.js"), "utf8");
  let captured;
  const window = {
    __ModuleLoader__: { load: (definition) => { captured = definition; } },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    open: () => null,
  };
  // eslint-disable-next-line no-new-func
  new Function("window", "console", source)(window, console);
  if (captured === undefined) throw new Error("lib/client.js did not call window.__ModuleLoader__.load");
  const asked = [];
  const exported = captured.factory((name) => {
    asked.push(name);
    if (name === "react") return React;
    throw new Error(`the panel asked for ${name}`);
  });
  return { definition: captured, exported, window, asked };
}

/** Render one component, capturing a throw instead of failing the file. */
function render(element) {
  try {
    return { ok: true, html: renderToStaticMarkup(element) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

group("[1] 模块契约");
{
  const { definition, exported, asked } = loadClient();
  equal("模块 id 是包名", definition.id, "a-apis");
  equal("只要了 react", asked, ["react"]);
  ok("导出 apply", typeof exported.apply === "function");
  ok("声明 slots 注入", Array.isArray(exported.inject) && exported.inject.includes("slots"));
  for (const name of ["Section", "ModelsTab", "AccountTab", "UsageTab", "RechargeTab", "DiagnoseTab", "FeedbackTab", "HeroSummary", "SignInView", "BalanceBadge", "LoginNudge", "SidebarCard"]) {
    ok(`导出 ${name}`, typeof exported[name] === "function", typeof exported[name]);
  }
}

group("[2] 每个标签页都能渲染");
{
  const fixtures = { usage: USAGE, topup: TOPUP, diagnose: DIAGNOSE };
  for (const tab of ["models", "account", "usage", "recharge", "diagnose", "feedback"]) {
    const storage = new Map([["dsh-api:tab", tab]]);
    const { exported } = loadClient({ storage });
    exported.statusStore.state = STATUS;
    exported.statusStore.error = "";
    const result = render(React.createElement(exported.Section, { fixtures }));
    ok(`${tab} 渲染成功`, result.ok, result.error);
    if (result.ok) {
      ok(`${tab} 不是空白`, result.html.length > 400, `${result.html.length} 字节`);
    }
  }
}

group("[3] 半截数据不炸");
// The panel is a slot entry: a component that throws is replaced by nothing, with one console line
// nobody reads. Every tab therefore has to survive a status payload that is missing fields, and a
// list that is not an array.
{
  const { exported } = loadClient();
  const seeds = [
    ["state 为 null", null],
    ["只有 loggedIn", { loggedIn: true }],
    ["没有 models 字段", { loggedIn: true, money: {} }],
    ["models 是空对象", { loggedIn: true, money: {}, models: {}, panel: {} }],
    ["all 里有缺字段的条目", { loggedIn: true, money: { symbol: "¥" }, models: { all: [{ id: "x" }], models: [{ id: "x" }] }, panel: {} }],
    ["panel.visible 不是数组", { loggedIn: true, money: {}, models: { all: [], models: [] }, panel: { visible: "oops" } }],
    ["money 是 null", { loggedIn: true, money: null, models: { all: [], models: [] }, panel: {} }],
    ["all 里有 null 条目", { loggedIn: true, money: {}, models: { all: [null, { id: "x" }, 7], models: [] }, panel: { visible: [] } }],
    ["quota 为 null（读资料失败）", { loggedIn: true, money: { symbol: "¥" }, quota: null, usedQuota: null, requestCount: null, models: { all: [], models: [] }, panel: {} }],
    ["panel.contextOverrides 是字符串", { loggedIn: true, money: {}, models: { all: [], models: [] }, panel: { contextOverrides: "oops" } }],
  ];
  for (const [label, state] of seeds) {
    exported.statusStore.state = state;
    exported.statusStore.error = "";
    const result = render(React.createElement(exported.Section));
    ok(`不炸：${label}`, result.ok, result.error);
  }
}

group("[4] 登录前的界面");
{
  const { exported } = loadClient();
  exported.statusStore.state = { loggedIn: false, apiBase: "https://relay.example.com", keyName: "dsh" };
  const result = render(React.createElement(exported.Section));
  ok("渲染成功", result.ok, result.error);
  ok("有用户名输入框", result.html.includes('placeholder="站点上的账号"'));
  ok("有密码框", result.html.includes('type="password"'));
  ok("说了密码不落盘", result.html.includes("不会存下来"));
}

group("[5] 已登录时首屏显示钱与模型");
{
  const { exported } = loadClient();
  exported.statusStore.state = STATUS;
  const result = render(React.createElement(exported.Section, { fixtures: { usage: USAGE, topup: TOPUP, diagnose: DIAGNOSE } }));
  ok("渲染成功", result.ok, result.error);
  ok("显示站点名", result.html.includes("SVP AI"));
  ok("显示余额", result.html.includes("¥16.84"));
  ok("显示账号", result.html.includes("example-user"));
  ok("显示价格", result.html.includes("¥14.60"));
  ok("显示上下文标签", result.html.includes("1M 上下文"));
  ok("显示窗口来源", result.html.includes("站点标签"));
}

group("[6] 无障碍约定");
{
  const { exported } = loadClient();
  exported.statusStore.state = STATUS;
  const html = render(React.createElement(exported.Section, { fixtures: { usage: USAGE, topup: TOPUP, diagnose: DIAGNOSE } })).html;
  ok("标签页用 role=tab", html.includes('role="tab"'));
  ok("开关用 role=switch + aria-checked", html.includes('role="switch"') && html.includes('aria-checked='));
  ok("标签栏有名字", html.includes('aria-label="dsh-api 面板"'));
  ok("搜索框有名字", html.includes('aria-label="搜索模型"'));
  ok("选中的标签页标记 aria-selected", html.includes('aria-selected="true"'));
  // A tablist without these three is announced as six tabs that control nothing, and Tab
  // stops on every one of them instead of the arrow keys moving between them.
  ok("每个标签页有 id 与 aria-controls", html.includes('id="dshapi-tab-models"') && html.includes('aria-controls="dshapi-panel-models"'));
  ok("面板用 role=tabpanel 并与标签页互相指认", html.includes('role="tabpanel"') && html.includes('aria-labelledby="dshapi-tab-models"'));
  ok("只有选中的标签页留在 Tab 序列里", html.includes('tabindex="0"') && html.includes('tabindex="-1"'));
}

group("[7] 注册的槽位");
{
  const { exported } = loadClient();
  const registered = [];
  const ctx = {
    effect: (run) => {
      const dispose = run();
      return dispose;
    },
    slots: {
      inject: (owner, factory) => { registered.push(owner); factory(); },
      register: (definition) => { registered.push(`${definition.name}#${definition.id}`); return () => {}; },
    },
  };
  exported.apply(ctx);
  for (const slot of ["settings.section", "settings.section.icon", "sidebar.footer.action", "conversation.hero.options", "conversation.input.right"]) {
    ok(`注入 ${slot}`, registered.includes(slot), registered.join(","));
  }
  ok("注册了设置分区", registered.includes("settings.section#newapi"));
  ok("注册了侧栏徽章（默认开启）", registered.includes("sidebar.footer.action#dshapi-quota"));
}

group("[8] 没有槽位的主机也能活着");
{
  const { exported } = loadClient();
  let threw = false;
  try {
    exported.apply({ effect: () => () => {}, slots: undefined });
  } catch {
    threw = true;
  }
  ok("apply 不抛", !threw);
}

group("[8b] 登录卡片里有找回密码的入口");
{
  const { exported } = loadClient();
  exported.statusStore.state = {
    loggedIn: false, apiBase: "https://relay.example.com", keyName: "dsh",
    money: { symbol: "¥", quotaPerUnit: 500000, rate: 1 }, models: { all: [], models: [] },
  };
  const html = render(React.createElement(exported.SignInView, { state: exported.statusStore.state, error: "", onAuth: async () => {} })).html;
  ok("有「忘记密码？」入口", html.includes("忘记密码"), html.slice(0, 120));
  ok("入口是按钮不是链接", /<button[^>]*>[^<]*忘记密码/.test(html), "按钮才能打开面板内的流程");
  ok("没有把用户先打发去站点", !html.includes("去站点重置") || html.includes("忘记密码"));
}

group("[9] 计费读不到时不吓人");
{
  const { exported } = loadClient();
  // `/status` sends `quota: null` when the profile read fails. That is "unknown", not "zero".
  exported.statusStore.state = {
    loggedIn: true,
    quota: null,
    usedQuota: null,
    requestCount: null,
    money: { symbol: "¥", quotaPerUnit: 500000, rate: 1 },
    models: { all: [], models: [] },
    panel: {},
    username: "u",
  };
  const result = render(React.createElement(exported.Section));
  ok("渲染成功", result.ok, result.error);
  ok("不显示 0 元余额", !result.html.includes("¥0.00"), result.html.slice(0, 120));
  ok("不出现「余额为 0」的警报", !result.html.includes("余额为 0"));
  ok("不把 null 直接印出来", !result.html.includes(">null<"));
}

group("[10] 会话内的三块挂件都能渲染");
{
  // These live in slots the settings page never mounts, which is exactly how a reference to a
  // missing hook (`useCallback`) survived review: the panel worked and the composer pill crashed
  // with "slot entry crashed in 'conversation.input.right'". Render each one on its own.
  for (const name of ["BalanceBadgeInner", "LoginNudgeInner", "SidebarCardInner", "HeroSummary"]) {
    const { exported } = loadClient();
    exported.statusStore.state = STATUS;
    const component = exported[name];
    if (typeof component !== "function") { ok(`${name} 有导出`, false); continue; }
    const result = render(React.createElement(component, {
      // A directory prop makes the badge take the "inside a session" path.
      directory: { getSnapshot: () => ({ current: { provider: "newapi", model: "claude-sonnet-5" } }), subscribe: () => () => {} },
      model: "claude-sonnet-5",
    }));
    ok(`${name} 渲染成功`, result.ok, result.error);
  }
}

group("[11] 记住的标签页");
{
  const storage = new Map([["dsh-api:tab", "recharge"]]);
  const { exported } = loadClient({ storage });
  equal("读回记住的标签", exported.__sections.readActiveTab(), "recharge");
  exported.__sections.writeActiveTab("usage");
  equal("写回", storage.get("dsh-api:tab"), "usage");
  const bad = new Map([["dsh-api:tab", "nope"]]);
  equal("非法值回到默认", loadClient({ storage: bad }).exported.__sections.readActiveTab(), "models");
  equal("有效标签清单", exported.__sections.VALID_TABS, ["models", "account", "usage", "recharge", "diagnose", "feedback"]);
}

report();
