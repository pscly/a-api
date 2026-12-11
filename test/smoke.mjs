/**
 * The happy path, end to end, against a fake New API server.
 *
 * What this proves is the thing the fake server was built to be strict about: a login produces a
 * token whose **plaintext** works, the catalogue carries prices and windows derived from the site's
 * own price table, and every panel route answers the shape the UI reads.
 * @module dsh-api/test/smoke
 */
import { attempt, equal, group, matches, ok, report } from "./assert.mjs";
import { FakeCredentials, FakeGateway, SITE, tempHome } from "./fake-world.mjs";
import { NewApiGateway } from "../lib/gateways/newapi/index.js";
import { ModelCatalog } from "../lib/catalog.js";
import { PanelStore } from "../lib/panel-store.js";
import { SessionStore } from "../lib/session.js";
import { makeRoutes } from "../lib/routes.js";
import { moneyFromStatus, buildFactTable, formatQuota, pricePerMTokens } from "../lib/pricing.js";
import { provisionAccount } from "../lib/provision.js";

const home = await tempHome();
const fake = new FakeGateway();
const credentials = new FakeCredentials();

const gateway = new NewApiGateway({
  apiBase: () => SITE,
  timeoutMs: () => 5000,
  fetchImpl: fake.fetch,
});

const session = new SessionStore({
  credentials: () => credentials,
  apiKeyEnv: () => "DSHAPI_KEY",
  keyName: () => "dsh",
  api: gateway,
  profile: () => "test",
  scope: "llm-dshapi",
  id: "session",
  logger: { info() {}, warn() {} },
});

const panel = new PanelStore({ path: () => home.path("panel.json") });
await panel.load();

const catalog = new ModelCatalog({
  api: gateway,
  cachePath: () => home.path("models.json"),
  apiBase: () => SITE,
  apiKey: () => session.apiKey(),
  panel,
  visibleModels: () => [],
  defaultContextWindow: () => 128000,
  logger: { info() {}, warn() {} },
});

let site = {};
const refreshSite = async () => {
  site = moneyFromStatus(await gateway.siteStatus());
  return site;
};

const routes = makeRoutes({
  gateway,
  session,
  catalog,
  panel,
  cfg: () => ({
    apiBase: SITE,
    keyName: "dsh",
    keyGroup: "",
    feedbackEmail: "pscay@example.com",
    quotaPerUnit: 500000,
    requestTimeoutMs: 5000,
    autoDefaultModel: false,
  }),
  site: () => site,
  refreshSite,
  refreshCatalog: async (key) => {
    const count = await catalog.refresh(key);
    await catalog.refreshPricing().catch(() => {});
    return count;
  },
  probe: async () => ({ probed: [], failing: 0 }),
  logger: { info() {}, warn() {} },
  version: "0.2.0-test",
});

/** Call one route the way the host does: a bare req/res pair, no HTTP. */
async function call(path, { method = "GET", body, origin = SITE, remoteAddress = "127.0.0.1" } = {}) {
  const route = routes.find((entry) => entry.path === path);
  if (route === undefined) throw new Error(`no route for ${path}`);
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = {
    method,
    headers: {
      host: "relay.example.com",
      ...(origin === undefined ? {} : { origin }),
      ...(method === "GET" ? {} : { "content-type": "application/json" }),
    },
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() {
      for (const chunk of payload) yield chunk;
    },
  };
  let text = "";
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(body_) { text = body_; },
  };
  await route.handler(req, res);
  return { status: res.statusCode, body: text === "" ? undefined : JSON.parse(text) };
}

group("[1] 站点自述与登录");
await refreshSite();
equal("站点名与版本", { name: site.siteName, version: site.siteVersion }, { name: "Relay Example", version: "v1.0.0-rc.52" });
equal("计价货币", { type: site.displayType, symbol: site.symbol, perUnit: site.quotaPerUnit }, { type: "CNY", symbol: "¥", perUnit: 500000 });

const auth = await call("/api/dshapi/auth", { method: "POST", body: { username: "user@example.com", password: "secret" } });
equal("登录成功", auth.status, 200);
const steps = auth.body.data.steps;
ok("每个步骤都成功", steps.every((step) => step.ok), JSON.stringify(steps.filter((step) => !step.ok)));
ok("令牌是明文（不是掩码）", /^sk-[a-z0-9]{48}$/.test(auth.body.data.state.keyMasked) === false);
equal("登录后已登录", auth.body.data.state.loggedIn, true);
ok("令牌已保存", typeof (await session.apiKey()) === "string" && (await session.apiKey()).startsWith("sk-"));

group("[2] 令牌与掩码");
ok("站点列表里的 key 是掩码", fake.tokens[0].key !== (await session.apiKey()));
ok("保存下来的是明文", (await session.apiKey()).length === 51);
ok("取回明文走的是 /key 端点", fake.callCount("/api/token/1/key") >= 1);

group("[3] 模型目录与价格");
const count = await catalog.refresh(await session.apiKey());
equal("模型数量", count, 7);
const visible = catalog.visible();
equal("只读模型的模型不进选择器", visible.some((model) => model.id === "native-only"), false);
equal("出图模型仍在目录里", catalog.catalogue().some((model) => model.id === "painter"), true);

