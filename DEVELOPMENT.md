# 开发说明

这个仓库是 `dsh-api`：把任意 OpenAI 兼容中转站接进 DSH 的 AI 网关插件。它从一个可替换骨架
起步，所以「换网关」比「改网关」更省事——但也因此，上层的每一层都得能被独立测试。


## 一分钟上手

```sh
npm install --ignore-scripts --legacy-peer-deps   # 必须是第一步
node scripts/link-host.mjs        # 再链宿主包（peer 依赖，测试要用）
npm test                          # 静态检查 + 三个测试文件，全部离线
```

> 顺序不能反：`npm install` 会把 `node_modules` 里手工建的软链当垃圾清掉，先 link 后 install
> 等于没 link。CI 也是这个顺序。

> 面板测试需要 `react` / `react-dom`（devDependency）。`NODE_ENV=production` 的 shell 里 npm 会跳过
> devDependencies，那个测试会打印「跳过」并退出 0；CI 用 `DSHAPI_REQUIRE_CLIENT=1` 把它变成硬失败。

装进本机某个 profile 里调试：

```sh
dsh plugin --profile <你的 profile> add $PWD
```

再在那个 profile 的 `cordis.patch.yml` 里填地址：

```yaml
- id: llm-dshapi
  config:
    apiBase: "https://your-newapi.example.com"
```

> `id` 是**包内条目 id**（`llm-dshapi`），不是包名 `dsh-api`，也不是 provider 名 `newapi`。
> 写错**不会报错**——补丁被静默忽略，插件继续用默认值。改完务必验一下：
>
> ```sh
> curl -s -b cookies.txt http://127.0.0.1:PORT/api/dshapi/status | jq .data.apiBase
> ```

## 目录职责

| 路径 | 管什么 | 改网关时 |
|---|---|---|
| `lib/index.js` | 接线：宿主服务 → 各层；定时器与生命周期 | 换 `FooGateway` 那一行 |
| `lib/routes.js` | 面板 HTTP 接口、守卫、并发、错误翻译 | 不动 |
| `lib/adapter.js` | LLM 适配器、错误翻译、流式重试 | 不动 |
| `lib/catalog.js` | 模型目录、容量解析、可见性、思考等级 | 不动 |
| `lib/pricing.js` | 从 `/api/pricing` 推价格与能力 | 换成新网关的字段 |
| `lib/session.js` | 会话与令牌存储、续期、profile 隔离 | 不动 |
| `lib/panel-store.js` | 可见列表、置顶、窗口覆盖 | 不动 |
| `lib/health.js` | 真实连通性探测 | 不动 |
| `lib/client.js` | 浏览器面板（宿主槽位 + React） | 不动 |
| `lib/gateways/<名>/` | 登录、令牌、模型、充值 | **只动这里** |

## 测试怎么写

三个文件，各管一件事：

- `test/smoke.mjs` —— 正常路径，端到端：登录 → 建令牌 → 同步目录 → 读价格 → 面板各路由。
- `test/edges.mjs` —— 边角：掩码令牌、令牌过期续期、`200 {success:false}`、跨站 POST、坏 JSON、
  并发建令牌、货币换算、脱敏。**每修一个线上问题，就在这里加一组**，组名统一以「修复过的坑」开头。
- `test/client-load.mjs` —— 用假 loader 加载 `lib/client.js`，用 `react-dom/server` 渲染每个标签页，
  并喂半截数据确认不炸。

`test/fake-world.mjs` 是假站点 + 假宿主。它被迫复现真实服务的**别扭之处**（掩码 key、创建令牌
不回 id、业务失败用 200、刷新要 Origin），因为这一层的价值就在于"真实服务不按方便的形状回答"。

跑单个：

```sh
node test/smoke.mjs
node test/edges.mjs 2>&1 | tail -40
```

## 静态检查

```sh
npm run check:all
```

| 脚本 | 查什么 |
|---|---|
| `check-unused.mjs` | 导入了但没用到的名字（"功能只接了一半"的典型症状） |
| `check-dead-exports.mjs` | 导出但没人用的函数（测试专用导出在脚本里有名单与理由） |
| `check-links.mjs` | 文档里的相对链接是否指向真实文件 |
| `check-pack.mjs` | `files` 是否覆盖必需文件、`dsh.bundle` 形状、必填字段 |

## 截图

参考截图不是手拍的，是渲染出来的：

```sh
node scripts/screenshots/render.mjs                 # → /tmp/dshapi-shot/*.html
python3 -m http.server 8099 --directory /tmp/dshapi-shot &
node scripts/screenshots/capture.mjs --base http://127.0.0.1:8099
```

`render.mjs` 用 `window.__ModuleLoader__` 那套契约把 `lib/client.js` 载进 Node，`Section` 接受一个
`fixtures` 参数（只在渲染时用）来喂合成的 `/status`、`/usage` 数据；`capture.mjs` 用
`playwright-core` 截图，支持 `--cdp` 连到已有浏览器。数据全在 `scripts/screenshots/fixtures.mjs`，
**没有任何真实账号**。

## 已知的坑（都踩过）

1. **`dsh.bundle` 不能写 `true`** —— 必须是 `{patch: "./cordis.patch.yml"}`。
2. **路由对象形状是 `{kind: "exact", path, handler(req,res)}`** —— 漏了 `kind` 宿主回 400 空响应。
3. **`.volatile()` 字段要 `.get()`** —— 否则是 `"[object Object]"`。
4. **`exports` 要暴露 `"./package.json"`** —— 否则插件静默不加载。
5. **凭据库只收纯 JSON** —— `undefined` 会被拒；登录响应里天然有 `sid: undefined`。
6. **同一个凭据引用不能在两个地方各算一遍** —— 存储和读取各写一份规则，profile 一多就会对不上，
   症状是"明明登录了，聊天却 401"。
7. **`Origin` 存在时不能因为"来自本机"就放过** —— 任意网页都能向 127.0.0.1 发 `text/plain` POST。
