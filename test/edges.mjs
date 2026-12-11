/**
 * The sharp edges: the failures a working happy path hides.
 *
 * Each group here exists because the corresponding bug was real at some point, either in this
 * repository or in the plugin it was forked from:
 *
 * - storing the **masked** key the gateway lists (every chat then answers 401);
 * - trusting a 15-minute access token until it expires (the panel says "未登录" forever);
 * - retrying a refresh that the site refused for the wrong `Origin` (an unbounded loop);
 * - treating a `200 {success:false}` as success (the panel shows a blank where an error belongs);
 * - letting one profile's allowlist decide for another's.
 * @module dsh-api/test/edges
 */
import { attempt, equal, group, matches, ok, report } from "./assert.mjs";
import { FakeCredentials, FakeGateway, SITE, assertJsonValue, tempHome } from "./fake-world.mjs";
import { NewApiGateway } from "../lib/gateways/newapi/index.js";
import { encryptPassword } from "../lib/gateways/newapi/api.js";
import { ModelCatalog, normalizeModels, servesChat } from "../lib/catalog.js";
import { PanelStore, clampContext, cleanIds } from "../lib/panel-store.js";
import { SessionStore } from "../lib/session.js";
import { makeRoutes } from "../lib/routes.js";
import { GatewayError, explainGatewayMessage, findSetCookie, isMaskedKey, maskSecret, readableMessage } from "../lib/util.js";
import { buildFactTable, factsFromPricing, formatQuota, moneyFromStatus, parseContextTag, pricePerMTokens } from "../lib/pricing.js";
import { probeOrder, reasonOf } from "../lib/health.js";
import { pickToken, assertUsableKey } from "../lib/provision.js";
import { resolveConfig } from "../lib/config.js";

const home = await tempHome();
let sequence = 0;

/**
 * A wired plugin against a fresh fake site, so each group starts from a known state.
 * @param {object} [options]
 */
async function world(options = {}) {
  sequence += 1;
  const fake = new FakeGateway(options);
  const credentials = new FakeCredentials();
  const gateway = new NewApiGateway({ apiBase: () => options.site ?? SITE, timeoutMs: () => 5000, fetchImpl: fake.fetch });
  const session = new SessionStore({
    credentials: () => credentials,
    apiKeyEnv: () => `DSHAPI_KEY_${sequence}`,
    keyName: () => "dsh",
    api: gateway,
    profile: () => options.profile ?? "p",
    scope: "llm-dshapi",
    id: "session",
    logger: { info() {}, warn() {} },
  });
  const panel = new PanelStore({ path: () => home.path(`panel-${sequence}.json`) });
  await panel.load();
  const catalog = new ModelCatalog({
    api: gateway,
    cachePath: () => home.path(`models-${sequence}.json`),
    apiBase: () => options.site ?? SITE,
    apiKey: () => session.apiKey(),
    panel,
    visibleModels: () => [],
    defaultContextWindow: () => 128000,
    logger: { info() {}, warn() {} },
  });
  return { fake, credentials, gateway, session, panel, catalog };
}

/** Call one route in-process. */
function caller(routes) {
  return async function call(path, { method = "GET", body, origin = SITE, remoteAddress = "127.0.0.1", contentType } = {}) {
    const route = routes.find((entry) => entry.path === path);
    if (route === undefined) throw new Error(`no route: ${path}`);
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = {
      method,
      headers: {
        host: "relay.example.com",
        ...(origin === undefined ? {} : { origin }),
        ...(method === "GET" ? {} : { "content-type": contentType ?? "application/json" }),
      },
      socket: { remoteAddress },
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
      },
    };
    let text = "";
    const res = {
      statusCode: 0,
      setHeader() {},
      end(value) { text = value; },
    };
    await route.handler(req, res);
    return { status: res.statusCode, body: text === "" ? undefined : JSON.parse(text) };
  };
}

function routesFor(worldParts, overrides = {}) {
  let site = {};
  return makeRoutes({
    gateway: worldParts.gateway,
    session: worldParts.session,
    catalog: worldParts.catalog,
    panel: worldParts.panel,
    cfg: () => ({
      apiBase: SITE,
      keyName: "dsh",
      keyGroup: "",
      feedbackEmail: "x@example.com",
      quotaPerUnit: 500000,
      requestTimeoutMs: 5000,
      autoDefaultModel: false,
      ...overrides.config,
    }),
    site: () => site,
    refreshSite: async () => { site = moneyFromStatus(await worldParts.gateway.siteStatus()); return site; },
    refreshCatalog: async (key) => {
      const count = await worldParts.catalog.refresh(key);
      await worldParts.catalog.refreshPricing().catch(() => {});
      return count;
    },
    probe: overrides.probe ?? (async () => ({ probed: [], failing: 0 })),
    recentStreams: () => [],
    logger: { info() {}, warn() {} },
    version: "test",
  });
}

