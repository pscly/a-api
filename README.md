# a-api · New API 网关

> 这个仓库是 **a-api**：同一个 New API 网关插件的另一条发布线，npm 包名 `a-apis`。
> 上游是 [pscly/dsh-api](https://github.com/pscly/dsh-api)（npm `dsh-apis`），代码一致、设置页显示
> 为「New API 网关」，两条线各自发布、可同时安装（插件 id 不同，互不冲突）。
> 为什么会有两条：见 [docs/aliases.md](docs/aliases.md)。

[![ci](https://github.com/pscly/a-api/actions/workflows/ci.yml/badge.svg)](https://github.com/pscly/a-api/actions/workflows/ci.yml)
[![license: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0--only-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](package.json)
[![dsh](https://img.shields.io/badge/dsh-0.2.2--rc.1%20..%200.3-4d6bfe.svg)](package.json)

把任意 **New API** 中转站接进 DeepSeek Harness。用站点自己的账号密码登录一次，插件就自动建令牌、同步模型和价格，之后额度、用量、充值、诊断都在同一个面板里。

![模型与价格](assets/screenshots/models.png)

## 它解决什么问题

接一个中转站本来要做四件事：登录、造一个能用的令牌、把模型抄进选择器、记住还剩多少钱。手抄的模型列表会过期，令牌会带星号，额度要去网页上看——而中转站的模型价格和上下文窗口每次开通新渠道都会变。

这个插件把这四件事变成一次登录：

- **令牌自己建，而且验证过能用**。New API v1.0.0 起，`/api/token/` 列出的是**掩码**（`7XlB**********kg8B`），明文只能从 `POST /api/token/:id/key` 取。直接把列表里的 `key` 存下来是这类插件最常见的错：面板显示"已连接"，每条消息都 401。
- **模型的价格与上下文来自站点自己**。`/v1/models` 只给 id；上下文窗口、识图/思考能力、每 1M token 的价格都从 `/api/pricing` 的 `model_ratio`、`completion_ratio`、`tags` 推出来（`tags` 里带 `1M`/`500K`、`识图`、`思考`）。
- **额度按站点自己的货币显示**。`/api/status` 的 `quota_display_type`、`usd_exchange_rate`、`quota_per_unit` 决定 `¥16.84` 还是 `$2.31` 还是 `8420000 额度`，和站点控制台一致。
- **登录不会十五分钟后失效**。控制面用的是 15 分钟 JWT + 30 天刷新 cookie，插件在到期前 2 分钟静默续期，401 时只重试一次。

## 装

```sh
dsh plugin --profile <你的 profile> add a-apis
```

> 这条线装的是 `a-apis`。想装 dsh-api 那条线就 `add dsh-apis`——两者是同一份实现的两条发布线，
> 装哪一个都能用。`a-api` 这个名字在 npm 上不可用（与已存在的 `aapi` 判定相似），所以包名是 `a-apis`。

想跟着 main 走：`add github:pscly/a-api`。插件在设置页里显示为 **New API 网关**，设置项标签是 `dsh-api`。

然后在同一个 profile 的 `cordis.patch.yml` 里填站点地址：

```yaml
- id: llm-dshapi
  config:
    apiBase: "https://relay.example.com"
```

> `id` 是包内条目 id（`llm-dshapi`），不是包名，也不是 provider 名。写错**不会报错**，补丁被静默忽略。改完验一下：
>
> ```sh
> curl -s -b cookies.txt http://127.0.0.1:PORT/api/dshapi/status | jq .data.apiBase
> ```

## 用

设置 → **New API 网关** → 用站点账号密码登录。之后：

| 标签页 | 能做什么 |
|---|---|
| 模型 | 搜索/筛选、逐个开关是否出现在选择器里、置顶常用的、手动修正某个模型的上下文窗口 |
| 账号 | 看登录态与凭据有效期、显示/复制/重建令牌、删掉插件建的那个、退出 |
| 用量 | 近 14 天消耗柱状图、最近 30 次请求的模型/token/费用/结果 |
| 充值 | 跳站点收银台、兑换码、邀请码 |
| 诊断 | 登录、访问令牌、密钥、额度、目录、价格、推理端点七项自检；一批模型的真实连通性探测；最近的流式请求结局 |
| 反馈 | 一键复制环境信息、写邮件 |

![账号与令牌](assets/screenshots/account.png)

另外：侧栏有一个可选的余额徽章，输入框右侧有一个额度药丸，余额为 0 时首屏会提示去充值。

诊断页把"为什么用不了"拆成七项能各自验证的检查，另有一次真实连通性探测（每个模型发一个
`max_tokens=1` 的请求）和最近几次流式请求的结局：

![诊断](assets/screenshots/diagnose.png)

## 兼容范围

| 项目 | 要求 |
|---|---|
| New API 服务端 | **v1.0.0 及以上**（控制面用 Bearer JWT + 刷新 cookie）。更早的 cookie + `New-Api-User` 版本不支持 |
| DSH | `>=0.2.2-rc.1 <0.3.0` |
| Node | `>=22` |

同样形状的网关（one-api 的新版本、自建 fork）只要控制面是这一套就能用；差得远的话，换掉 `lib/gateways/` 这一层即可，上层不用动。

## 安全

- **密码只出现一次**：只用于登录那一个请求，不落盘、不进日志、不出现在错误信息里。站点不是 HTTPS 时拒绝发送（本机地址除外）。
- **令牌存在 DSH 凭据库**（`$DSH_HOME/.credentials.yaml`，`0600`），按 profile 隔离，不同 profile 用不同的凭据引用。
- **面板接口只接受同源或本机请求**：带 `Origin`/`Referer` 的请求必须是本站源；`Content-Type` 必须真是 `application/json`（不是包含这几个字），跨站表单带不了它。
- **错误信息先脱敏**：`sk-…`、`Bearer …`、`new_api_refresh=…`、JWT、URL 里的密码在进入日志或面板之前就被替换掉。

细节见 [docs/security.md](docs/security.md)。

## 开发

```sh
npm install --ignore-scripts --legacy-peer-deps
node scripts/link-host.mjs      # 把宿主包链进来，测试要用
npm test                        # 离线测试：假站点 + 假宿主，不联网
```

测试覆盖的是**行为**而不是行数：掩码令牌不会被保存、过期令牌会续期且只重试一次、`200 {success:false}` 不会被当成功、跨站 POST 会被拒、面板在数据只到一半时不炸。

`npm run check:all` 额外查未使用的导入、没人用的导出、文档里的死链、以及 `npm pack` 会不会漏文件。

参考截图由 `scripts/screenshots/` 生成，不是手拍的：

```sh
npm run shots:render                    # 渲染成 HTML（合成数据）
python3 -m http.server 8099 --directory /tmp/dshapi-shot &
npm run shots:capture -- --base http://127.0.0.1:8099
```

更多见 [DEVELOPMENT.md](DEVELOPMENT.md)。

## 目录

```
lib/
  index.js            插件入口：把宿主服务接到各层
  routes.js           面板 HTTP 接口（守卫、并发、错误翻译都在这里）
  adapter.js          LLM 适配器（协议交给 openai-compatible 传输层）
  catalog.js          模型目录、上下文窗口解析、可见性
  pricing.js          价格与能力：从站点 /api/pricing 推出来
  session.js          会话与令牌：15 分钟令牌的续期与串行化
  panel-store.js      面板状态（可见性、置顶、窗口覆盖）
  health.js           真实连通性探测
  config.js           配置读取（每次访问都重读）
  schema.js           设置页字段
  client.js           浏览器面板
  gateways/
    interface.md      网关接口约定
    newapi/           New API 实现
```

## 许可

GPL-3.0-only。

---

English: [README.en.md](README.en.md)
