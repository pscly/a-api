# 变更记录

格式照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号照语义化版本。

## 0.2.6

- README / README.en / 插件详情页的 H1 改回本产品的名字（此前沿用了别的产品名）
- 市场卡片标题改为 a-apis，与安装命令对得上
- CI 徽章指向本仓库自己的 workflow
- 补 engines.dsh，市场卡片才能显示「支持的 DSH 版本」

## 0.2.5

文档收敛：去掉 README、DEVELOPMENT 与 CHANGELOG 里关于包名、发布渠道来源的说明段落，对外只讲
插件本身做什么、怎么装、怎么用。

## 0.2.4

对外文案统一到 **AI 网关**：设置页、市场卡片、README 与插件详情不再自称「New API 网关」，改按它
实际扮演的角色描述——把任意 OpenAI 兼容中转站变成 DSH 的原生模型入口。

## 0.2.3

- 模型多时先显示 12 个并给出「显示全部」，换搜索词或筛选时自动收回
- 批量操作补上「只留第一个」，与「全选」配成一对
- 修输入框额度药丸在 composer 槽位崩溃（`slot entry crashed`）

## 0.2.2
## 0.2.2

包名定为 `dsh-apis` 后的第一个完整版本。0.2.0 同样已发布在 npm 上（`latest` 曾指向它），这一版
只是把名字相关的说明与元数据补齐；0.2.1 提交进了 npm 的 staged 队列（staged publish 需要一次
2FA 在场证明才能落地），因此跳过它。

- 包名 `dsh-apis`：npm 上的 `dsh-api` 被第三方以 0.0.1 占位；`s-api` 撞已存在的 `sapi` 被相似名规则拒绝。
- 关键词里写入 `dsh-api` / `dshapi` / `new-api` 等，配合市场的前缀匹配，搜 `dsh-api` 可命中本包。
- 产品名、GitHub 仓库、设置页标签仍是 `dsh-api`。

## 0.2.0

这一版是对 0.1.0 骨架的重写：控制面从「cookie + New-Api-User」换到 v1.0.0 的「Bearer + 刷新
cookie」，面板从三行状态变成一个能日常使用的控制台。

### 新增

- 面板：模型 / 账号 / 用量 / 充值 / 诊断 / 反馈六个标签页，侧栏余额徽章、输入框额度药丸、余额为 0
  时的首屏提示。
- 模型市场：按站点 `/api/pricing` 解析上下文窗口（`1M`/`500K` 标签）、识图/思考/工具能力、每 1M
  token 的输入输出价格；支持搜索、筛选、置顶、逐模型开关、手动修正窗口。
- 价格与货币：额度按站点 `quota_display_type` / `usd_exchange_rate` / `quota_per_unit` 显示，
  不再固定成美元。
- 用量：近 14 天消耗柱状图（按本地日期聚合站点的分桶数据）+ 最近 30 次请求。
- 充值：充值选项、支付方式、跳转收银台、兑换码、邀请码。
- 诊断：七项自检 + 一批模型的真实连通性探测（`max_tokens=1`）+ 最近流式请求的结局（正常/重试/
  中途断开/失败/取消）。
- 令牌：明文单独从 `POST /api/token/:id/key` 取；面板可显示/复制/重建；「删掉插件建的令牌」只删
  自己记录过 id 的那个。
- 会话：15 分钟 access token 到期前自动续期，401 时只重试一次脚本化重试，续期串行化（站点每次续期
  都轮换 cookie）。
- 离线测试 318 条断言（smoke 62 / edges 182 / client-load 74），覆盖假站点与假宿主；静态检查查未使用导入、死导出、文档死链、打包清单与三处包名一致性。

### 修复

- **保存掩码令牌**：v1.0.0 的 `/api/token/` 返回 `7XlB**********kg8B`，直接存下来会让每条消息 401。
- **15 分钟后"未登录"**：access token 只有 15 分钟，旧实现存下来就不再管。
- **`200 {success:false}` 当成功**：登录失败、兑换失败、建令牌失败现在都返回 4xx 并给出中文原因。
- **跨站 POST 借 loopback 通过**：带外部 `Origin` 的请求不再因为来自 127.0.0.1 就放行；`Content-Type`
  按 MIME 本质比较，`text/plain; x=application/json` 被拒。
- **面板写状态前不读盘**：一次未读先写会把用户的可见列表、置顶、窗口覆盖覆盖成空。
- **新建令牌误采别人的令牌**：去掉了「找不到就取列表第一个」的回退，那个回退会让删除按钮删掉用户
  手工建的令牌。
- **删除令牌后本地状态没清**：删完仍显示 `hasKey: true`，每条消息 401。
- **密码加密的长度判断错一位**：手写的 DER 解析返回 BIT STRING 长度，191–205 字节的密码会直接加密
  并抛 `ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE`，现在用 `createPublicKey()`。
- **`200` 的 HTML 错误页被当成功**：反代登录页/错误页现在报 `invalid_json`。
- **`requestTimeoutMs: 0` 让所有请求立刻超时**：超时值统一夹取，`Infinity`/超大值不再变成 1 毫秒。
- **TOKENS 站点乘了汇率**：不显示货币的站点不再被乘 `usd_exchange_rate`。
- **脱敏**：`sk-…`、`Bearer …`、`new_api_refresh=…`、JWT、URL 里的密码在进入日志或面板前就被替换。

### 变更

- 版本从 manifest 读取（原来硬编码，和 `package.json` 对不上）。
- 数据目录文件名统一成 `dshapi-*`；`PanelStore` 读入 0.1.x 的 `selection.json` 迁移可见列表。
- 每个 profile 一个凭据引用（`DSHAPI_KEY_P_<PROFILE>_<HASH>`），存储与读取共用同一个函数。
- 健康探测默认关闭（会消耗额度），开关是 `healthProbe`。

### 移除

- 旧的控制面实现（`session=…` cookie + `New-Api-User`）。需要 New API v1.0.0 及以上。

## 0.1.0

- 骨架：可替换的 `lib/gateways/` 层、登录即建令牌、最小面板。