// ---------------------------------------------------------------------------

group("[1] 掩码密钥永远不能被当成密钥");
{
  const parts = await world();
  const routes = routesFor(parts);
  const call = caller(routes);
  const auth = await call("/api/dshapi/auth", { method: "POST", body: { username: "user", password: "secret" } });
  equal("登录成功", auth.status, 200);
  const key = await parts.session.apiKey();
  ok("保存的密钥不含星号", !key.includes("*"), key);
  ok("保存的密钥能通过推理端点", (await attempt(() => parts.gateway.gatewayModels(key))).ok);
  ok("isMaskedKey 能识别掩码", isMaskedKey("7XlB**********kg8B") && !isMaskedKey("sk-abc123"));
  const stored = await attempt(() => assertUsableKey("7XlB**********kg8B"));
  equal("掩码密钥被拒绝", stored.error.code, "masked_key");
}

group("[2] 访问令牌过期后自动续期，并且只重试一次");
{
  const parts = await world();
  const routes = routesFor(parts);
  const call = caller(routes);
  await call("/api/dshapi/auth", { method: "POST", body: { username: "user", password: "secret" } });

  // Push the stored session past its expiry: the next control call must refresh first.
  const stored = await parts.session.read();
  await parts.session.write({ ...stored, accessExpiresAt: Date.now() - 1000 });
  const before = parts.fake.callCount("/api/user/auth/refresh");
  const status = await call("/api/dshapi/status");
  equal("状态仍然可读", status.status, 200);
  ok("触发了一次续期", parts.fake.callCount("/api/user/auth/refresh") === before + 1, String(parts.fake.callCount("/api/user/auth/refresh")));
  const saved = await parts.session.read();
  ok("新令牌已落盘", saved.accessExpiresAt > Date.now());
  ok("刷新 cookie 已轮换", saved.refreshCookie.includes(parts.fake.refreshToken));

  // A single 401 on a live token: refresh, then retry the same call exactly once.
  parts.fake.expireAccessOnce = true;
  const beforeRetry = parts.fake.callCount("/api/user/auth/refresh");
  const second = await call("/api/dshapi/status");
  equal("401 之后仍然成功", second.status, 200);
  equal("只续期一次", parts.fake.callCount("/api/user/auth/refresh"), beforeRetry + 1);
}

group("[3] 续期失败要说清怎么修");
{
  const parts = await world({ requireOrigin: false });
  const routes = routesFor(parts);
  const call = caller(routes);
  await call("/api/dshapi/auth", { method: "POST", body: { username: "user", password: "secret" } });
  const stored = await parts.session.read();
  // Kill the refresh token on the server: this is what a password change or a logout elsewhere does.
  parts.fake.refreshToken = "someone-else-rotated-it";
  await parts.session.write({ ...stored, accessExpiresAt: Date.now() - 1000 });
  const status = await call("/api/dshapi/status");
  equal("状态码仍在 200（面板要能画出来）", status.status, 200);
  equal("但标记为已过期", status.body.data.expired, true);
  equal("登录状态为否", status.body.data.loggedIn, false);

  const usage = await call("/api/dshapi/usage");
  equal("其它接口给出 401", usage.status, 401);
  matches("提示重新登录", /重新登录|登录已过期/, usage.body.error);
}

group("[4] Origin 不对时给的是可操作的句子");
{
  const parts = await world();
  const gateway = new NewApiGateway({
    apiBase: () => "http://relay.example.com",
    timeoutMs: () => 5000,
    fetchImpl: (url, init) => parts.fake.fetch(String(url).replace("http://", "https://"), init),
  });
  const session = { accessToken: "x", refreshCookie: "new_api_refresh=stale", sid: "sid-1" };
  const failure = await attempt(() => gateway.refresh(session));
  equal("提示改站点地址", failure.error.code, "refresh_origin_rejected");
  matches("句子提到 Origin", /Origin|站点地址/, failure.error.message);
}

