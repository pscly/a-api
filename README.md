# a-api · AI 网关

[![ci](https://github.com/pscly/a-api/actions/workflows/ci.yml/badge.svg)](https://github.com/pscly/a-api/actions/workflows/ci.yml)
[![license: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0--only-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](package.json)
[![dsh](https://img.shields.io/badge/dsh-0.2.2--rc.1%20..%200.3-4d6bfe.svg)](package.json)

把任意 OpenAI 兼容中转站变成 **DeepSeek Harness 的原生模型入口**。

用站点账号登录一次，插件就签发一个真实可用的令牌、把模型目录连同单价与上下文窗口拉进选择器，
额度、用量、充值与链路诊断收在同一个控制台里——不用再开浏览器标签页对账。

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

**这里只登录，不替你注册。** New API 的注册通常要邀请码、邮箱验证或管理员开通，插件猜不到，也不会
拿你的密码去试着开号——没有账号就先去站点注册，再回来登录。（本作者的另一个插件
[dsh-sub2api](https://github.com/pscly/dsh-sub2api) 会自动注册，那是因为 sub2api 默认开着开放注册；
两者的差别是站点策略，不是插件脾气。）

想跟着 main 走：`add github:pscly/a-api`。插件在设置页里显示为 **AI 网关**。

然后打开 设置 → **AI 网关** → 账号页，点「站点」那一行的**修改**，填你的中转站地址即可
（不用改文件，也不用重启）。没配置时登录页也会直接让你填。

也可以写进 profile 的 `cordis.patch.yml`——两种方式都行，patch 里显式写的优先。

> ⚠️ **先看这一条**：新 profile 的这个文件内容是空数组标记 `[]`。**要先把那一行 `[]` 删掉**，
> 再写下面的条目——直接把内容追加在 `[]` 后面，YAML 会解析失败，整个 DSH 起不来
> （报 `YAMLException … a document separator is expected`）。文件里已有其他条目时，直接追加即可。

```yaml
- id: llm-dshapi
  config:
    apiBase: "https://relay.example.com"
```

改完**需要重启 DSH** 才生效（配置在插件加载时读取一次）。

> `id` 是包内条目 id（`llm-dshapi`），不是包名，也不是 provider 名。写错**不会报错**，补丁被静默忽略——
> 面板里的「站点地址」与实际不符时，先核对这一行的 `id`。改完验一下：
>
> ```sh
> curl -s -b cookies.txt http://127.0.0.1:PORT/api/dshapi/status | jq .data.apiBase
> ```

## 登录不上怎么办

插件**不代改密码、也不代注册**：重置密码要收邮箱验证码，那件事只能你在站点页面做。

- 登录页有「忘记密码？去站点重置」，直接开站点的重置页；改完用新密码回来登录，
  **已建的令牌照旧可用**，不用重建。
- 站点开了自助注册时，登录页还有「还没有账号？去注册」；关着的话找站点管理员开号。
- 重置页地址各家部署不一样，可以在配置里用 `resetPasswordUrl` 指到你自己的那一页
  （留空则用 `<站点地址>/console`）。

## 用

**忘记密码？** 登录卡片下有这一项，两步都在面板里：先「发送重置链接」，把邮件里的链接（整条都行）
粘进「重置码」，再决定要不要顺手设一个新密码。

New API 的默认实现是**给你邮箱发一个新密码**，而不是让你自己设；所以「新密码」那栏可以留空——留空就
用邮件里的那个登录。如果站点给重置表单加了人机验证（Turnstile），插件过不去，会直接告诉你回站点做这
一步，而不是丢一个看不懂的报错。

设置 → **AI 网关** → 用站点账号密码登录。之后：

| 标签页 | 能做什么 |
|---|---|
| 模型 | 搜索/筛选、逐个开关是否出现在选择器里、置顶常用的、手动修正某个模型的上下文窗口 |
| 账号 | 看登录态与凭据有效期、显示/复制/重建令牌、删掉插件建的那个、退出 |
| 用量 | 近 14 天消耗柱状图、最近 30 次请求的模型/token/费用/结果 |
| 充值 | 跳站点收银台、兑换码、邀请码 |
| 诊断 | 登录、访问令牌、密钥、额度、目录、价格、推理端点等自检（按登录态最多七项，未登录只看得到四项）；一批模型的真实连通性探测；最近的流式请求结局 |
| 反馈 | 一键复制环境信息、写邮件 |

![账号与令牌](assets/screenshots/account.png)

另外：侧栏有一个可选的余额徽章，输入框右侧有一个额度药丸，余额为 0 时首屏会提示去充值。

诊断页把"为什么用不了"拆成最多七项能各自验证的检查（未登录时只有四项，因为额度/推理端点都要先登录才有得测），另有一次真实连通性探测（每个模型发一个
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
