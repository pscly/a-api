# 这个插件用到的 New API 接口

对照 **New API v1.0.0-rc.52**（实测站点 `ai.svpai.net`）整理。这一页的存在是因为"看起来像
OpenAI 的网关"在控制面上差别很大，而差别正好是这类插件最容易写错的地方。

## 两套凭据，不能混用

| 用途 | 凭据 | 方式 |
|---|---|---|
| 控制面 `/api/*` | 登录拿到的 **access token**（15 分钟 JWT） | `Authorization: Bearer <jwt>` |
| 续期 | **刷新 cookie**（30 天，`HttpOnly; Secure; SameSite=Strict`） | `Cookie: new_api_refresh=<sid>.<secret>` |
| 推理面 `/v1/*` | **API Key**（`sk-…`） | `Authorization: Bearer sk-…` |

用 `sk-…` 调 `/api/user/self` 会 401，用 JWT 调 `/v1/models` 也会 401。`v1.0.0` 之前的版本用
`session=…` cookie + `New-Api-User: <id>`，**这一版插件不支持那种控制面**。

## 端点

| 方法 | 路径 | 用途 | 备注 |
|---|---|---|---|
| POST | `/api/user/login` | 登录 | 返回 `{access_token, access_expires_at, session, user}` 并下发刷新 cookie；失败是 **HTTP 200 + `success:false`** |
| GET | `/api/user/login/encryption-key` | 取密码加密公钥 | `{enabled, kid, public_key}`；站点可关 |
| POST | `/api/user/auth/refresh` | 续期 | 需要 `Origin` 命中站点自己的地址（`SESSION_COOKIE_TRUSTED_URL`），否则 403；每次续期都轮换 cookie |
| POST | `/api/user/auth/logout` | 撤销当前会话 | 可选，失败不影响本地退出 |
| GET | `/api/user/self` | 账号资料 | `quota` / `used_quota` / `request_count` / `group` |
| GET | `/api/user/self/groups` | 可用分组与倍率 | `{default:{desc,ratio}}` |
| GET | `/api/user/models` | 账号可用的模型 id | 不需要 API Key，比 `/v1/models` 便宜 |
| GET | `/api/token/?p=0&size=100` | 令牌列表 | **`key` 是掩码**，`Order("id desc")` |
| POST | `/api/token/:id/key` | 取令牌明文 | 限流；返回 `{key}` |
| POST | `/api/token/` | 新建令牌 | 只回 `{success:true}`，**不回 key，也不回 id** |
| DELETE | `/api/token/:id` | 删令牌 | |
| GET | `/api/status` | 站点自述 | `quota_per_unit`、`quota_display_type`、`usd_exchange_rate`、`system_name`、`version` |
| GET | `/api/pricing` | 价格与能力表 | `model_ratio`、`completion_ratio`、`cache_ratio`、`quota_type`、`tags`、`enable_groups`、`group_ratio` |
| GET | `/api/user/topup/info` | 充值选项 | `amount_options`、`enable_redemption`、`pay_methods` |
| POST | `/api/user/topup` | 兑换码 | 失败是 `200 + success:false` |
| GET | `/api/log/self` | 自己的调用日志 | 分页 `p` / `page_size`；`type` 1 充值 2 消费 5 错误 6 退款 |
| GET | `/api/data/self` | 按桶汇总的消耗 | 桶大小由 `data_export_default_time` 决定（本站在小时级） |
| GET | `/api/user/aff` | 邀请码 | |
| GET | `/v1/models` | 令牌能调的模型 | 纯 OpenAI 形状，`id` 之外没有别的信息 |

## 从 `/api/pricing` 推出的事实

`/v1/models` 什么也不说，但 `/api/pricing` 全说了：

| 字段 | 推出什么 |
|---|---|
| `tags` 里的 `1M` / `500K` / `128K` | 上下文窗口（按十进制解析，故意偏小：宁可早压缩，也不要发出去被上游 400） |
| `tags` 里的 `识图` / `多模态` | 能看图 |
| `tags` 里的 `思考` | 支持思考等级 |
| `tags` 里的 `工具` | 支持工具调用 |
| `model_ratio` | 每 1M 输入 token 的价格 = `1M / quota_per_unit × ratio × group_ratio` |
| `completion_ratio` | 输出价格 = 输入价 × 该值 |
| `cache_ratio` | 缓存命中价格 = 输入价 × 该值 |
| `quota_type` | `0` 按 token，`1` 按次（此时 `model_price` 是每次的价格） |

`quota_per_unit` 默认 500000，也就是说 `ratio: 1` 等于每 1M token 2 美元。这个换算在本站上被
`claude-sonnet-5`（`ratio: 7.3` → 每 1M 输入 $14.6）验证过。

## 为什么会话会"莫名其妙失效"

三个坑，都在代码里有对应处理：

1. **access token 只有 15 分钟**。存下来不管它，插件会在 15 分钟后永远显示"未登录"。→ 到期前 2 分钟续期。
2. **刷新会轮换 cookie**。并发的两个请求各自续期，后一个存的 cookie 已经被前一个作废。→ 续期串行化，401 时加入进行中的那次。
3. **刷新需要正确的 `Origin`**。反代或内网地址会让站点回 403，看起来像"令牌坏了"。→ 单独的错误码与提示：改站点地址。