group("[5] 面板路由的守卫");
{
  const parts = await world();
  const routes = routesFor(parts);
  const call = caller(routes);
  const crossSite = await call("/api/dshapi/status", { origin: "https://evil.example.com", remoteAddress: "10.0.0.9" });
  equal("跨站读写被拒", crossSite.status, 403);
  equal("错误码", crossSite.body.code, "cross_origin");

  const sameOriginRemote = await call("/api/dshapi/status", { origin: "https://relay.example.com", remoteAddress: "10.0.0.9" });
  equal("同源的远程浏览器被允许", sameOriginRemote.status, 200);

  const loopbackNoOrigin = await call("/api/dshapi/status", { origin: undefined });
  equal("本机不需要 Origin", loopbackNoOrigin.status, 200);

  const wrongMethod = await call("/api/dshapi/auth", { method: "GET" });
  equal("方法不对 405", wrongMethod.status, 405);

  const wrongType = await call("/api/dshapi/auth", { method: "POST", body: { username: "user" }, contentType: "text/plain" });
  equal("非 JSON 415", wrongType.status, 415);
}

group("[6] 业务失败是 200 {success:false}，不能被当成功");
{
  const parts = await world();
  const routes = routesFor(parts);
  const call = caller(routes);
  const bad = await call("/api/dshapi/auth", { method: "POST", body: { username: "user", password: "wrong" } });
  equal("登录失败是 400", bad.status, 400);
  matches("翻译成中文并给出下一步", /用户名或密码/, bad.body.error);
  equal("没有写下半点会话", await parts.session.read(), undefined);
}

group("[7] 站点没有价格表时仍然能用");
{
  const parts = await world({ pricingDisabled: true });
  const routes = routesFor(parts);
  const call = caller(routes);
  const auth = await call("/api/dshapi/auth", { method: "POST", body: { username: "user", password: "secret" } });
  equal("登录不受影响", auth.status, 200);
  const state = auth.body.data.state;
  ok("模型目录来自 /v1/models", state.models.models.length > 0);
  const everything = state.models.all;
  equal("没有价格表时窗口走兜底", everything.find((model) => model.id === "reasoner").contextSource, "default");
  const diagnose = await call("/api/dshapi/diagnose");
  const pricingCheck = diagnose.body.data.checks.find((check) => check.id === "pricing");
  equal("诊断把价格表标为待处理", pricingCheck.ok, false);
  equal("整体不通过", diagnose.body.data.ok, false);
}

group("[8] 上下文窗口的解析与夹取");
{
  equal("1M", parseContextTag("1M"), 1_000_000);
  equal("128K", parseContextTag("128K"), 128_000);
  equal("1.5M", parseContextTag("1.5M"), 1_500_000);
  equal("512k 小写", parseContextTag("512k"), 512_000);
  ok("小数位之外的东西不算", parseContextTag("v1") === undefined);
  ok("空字符串不算", parseContextTag("") === undefined);
  ok("离谱的小值不算", parseContextTag("1") === undefined);
  equal("clip 下限", clampContext(10), undefined);
  equal("clip 上限", clampContext(1e12), 10_000_000);
  equal("合法值原样", clampContext(200000), 200000);
  equal("模板里的 1M 不会被当成窗口", factsFromPricing({ model_name: "x", tags: "对话,1M" }).contextWindow, 1_000_000);
}

group("[9] 允许列表与 profile 隔离");
{
  equal("只留字符串", cleanIds(["a", 1, {}, " b ", null]), ["a", "b"]);
  equal("去重", cleanIds(["a", "a", "b"]), ["a", "b"]);
  equal("超长 id 被丢", cleanIds(["x".repeat(300)]), []);
  equal("上限截断", cleanIds(Array.from({ length: 10 }, (_, i) => `m${i}`), 3).length, 3);

  const a = await world({ profile: "alpha" });
  const b = await world({ profile: "beta" });
  await a.panel.setVisible(["only-for-alpha"]);
  ok("另一个 profile 不受影响", b.panel.visible().length === 0);
  const config = resolveConfig({}, "alpha");
  ok("状态文件按 profile 隔开", config.panelPath.includes("alpha") && !config.panelPath.includes("beta"));
  ok("同一个 profile 的路径稳定", resolveConfig({}, "alpha").panelPath === resolveConfig({}, "alpha").panelPath);
}

group("[10] 错误信息翻译");
{
  matches("密码错", /用户名或密码/, explainGatewayMessage("Username or password is incorrect, or user has been banned"));
  matches("密码登录被关", /关闭了密码登录/, explainGatewayMessage("Password login has been disabled by administrator"));
  matches("令牌无效", /重建令牌/, explainGatewayMessage("Invalid token (request id: abc)"));
  matches("余额不足", /余额不足/, explainGatewayMessage("Insufficient user quota, remaining quota: ¥0.000000"));
  matches("令牌到上限", /令牌数量到上限/, explainGatewayMessage("Maximum number of tokens reached (30)"));
  matches("名字太长", /令牌名称太长/, explainGatewayMessage("Token name is too long"));
  matches("兑换失败", /兑换失败/, explainGatewayMessage("Redemption failed, please try again later"));
  matches("来源被拒", /来源/, explainGatewayMessage("request origin is not allowed"));
  matches("模型没渠道", /渠道/, explainGatewayMessage("Model x is not configured for any group available to this request"));
  ok("未知句子原样返回", explainGatewayMessage("something new").includes("something new"));
  matches("嵌套 error.message", /模型/, readableMessage({ error: { message: "model not configured for any group" } }, 404));
  matches("纯字符串", /余额不足/, readableMessage("insufficient balance", 403));
  equal("什么都没有时给状态码", readableMessage(undefined, 502), "站点返回 HTTP 502，没有说明原因");
}

