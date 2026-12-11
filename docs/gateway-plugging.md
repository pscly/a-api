# 接入一个新的网关

上层（`session.js`、`catalog.js`、`routes.js`、`adapter.js`、`client.js`）只认
[`lib/gateways/interface.md`](../lib/gateways/interface.md) 那张表。接一个 `foo` 网关，就是新写一个
`lib/gateways/foo/` 并让 `lib/index.js` 用它，别处一行都不用改。

## 1. 实现接口

新建 `lib/gateways/foo/index.js`，导出 `FooGateway`。最少要实现这些（其余可选）：

```js
export class FooGateway {
  constructor({ apiBase, timeoutMs, fetchImpl }) { /* … */ }

  async login(username, password, signal) { /* → Session */ }
  async refresh(session, signal) { /* → Session */ }
  async profile(session, signal) { /* → { quota, used_quota, request_count, group } */ }
  async listKeys(session, signal) { /* → [{ id, name, maskedKey, status, groupId }] */ }
  async revealKey(session, id, signal) { /* → "sk-…"（明文） */ }
  async createKey(session, { name, groupId }, signal) { /* → { id, name, key } */ }
  async deleteKey(session, id, signal) { /* → void */ }
  async gatewayModels(apiKey, signal) { /* → OpenAI /v1/models 形状 */ }
}
```

三条硬约定，违反任何一条都会在上层出问题：

1. **只抛 `GatewayError`**。`code` 决定面板显示哪句话，`status` 决定 HTTP 状态，`retryable`
   决定上层能不能重试。上游的英文句子用 `util.explainGatewayMessage()` 翻一遍再抛。
2. **不在网关层重试**。续期重试在 `session.control()`，流式重试在 `adapter.stream()`，两边都知道
   "重试会不会产生副作用"。
3. **不缓存、不管路径、不管 profile**。存储与隔离归 `session.js` / `config.js`。

## 2. 把 `lib/index.js` 换一行

```js
import { FooGateway } from "./gateways/foo/index.js";
const gateway = new FooGateway({ apiBase: () => cfg().apiBase, timeoutMs: () => cfg().requestTimeoutMs, logger });
```

`apiKeyRef()`、`SessionStore`、`ModelCatalog`、`makeRoutes`、`NewApiAdapter` 的签名都不用动——它们
只调接口上的方法。适配器里的 `PROVIDER` 是 provider id，想换名字改 `constants.js`。

## 3. 价格与能力（可选但值得）

`/v1/models` 通常什么都不说。如果新网关有类似 `/api/pricing` 的表，照着
[`lib/pricing.js`](../lib/pricing.js) 写一个 `factsFromPricing()`，把结果塞进
`ModelCatalog` 的 `knownFacts`：

```js
const catalog = new ModelCatalog({
  // …
  knownFacts: () => factTable,          // Map<modelId, {contextWindow, vision, ratio, …}>
  defaultContextWindow: () => cfg().defaultContextWindow,
});
```

没有这张表也能用：上下文窗口走兜底值，用户在面板里逐模型改。

## 4. 测试

照 `test/fake-world.mjs` 写一个假网关，实现同样的端点形状（**包括那些别扭的地方**：掩码的
key、`200 {success:false}`、创建令牌不回 id）。然后 `test/smoke.mjs` 与 `test/edges.mjs` 换个
`NewApiGateway` 就能跑。

假网关的价值在于它被迫复现真实服务的坑：这个仓库的测试里有 6 个用例，是针对"真实服务不按方便
的形状回答"写的。

## 已知的坑（都踩过）

1. **`dsh.bundle` 不能写 `true`** —— 必须是 `{patch: "./cordis.patch.yml"}`，否则安装直接失败。
2. **路由对象形状是 `{kind: "exact", path, handler(req,res)}`** —— 写成 `handle` 或漏了 `kind`，
   宿主会回 **400 且响应体为空**，看起来像处理函数坏了，其实根本没进去。
3. **`.volatile()` 的配置字段是引用对象** —— 不调 `.get()` 取出来的就是字符串 `"[object Object]"`。
4. **`exports` 要暴露 `"./package.json"`** —— 否则宿主读不到 `dsh` 元数据，插件静默不加载。
5. **凭据库只接受纯 JSON** —— 带 `undefined` 的对象会被拒（`payload holds a value JSON cannot
   represent`），而登录响应里天然有 `sid: undefined`。存之前过一遍 `JSON.stringify`。