const byId = new Map(visible.map((model) => [model.id, model]));
equal("128K 标签解析", byId.get("cheap-chat").contextWindow, 128000);
equal("1M 标签解析", byId.get("reasoner").contextWindow, 1000000);
equal("500K 标签解析", byId.get("half-m").contextWindow, 500000);
equal("没有标签走兜底", byId.get("untagged").contextWindow, 128000);
equal("兜底的来源标记", byId.get("untagged").contextSource, "default");
equal("站点标签的来源标记", byId.get("reasoner").contextSource, "site");
equal("识图能力", byId.get("seer").vision, true);
equal("思考能力", byId.get("reasoner").reasoning, true);
ok("没有思考标签就没有思考等级", catalog.reasoningFor("cheap-chat") === undefined);

const table = buildFactTable(await gateway.pricing());
equal("价格表读取了 7 个模型", table.facts.size, 7);
const cheap = pricePerMTokens(table.facts.get("cheap-chat"), { quotaPerUnit: 500000, groupRatio: 1 });
equal("每 1M 输入价格", cheap.input, 1);
equal("每 1M 输出价格", cheap.output, 4);
equal("缓存命中价格", cheap.cached, 0.1);
ok("按次计费的模型没有 token 价格", pricePerMTokens(table.facts.get("painter"), { quotaPerUnit: 500000 }) === undefined);

group("[4] 面板状态");
const status = await call("/api/dshapi/status");
equal("状态码", status.status, 200);
const state = status.body.data;
equal("已登录", state.loggedIn, true);
equal("额度", state.quota, 5_000_000);
equal("余额显示", formatQuota(5_000_000, state.money).text, "¥10.00");
equal("模型数", state.models.models.length, 6);
ok("价格已读取", state.models.pricingFetchedAt > 0);
equal("反馈邮箱来自配置", state.feedbackEmail, "pscay@example.com");

group("[5] 诊断");
const diagnose = await call("/api/dshapi/diagnose");
equal("诊断返回", diagnose.status, 200);
ok("结论是一句话", typeof diagnose.body.data.summary === "string" && diagnose.body.data.summary !== "");
ok("检查项覆盖登录/令牌/额度/目录/价格", ["login", "key", "quota", "catalog", "pricing"].every(
  (id) => diagnose.body.data.checks.some((check) => check.id === id),
));
ok("全部检查通过", diagnose.body.data.ok === true, JSON.stringify(diagnose.body.data.checks.filter((c) => !c.ok)));

group("[6] 用量与充值");
const usage = await call("/api/dshapi/usage");
equal("用量返回", usage.status, 200);
equal("日志条数", usage.body.data.logs.items.length, 2);
equal("按天数据", usage.body.data.daily.length, 3);
const topup = await call("/api/dshapi/topup");
equal("充值选项", topup.body.data.info.amount_options, [1, 10, 50]);
equal("邀请码", topup.body.data.aff, "AFF123");
const redeem = await call("/api/dshapi/topup/redeem", { method: "POST", body: { code: "GOOD-CODE" } });
equal("兑换成功", redeem.status, 200);
equal("兑换后额度", redeem.body.data.state.quota, 6_000_000);
const badRedeem = await call("/api/dshapi/topup/redeem", { method: "POST", body: { code: "BAD" } });
equal("错码被拒（不是 2xx）", badRedeem.status, 400);
matches("错码说人话", /兑换失败/, badRedeem.body.error);

group("[7] 模型可见性与窗口覆盖");
const hide = await call("/api/dshapi/models/visible", { method: "POST", body: { ids: ["cheap-chat", "reasoner"] } });
equal("可见列表", hide.body.data.ids, ["cheap-chat", "reasoner"]);
equal("选择器只剩两个", hide.body.data.state.models.models.length, 2);
const showAll = await call("/api/dshapi/models/visible", { method: "POST", body: { ids: [] } });
equal("全选存成空列表", showAll.body.data.ids, []);
equal("又都回来了", showAll.body.data.state.models.models.length, 6);

const override = await call("/api/dshapi/models/context", { method: "POST", body: { id: "cheap-chat", contextWindow: 32000 } });
equal("覆盖窗口", override.body.data.overrides["cheap-chat"], 32000);
const resolved = catalog.visible().find((model) => model.id === "cheap-chat");
equal("覆盖生效", { window: resolved.contextWindow, source: resolved.contextSource }, { window: 32000, source: "panel" });
const cleared = await call("/api/dshapi/models/context", { method: "POST", body: { id: "cheap-chat" } });
ok("清除覆盖", cleared.body.data.overrides["cheap-chat"] === undefined);

group("[8] 令牌动作");
const rebuilt = await call("/api/dshapi/key", { method: "POST", body: {} });
equal("复用同名令牌", rebuilt.body.data.reused, true);
const reveal = await call("/api/dshapi/key/reveal", { method: "POST", body: {} });
ok("能取回明文", typeof reveal.body.data.key === "string" && reveal.body.data.key.endsWith(fake.tokens[0].key.slice(-4)));

group("[9] 退出");
const logout = await call("/api/dshapi/logout", { method: "POST", body: {} });
equal("退出成功", logout.status, 200);
equal("退出后未登录", logout.body.data.state.loggedIn, false);
equal("凭据已清", await session.read(), undefined);
equal("模型目录已清", (await call("/api/dshapi/models")).body.data.models.length, 0);

group("[10] 未登录时的错误是句子");
const noAuth = await call("/api/dshapi/usage");
equal("未登录返回 400", noAuth.status, 400);
matches("提示去登录", /登录/, noAuth.body.error);

await home.cleanup();
report();