group("[11] 密钥掩码与 cookie 解析");
{
  equal("短串整体掩掉", maskSecret("short"), "…");
  equal("长串留头尾", maskSecret("sk-1234567890abcdef"), "sk-123…cdef");
  const cookie = findSetCookie({ getSetCookie: () => ["a=1; Path=/", "new_api_refresh=abc.def; Path=/api/user/auth; HttpOnly"] }, "new_api_refresh");
  equal("取到 cookie 值", cookie.value, "abc.def");
  ok("找不到时 undefined", findSetCookie({ getSetCookie: () => ["x=1"] }, "new_api_refresh") === undefined);
}

group("[12] 会话记录必须是纯 JSON");
{
  const parts = await world();
  const login = await parts.gateway.login("user", "secret");
  // A login answer carries absent fields as `undefined`; the credential store rejects those.
  const withUndefined = { ...login, email: undefined, sid: undefined };
  await parts.session.write(withUndefined);
  const stored = await parts.session.read();
  let jsonSafe = true;
  try {
    assertJsonValue(stored, "grant");
  } catch {
    jsonSafe = false;
  }
  ok("写进去的没有 undefined", jsonSafe);
  ok("缺失字段被删掉而不是存成 null", !("email" in stored) || stored.email !== undefined);
  ok("能重新读出来", stored.accessToken === login.accessToken);

  // Two concurrent sign-ins must not both create a token.
  const fake2 = new FakeGateway();
  const credentials2 = new FakeCredentials();
  const gateway2 = new NewApiGateway({ apiBase: () => SITE, timeoutMs: () => 5000, fetchImpl: fake2.fetch });
  const session2 = new SessionStore({
    credentials: () => credentials2,
    apiKeyEnv: () => "K2",
    keyName: () => "dsh",
    api: gateway2,
    profile: () => "p",
    scope: "llm-dshapi",
    id: "session",
    logger: { info() {}, warn() {} },
  });
  const first = await gateway2.login("user", "secret");
  await session2.write(first);
  // Two concurrent provisions: the site allows duplicate names, so both tokens exist afterwards.
  // The plugin's answer is to serialise sign-ins (see `/auth`), not to make the gateway guess which
  // of two same-named tokens the caller meant — this test pins that reality down.
  const [left, right] = await Promise.all([
    gateway2.createKey(first, { name: "dsh" }),
    gateway2.createKey(first, { name: "dsh" }),
  ]);
  equal("站点上留下了两个同名令牌", fake2.tokens.length, 2);
  ok("两次返回的都是能用的明文", left.key.startsWith("sk-") && right.key.startsWith("sk-"));
  ok("明文确实来自站点的 /key 端点", (await attempt(() => gateway2.gatewayModels(left.key))).ok);
}

group("[13] 令牌选择与归属");
{
  const keys = [
    { id: 1, name: "other", key: "a", groupId: "vip" },
    { id: 2, name: "dsh", key: "b", groupId: "default" },
  ];
  equal("按名命中", pickToken({ keys, name: "dsh" }).id, 2);
  equal("分组不符时不复用", pickToken({ keys, name: "dsh", group: "vip" }), undefined);
  equal("没有同名就不复用", pickToken({ keys, name: "missing" }), undefined);
  equal("掩码条目不会被选（没有 id）", pickToken({ keys: [{ name: "dsh" }], name: "dsh" }), undefined);
}

group("[14] 目录形状与端点能力");
{
  const records = normalizeModels({ data: [{ id: "a", context_length: 32000, max_tokens: 4000 }, "b", { id: "a" }] });
  equal("字符串与对象混排、去重", records.map((model) => model.id), ["a", "b"]);
  equal("上游窗口被保留", records[0].contextWindow, 32000);
  equal("没有端点信息时认为可对话", servesChat(records[0]), true);
  equal("anthropic-only 不进对话选择器", servesChat({ id: "x", endpoints: ["anthropic"] }), false);
  equal("同时支持两种端点仍可用", servesChat({ id: "x", endpoints: ["anthropic", "openai"] }), true);
  equal("未知形状返回空数组", normalizeModels(undefined).length, 0);
  equal("非数组 data 不报错", normalizeModels({ data: {} }).length, 0);
}

