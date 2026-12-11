# 两条发布线：dsh-api 与 a-api

同一个插件，两条发布线，各自有 npm 包和 GitHub 仓库：

| 线 | GitHub | npm | 设置项 id | 浏览器模块 id |
|---|---|---|---|---|
| dsh-api | [pscly/dsh-api](https://github.com/pscly/dsh-api) | `dsh-apis` | `dsh-api` | `dsh-apis` |
| a-api | [pscly/a-api](https://github.com/pscly/a-api) | `a-apis` | `dsh-api` | `a-apis` |

代码是同一份实现，只有三处标识不同：`package.json` 的 `name`、`lib/client.js` 里
`window.__ModuleLoader__.load({ id })`、`cordis.patch.yml` 里条目的 `name`。这三处**必须彼此相等**，
宿主按包名匹配客户端模块；漏改任一处，装上去就是 `ERR_MODULE_NOT_FOUND` 或面板不出现。

## 为什么两个 npm 名字都带 s

npm 的相似名规则会把连字符抹掉再比对：

| 想用 | 结果 | 撞上谁 |
|---|---|---|
| `dsh-api` | 已被第三方以 `0.0.1`「name reserved」占位 | dushaobindoudou/dsh-api |
| `dsh-apis` | **可用** | — |
| `a-api` | 403 `too similar to existing package aapi` | `aapi@0.0.1`（tphp） |
| `a-apis` | **可用** | — |
| `s-api` | 403 `too similar` | `sapi` |

同一机制此前还拦过 `dsh-cli`（撞 `dshcli`）、`dshcc`（撞 `dsh-cc`）、`sub2-api`（撞自有的 `sub2api`）。
GitHub 仓库名不受这条规则约束，所以仓库可以叫 `a-api`、`dsh-api`。

## 两条线会不会打架

不会。两条线的 provider id 都是 `newapi`，但**同一个 profile 只会启用一条**：装了哪条，配置里就写哪条的
`name`。如果同时装两个包，`llm-dshapi` 这个配置条目仍然指向其中一个（`name` 决定加载哪个包），另一个
只是躺在 `node_modules` 里不生效。

如果要在一个 profile 里同时跑两条线，给第二条换一个条目 id 并改 provider：

```yaml
- id: llm-aapi
  name: a-apis
  config:
    apiBase: "https://relay.example.com"
```

并把 `lib/constants.js` 里的 `PROVIDER` 改成 `aapi`——否则两个 adapter 会抢同一个 provider id。

## 怎么同步

上游以 dsh-api 为准。改动落在 dsh-api，然后：

```sh
# 在 dsh-api 仓库里
node scripts/build-alias.mjs a-apis /tmp/a-apis      # 生成改名后的整包

# 或者按仓库同步（保留测试与 CI）
rsync -a --exclude .git --exclude node_modules dsh-api/ a-api/
cd a-api && node scripts/retype.mjs                   # 把三处标识改回 a-apis
npm test
```

`scripts/retype.mjs` 就是本仓库里那段改名的逻辑，独立成脚本，避免手改三处时漏一处。

## 一条踩过的坑

`npm install` 会清掉 `node_modules/@deepseek-ai/*` 下手建的软链，所以本地顺序必须是
**先 `npm install`，再 `node scripts/link-host.mjs`**。反过来做，测试会报
`Cannot find package '@deepseek-ai/dsh-llm'`，看起来像代码坏了。
