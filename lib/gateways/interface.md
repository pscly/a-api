# 网关接口约定

上层（`session.js`、`catalog.js`、`routes.js`、`adapter.js`、`client.js`）只认下面这张表。
换一家中转站 = 新写一个 `lib/gateways/<name>/` 并实现这些方法，上层一行都不用改。

## 必选

| 方法 | 返回 | 说明 |
|---|---|---|
| `login(username, password, signal?)` | `Session` | 登录。**密码只在这里出现一次，不落盘** |
| `refresh(session, signal?)` | `Session` | 用会话里的刷新凭据换一个新的访问凭据 |
| `profile(session, signal?)` | `Profile` | 账号信息，至少要能读出额度 |
| `listKeys(session, signal?)` | `Key[]` | 账号下的令牌列表 |
| `revealKey(session, id, signal?)` | `string` | 取某一个令牌的明文 |
| `createKey(session, {name, groupId?, modelLimits?}, signal?)` | `{id, name, key}` | 新建令牌并返回明文 |
| `deleteKey(session, id, signal?)` | `void` | 删除令牌 |
| `gatewayModels(apiKey, signal?)` | `unknown` | 这个令牌能用的模型，原样交给 `normalizeModels()` |

## 可选

| 方法 | 返回 | 缺省时的表现 |
|---|---|---|
| `logout(session, signal?)` | `void` | 只清本地，不在站点侧撤销 |
| `siteStatus(signal?)` | `SiteStatus` | 币种、额度换算用默认值 |
| `pricing(signal?)` | `PricingEnvelope` | 模型没有价格、没有上下文标签 |
| `groups(session, signal?)` | `Record<string, {desc, ratio}>` | 分组选择器只显示「默认」 |
| `userModels(session, signal?)` | `string[]` | 用 `/v1/models` 的结果 |
| `topupInfo(session, signal?)` | `TopupInfo` | 面板不显示充值区 |
| `redeem(session, code, signal?)` | `{added?}` | 面板不显示兑换框 |
| `logs(session, options, signal?)` | `{page, items, total}` | 面板不显示用量明细 |
| `quotaDates(session, options, signal?)` | `Array` | 用量条只显示账户累计 |
| `affCode(session, signal?)` | `string` | 不显示邀请码 |

## 形状

```ts
type Session = {
  accessToken: string;      // 控制面凭据，一定是 Bearer
  accessExpiresAt: number;  // 毫秒时间戳；0 表示未知，下一次调用就会刷新
  refreshCookie?: string;   // 能续期的凭据；没有它时过期就要重新登录
  refreshExpiresAt?: number;
  sid?: string;             // 站点给的会话 id，部分接口要求回传
  user?: unknown;           // 原始账号对象，面板只读展示
  userId?: number;
  username?: string;
  email?: string;
};

type Key = {
  id: number;
  name: string;
  maskedKey?: string;   // 站点返回的掩码；有 * 时不要当密钥用
  status?: number | string;
  groupId?: string;
  unlimited?: boolean;
  remainQuota?: number;
  usedQuota?: number;
};

type Profile = {
  quota?: number;        // 剩余额度，站点的最小单位
  used_quota?: number;
  request_count?: number;
  group?: string;
  username?: string;
};
```

`SiteStatus` / `PricingEnvelope` / `TopupInfo` 按站点原始 JSON 原样返回，由
`lib/pricing.js` 解释。这样网关层不需要跟着站点的小版本改字段名。

## 三条硬约定

1. **只抛 `GatewayError`**。`code` 决定面板显示哪句话，`status` 决定 HTTP 状态，
   `retryable` 决定上层能不能重试。原始英文错误在 `util.explainGatewayMessage()` 里统一翻译。
2. **不在网关层重试**。续期重试发生在 `session.control()`，流式重试发生在 `adapter.stream()`，
   两边都知道「重试是否会产生副作用」。
3. **不缓存、不管路径、不管 profile**。存储、文件路径、profile 隔离都归 `session.js`
   和 `config.js`；网关层是无状态的一次请求。