group("[15] 价格与货币换算");
{
  const money = moneyFromStatus({ quota_per_unit: 500000, quota_display_type: "USD", usd_exchange_rate: 7.2 });
  equal("USD 时汇率按 1", money.rate, 1);
  equal("USD 符号", money.symbol, "$");
  const cny = moneyFromStatus({ quota_per_unit: 1_000_000, quota_display_type: "CNY", usd_exchange_rate: 7 });
  equal("CNY 时换算乘汇率", formatQuota(1_000_000, cny).text, "¥7.00");
  const tokensOnly = moneyFromStatus({ display_in_currency: false });
  equal("不显示货币时按额度", formatQuota(500000, tokensOnly).unit, "tokens");
  const broken = moneyFromStatus(undefined);
  equal("站点没有任何自述时的兜底", broken.quotaPerUnit, 500000);

  const table = buildFactTable({
    data: [
      { model_name: "a", model_ratio: 2, completion_ratio: 4, quota_type: 0 },
      { model_name: "b", model_price: 1.5, quota_type: 1 },
      { model_name: "", model_ratio: 1 },
      { tags: "x" },
    ],
    group_ratio: { default: 1, vip: 2 },
  });
  equal("只收有 id 的条目", table.facts.size, 2);
  equal("分组倍率", table.groupRatio.vip, 2);
}

group("[16] 健康探测");
{
  equal("错误归类：没渠道", reasonOf(JSON.stringify({ error: { message: "model_not_found" } }), 404), "站点没有配置这个模型的渠道");
  equal("错误归类：余额", reasonOf(JSON.stringify({ error: { message: "insufficient balance" } }), 403), "余额不足");
  equal("错误归类：密钥", reasonOf(JSON.stringify({ error: { message: "invalid token" } }), 401), "密钥无效");
  equal("空体回落到状态码", reasonOf("", 500), "HTTP 500");
  const models = [
    { id: "pricey", ratio: 10 },
    { id: "cheap", ratio: 0.5 },
    { id: "painter", imageOut: true, ratio: 0.1 },
    { id: "untagged" },
  ];
  equal("先探测便宜的，跳过出图模型", probeOrder(models, [], 3), ["cheap", "pricey", "untagged"]);
  equal("置顶的排最前", probeOrder(models, ["pricey"], 2), ["pricey", "cheap"]);
}

