# 安全边界

这个插件替用户保管两样东西：站点密码（只用一次）和 API 令牌（长期）。下面写清每一处的处理方式，以及为什么这样处理。

## 密码

| 环节 | 处理 |
|---|---|
| 传输 | `apiBase` 不是 `https:` 时**拒绝发送密码**，除非主机名是 `127.0.0.1` / `localhost` / `::1` |
| 站点要求加密时 | 站点开了 `password_login_encryption_enabled` 就走 `/api/user/login/encryption-key` 取公钥，用 RSA-OAEP/SHA-256 加密；超长密码用 `v2.` 信封（AES-256-GCM，密钥由同一把 RSA 公钥包裹） |
| 落盘 | 从不。登录那一次请求之后再没有地方需要它 |
| 日志 | 从不。日志里只有用户名 |
| 错误信息 | 请求体解析失败时**不回显原文**（V8 的 `JSON.parse` 错误信息会引用出错内容，那正好是密码） |
| 面板 | 输入框是 `type=password`，可以临时切换成明文看一眼；提交后立即清空 |

## API 令牌

- 存在 DSH 的凭据库（`$DSH_HOME/.credentials.yaml`，权限 `0600`），按 profile 隔离：
  每个 profile 一个凭据引用（`DSHAPI_KEY_P_<PROFILE>_<HASH>`），不是所有 profile 共用一个。
- 站点上 v1.0.0 起 `/api/token/` 返回的是**掩码**。插件只在 `POST /api/token/:id/key` 拿明文，并且
  存之前会检查里面没有 `*`：带星号的"令牌"是显示值，拿它调用一定 401。
- 面板默认显示掩码（`sk-7Xl…kg8B`），点眼睛才取明文，且明文只活在这个页面的内存里。
- 「删掉插件建的令牌」只删插件自己记录过 id 的那个。按名字匹配不算归属：`dsh` 是很普通的
  名字，删错一个手工建的令牌是不可恢复的。

## 面板接口

所有路由都在 `/api/dshapi/` 下，`defineRoute` 统一做三件事：

1. **来源**：带 `Origin`/`Referer` 的请求必须与本站同源；`Sec-Fetch-Site: cross-site` 直接拒。
   没有 `Origin` 的请求（curl、本机脚本）要求来自 loopback 地址或 loopback `Host`。
2. **方法**：GET 路由不接受 POST，反之亦然。
3. **类型**：写请求的 `Content-Type` 去掉参数、转小写后必须**等于** `application/json`。

第二、三条看起来琐碎，但它们是这一类插件的真实漏洞：

- 只看"是不是本机地址"会漏掉**任意网页对 127.0.0.1 的 CSRF**：浏览器允许跨站发 `text/plain`
  POST（无需预检），攻击页只要构造一个表单就能让插件退出登录、删令牌、改模型可见性。
- 用 `includes("application/json")` 判断类型同样会被 `text/plain; x=application/json` 骗过去。

## 错误信息与日志

上游的原始错误会被写进面板。这些原文里可能带着密钥（`Invalid token sk-…`）、Bearer 头、
刷新 cookie、JWT，或者 URL 里的 `user:pass@`。`GatewayError` 在构造时就过一遍
`redactSecrets()`，所以任何进入日志或面板的字符串都已经是脱敏的。

日志里不记录请求体、不记录令牌、不记录密码；只有用户名、站点地址、步骤结果。

## 请求边界的其他约定

- 面板写请求体上限 64 KiB；上游响应整段读入内存，只用于 JSON 解析，不落盘。
- 出站请求一律带超时（默认 300 秒，可在配置里改，上限夹到 32 位定时器允许的范围内）。
- 续期失败（刷新 cookie 失效或被撤销）不会无限重试：把会话标成"已过期"，面板显示登录表单。
- 健康探测会真的消耗一点额度，所以默认关闭，只在面板点按钮或打开 `healthProbe` 时运行。