group("[17] 密码加密只发密文");
{
  const { generateKeyPairSync, privateDecrypt, constants: cryptoConstants } = await import("node:crypto");
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = publicKey.export({ type: "spki", format: "pem" });
  const short = encryptPassword("hunter2", { kid: "k1", publicKey: pem });
  const decrypted = privateDecrypt(
    { key: privateKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(short, "base64"),
  ).toString("utf8");
  equal("短密码能解回原文", decrypted, "hunter2");

  const long = "密".repeat(80);
  const envelope = encryptPassword(long, { kid: "k1", publicKey: pem });
  ok("长密码走 v2 信封", envelope.startsWith("v2."), envelope.slice(0, 30));
  equal("v2 信封有四段", envelope.split(".").length, 4);
}

group("[18] 配置读取");
{
  const volatile = { get: () => "https://from-getter.example" };
  const config = resolveConfig({ apiBase: volatile, keyName: "  ", retries: 99, quotaPerUnit: -5 }, "p");
  equal("volatile 字段要调 get()", config.apiBase, "https://from-getter.example");
  equal("空名字回到默认", config.keyName, "dsh");
  equal("重试上限 5", config.retries, 5);
  equal("非法额度回落到默认", config.quotaPerUnit, 500000);
  equal("末尾 /v1 被去掉", resolveConfig({ apiBase: "https://x.example/v1" }).apiBase, "https://x.example");
}

group("[19] 结构化错误类型");
{
  const error = new GatewayError("boom", { code: "x", status: 418, retryable: true });
  ok("是 Error", error instanceof Error);
  equal("code 保留", error.code, "x");
  equal("status 保留", error.status, 418);
  equal("retryable 保留", error.retryable, true);
  equal("名字稳定", error.name, "GatewayError");
}


group("[20] 修复过的坑：面板写状态前必须先读");
{
  const store = new PanelStore({ path: () => home.path("guard.json") });
  await store.load();
  await store.setVisible(["keep-me"]);
  await store.setPinned(["pinned-model"]);

  // A second instance (a fresh process) must not wipe the file when a route writes before reading.
  const fresh = new PanelStore({ path: () => home.path("guard.json") });
  await fresh.setContextOverride("keep-me", 64000);
  const reloaded = new PanelStore({ path: () => home.path("guard.json") });
  await reloaded.load();
  equal("旧的可见列表还在", reloaded.visible(), ["keep-me"]);
  equal("旧的置顶还在", reloaded.pinned(), ["pinned-model"]);
  equal("新写的覆盖也生效", reloaded.contextOverrides()["keep-me"], 64000);
}

group("[21] 修复过的坑：跨站 POST 不能借 loopback 混过去");
{
  const parts = await world();
  const routes = routesFor(parts);
  const call = caller(routes);
  // A page on the internet posting to 127.0.0.1: the address is loopback, the Origin is not.
  const csrf = await call("/api/dshapi/logout", { method: "POST", body: {}, origin: "https://evil.example.com" });
  equal("带外部 Origin 的 loopback 请求被拒", csrf.status, 403);

  // `text/plain; x=application/json` is CORS-safelisted, so it arrives without a preflight.
  const sniff = await call("/api/dshapi/logout", {
    method: "POST",
    body: {},
    contentType: "text/plain; x=application/json",
  });
  equal("伪装成 JSON 的 text/plain 被拒", sniff.status, 415);

  const upper = await call("/api/dshapi/logout", { method: "POST", body: {}, contentType: "Application/JSON; charset=utf-8" });
  equal("大小写不同的合法类型被接受", upper.status, 200);

  const crossFetch = await call("/api/dshapi/status", { origin: "https://evil.example.com", remoteAddress: "10.0.0.9" });
  equal("Sec-Fetch-Site 不可伪造，但跨站 Origin 同样被拒", crossFetch.status, 403);
}

group("[22] 修复过的坑：非 JSON 的 200 不是成功");
{
  const parts = await world();
  const htmlResponse = {
    ok: true,
    status: 200,
    headers: { get: () => "text/html", getSetCookie: () => [] },
    text: async () => "<!doctype html><title>Proxy</title>",
  };
  const failure = await attempt(() => parts.gateway.api.publicCall("/api/status", {}).then(() => {
    // publicCall uses the real fetch; drive readEnvelope directly instead.
    return undefined;
  }));
  void failure;
  const { readEnvelope } = await import("../lib/util.js");
  const thrown = await attempt(() => readEnvelope(htmlResponse));
  equal("HTML 200 变成 invalid_json", thrown.error.code, "invalid_json");

  const empty = await attempt(() => readEnvelope({ ...htmlResponse, text: async () => "" }));
  ok("空 200 仍然允许（DELETE 之类没有响应体）", empty.ok);
}

group("[23] 修复过的坑：0 与 Infinity 不能变成 NaN 超时");
{
  const { clampTimeout } = await import("../lib/util.js");
  equal("0 用兜底", clampTimeout(0, 30000), 30000);
  equal("负数用兜底", clampTimeout(-5, 30000), 30000);
  ok("Infinity 用兜底", clampTimeout(Number.POSITIVE_INFINITY, 30000) === 30000);
  equal("超大值夹到 32 位上限", clampTimeout(1e12, 30000), 2_147_483_647);
  equal("正常值原样", clampTimeout(1500, 30000), 1500);
}

group("[24] 修复过的坑：TOKENS 站点不乘汇率");
{
  const tokens = moneyFromStatus({ quota_display_type: "TOKENS", usd_exchange_rate: 7.3, quota_per_unit: 500000 });
  equal("TOKENS 汇率是 1", tokens.rate, 1);
  equal("TOKENS 不显示货币符号", formatQuota(500000, tokens).text, "500,000 额度");
  const cny = moneyFromStatus({ quota_display_type: "CNY", usd_exchange_rate: 7.3, quota_per_unit: 500000 });
  equal("CNY 乘汇率", formatQuota(500000, cny).text, "¥7.30");
  const price = pricePerMTokens({ id: "x", ratio: 2, completionRatio: 4 }, { quotaPerUnit: 500000, rate: 7.3, groupRatio: 1 });
  ok("价格也按显示货币换算", Math.abs(price.input - 29.2) < 1e-9, String(price.input));
}

group("[25] 修复过的坑：清掉的 cookie 不能被当成新值");
{
  const { findSetCookie } = await import("../lib/util.js");
  const cleared = findSetCookie({ getSetCookie: () => ["new_api_refresh=; Path=/; Max-Age=0"] }, "new_api_refresh");
  ok("Max-Age=0 视作没有 cookie", cleared === undefined);
  const twice = findSetCookie({
    getSetCookie: () => ["new_api_refresh=first", "new_api_refresh=second"],
  }, "new_api_refresh");
  equal("同名多值时取最后一个（与浏览器一致）", twice.value, "second");
  const folded = findSetCookie({
    getSetCookie: undefined,
    get: () => "a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT, new_api_refresh=abc.def; Path=/api/user/auth",
  }, "new_api_refresh");
  equal("逗号拼接的回退路径也能解析", folded.value, "abc.def");
}

group("[26] 修复过的坑：密钥不落日志");
{
  const { redactSecrets } = await import("../lib/util.js");
  const text = "key sk-abcdefghijklmnop Bearer eyJhbGciOiJIUzI1NiJ9.aaaaaaaa.bbbbbbbb new_api_refresh=zzz password=hunter2 https://u:p@host/x";
  const clean = redactSecrets(text);
  ok("sk- 被抹掉", !clean.includes("abcdefghijklmnop"), clean);
  ok("Bearer 被抹掉", !clean.includes("eyJhbGciOiJIUzI1NiJ9"), clean);
  ok("刷新 cookie 被抹掉", !clean.includes("zzz"), clean);
  ok("URL 里的密码被抹掉", !clean.includes(":p@"), clean);
  const error = new GatewayError("bad token sk-abcdefghijklmnop", { code: "x" });
  ok("错误消息在构造时就已脱敏", !error.message.includes("abcdefghijklmnop"));
}

group("[27] 修复过的坑：不同 profile 不共用凭据引用");
{
  // Imported from `config.js`, not `index.js`: the entry pulls in the adapter, which needs the
  // host's LLM package, and a fresh clone does not have it until `scripts/link-host.mjs` runs.
  const { apiKeyRefFor } = await import("../lib/config.js");
  const refs = ["web", "alpha", "beta", "测试", "工作", "123"].map((profile) => apiKeyRefFor("DSHAPI_KEY", profile));
  equal("六个 profile 六个引用", new Set(refs).size, 6);
  equal("非 ASCII 不会撞在一起", refs[3] !== refs[4], true);
  ok("数字开头的 profile 不落到未分域引用", refs[5] !== "DSHAPI_KEY", refs[5]);
  ok("同一个 profile 稳定", apiKeyRefFor("DSHAPI_KEY", "web") === apiKeyRefFor("DSHAPI_KEY", "web"));
  equal("自定义引用名不被改写", apiKeyRefFor("MY_KEY", "web"), "MY_KEY");
  equal("没有 profile 时用原文", apiKeyRefFor("DSHAPI_KEY", undefined), "DSHAPI_KEY");
}

group("[28] 修复过的坑：新建令牌不会误采别人的令牌");
{
  const parts = await world();
  const login = await parts.gateway.login("user", "secret");
  // The account already holds a token the user made by hand.
  const manual = await parts.gateway.createKey(login, { name: "hand-made" });
  const created = await parts.gateway.createKey(login, { name: "dsh" });
  ok("新令牌是自己的 id", created.id !== manual.id, `${created.id} vs ${manual.id}`);
  ok("新令牌的名字对", created.name === "dsh");
  ok("明文能调用模型", (await attempt(() => parts.gateway.gatewayModels(created.key))).ok);

  // A site that rewrites the name on save: the plugin must refuse rather than adopt whatever is
  // first in the list — that fallback is how 删除插件建的令牌 once deleted a hand-made token.
  const rewriting = await world();
  const rewriteLogin = await rewriting.gateway.login("user", "secret");
  const victimsToken = await rewriting.gateway.createKey(rewriteLogin, { name: "handmade" });
  // From here the site rewrites every name it saves, so the token the plugin creates cannot be
  // recognised by the name it asked for.
  rewriting.fake.rewriteTokenName = (name) => name.slice(0, 1);
  const listed = await rewriting.gateway.listKeys(rewriteLogin);
  const lost = await attempt(() => rewriting.gateway.createKey(rewriteLogin, { name: "dsh" }));
  equal("找不到自己新建的令牌时报错", lost.error?.code, "key_not_listed");
  ok("没有把别人的令牌当成自己的", (await rewriting.gateway.listKeys(rewriteLogin)).length === listed.length + 1);
  ok("用户自己的令牌还在", (await rewriting.gateway.listKeys(rewriteLogin)).some((entry) => entry.id === victimsToken.id));
}
// The adapter extends the host's `LlmAdapter`, so this group needs `scripts/link-host.mjs` to have
// run. A fresh clone without it must not report a red suite for a missing peer dependency; CI sets
// DSHAPI_REQUIRE_HOST so the same absence is a failure there.
let adapterModule;
try {
  adapterModule = await import("../lib/adapter.js");
} catch (error) {
  if (process.env.DSHAPI_REQUIRE_HOST === "1") {
    console.error(`适配器测试需要宿主包：${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
  console.log("\n[29] 适配器的纯函数 —— 跳过（没有链宿主包：node scripts/link-host.mjs）");
}

if (adapterModule !== undefined) {
group("[29] 适配器的纯函数");
{
  const { mergeSampling, selectedEffort, isRetryableFailure, describeStreamFailure, resolveCredentials } = adapterModule;

  const merged = mergeSampling({ temperature: 0.2, topP: 0.9 }, { temperature: 0.7, stop: ["x"] }, { temperature: 0, maxTokens: 64 });
  equal("请求里的显式值覆盖默认", merged.temperature, 0);
  equal("没传的保留默认", merged.topP, 0.9);
  equal("模型级默认被路由级覆盖", merged.temperature, 0);
  equal("未覆盖的模型字段仍在", merged.stop, ["x"]);
  equal("maxTokens 传入", merged.maxTokens, 64);

  const model = { reasoning: { levels: [{ id: "low", body: { reasoning_effort: "low" } }] } };
  equal("按 id 命中等级", selectedEffort(model, "low")?.id, "low");
  equal("未知等级不给默认", selectedEffort(model, "max"), undefined);
  equal("没选等级", selectedEffort(model, undefined), undefined);
  equal("兼容 reasoningLevels 形状", selectedEffort({ reasoningLevels: [{ id: "high" }] }, "high")?.id, "high");

  ok("502 可重试", isRetryableFailure({ status: 502 }));
  ok("429 可重试", isRetryableFailure({ status: 429 }));
  ok("401 不重试", !isRetryableFailure({ status: 401 }));
  ok("取消不重试", !isRetryableFailure({ name: "AbortError", message: "aborted" }));

  const quota = describeStreamFailure(new Error("rejected the endpoint answered 403: Insufficient user quota, remaining quota: ¥0"), false, 0);
  equal("余额错误有 code", quota.code, "quota_exhausted");
  matches("并且说了去充值", /充值/, quota.message);
  const missing = describeStreamFailure(new Error('{"error":{"message":"Model foo is not configured for any group"}}'), false, 0);
  equal("模型缺失有 code", missing.code, "model_not_found");
  matches("并且点名了模型", /foo/, missing.message);
  const broken = describeStreamFailure(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), true, 2);
  equal("连接中断有 code", broken.code, "TRANSPORT");
  matches("并且说明了重试与中途断开", /重试 2 次.*中途断开/, broken.message);

  const noService = resolveCredentials({ ctx: { get: () => undefined }, logger: { warn() {} } });
  equal("没有凭据服务时返回 undefined", noService, undefined);
  const withService = { resolve: async () => ({ value: "x" }) };
  equal("有凭据服务时原样交给传输层", resolveCredentials({ ctx: { get: (name) => (name === "credentials" ? withService : undefined) } }), withService);
  const viaSession = resolveCredentials({
    ctx: { get: () => undefined },
    session: () => ({ apiKey: async () => "sk-from-session" }),
  });
  equal("回退到会话里的密钥", (await viaSession.resolve()).value, "sk-from-session");
}
}

group("[30] 健康探测的失败识别与状态归一");
{
  const { failureIn } = await import("../lib/health.js");
  equal("200 里的余额错误", failureIn(JSON.stringify({ error: { message: "insufficient balance" } })), "余额不足");
  equal("200 里的密钥错误", failureIn(JSON.stringify({ success: false, message: "Invalid token" })), "密钥无效");
  equal("正常回复不算失败", failureIn(JSON.stringify({ choices: [{ message: { content: "ok" } }] })), undefined);
  equal("非 JSON 不算失败（交给状态码判断）", failureIn("<html>"), undefined);

  const { normalizeState, cleanIds, clampContext } = await import("../lib/panel-store.js");
  const state = normalizeState({ ids: ["a", 1, "  b  ", ""], contextOverrides: { x: 1e12, y: 10, z: 32000 }, defaultModelApplied: true, managedKeyId: 7 });
  equal("旧字段 ids 迁移到 visible", state.visible, ["a", "b"]);
  equal("越界覆盖被夹住", state.contextOverrides.x, 10_000_000);
  ok("太小的覆盖被丢掉", state.contextOverrides.y === undefined);
  equal("合法覆盖保留", state.contextOverrides.z, 32000);
  equal("一次性标记保留", state.defaultModelApplied, true);
  equal("受管令牌 id 保留", state.managedKeyId, 7);
  equal("非数组输入得到空列表", cleanIds(undefined), []);
  equal("窗口夹取是幂等的", clampContext(clampContext(5000)), 5000);
}

await home.cleanup();
report();
