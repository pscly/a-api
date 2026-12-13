/**
 * Synthetic data for the reference screenshots.
 *
 * Every number here is invented: no account, site or balance in this file belongs to anyone. The
 * *shape* is what matters — it is exactly what `/api/dshapi/status` returns, taken from a real
 * New API v1.0.0-rc.52 response with the values replaced.
 *
 * If the status payload grows a field, add it here too; a fixture that drifts from the route makes
 * the screenshots look right while the panel is broken.
 * @module dsh-api/scripts/screenshots/fixtures
 */

/** @param {number} ratio @param {object} extra */
function model(ratio, extra) {
  return { ratio, completionRatio: 5, contextWindow: 1000000, contextSource: "site", maxTokens: 32768, ...extra };
}

export const MODELS = [
  model(0.2555, {
    id: "hy4-flash",
    name: "hy4-flash",
    vision: false,
    tools: true,
    tags: ["对话", "工具", "1M"],
    description: "混元 Hy4 Flash：轻量 MoE，长上下文，适合大批量短请求。",
  }),
  model(0.365, {
    id: "claude-haiku-5-5",
    name: "claude-haiku-5-5",
    vision: true,
    reasoning: true,
    tools: true,
    tags: ["对话", "识图", "思考", "工具", "1M"],
    description: "Claude Haiku 5.5：速度优先的小模型，识图与工具调用齐全。",
  }),
  model(0.5475, {
    id: "qwen3.8-flash",
    name: "qwen3.8-flash",
    vision: false,
    tools: true,
    tags: ["对话", "工具", "1M"],
    description: "通义千问 3.8 Flash：中文办公与代码改写的主力小模型。",
  }),
  model(0.5475, {
    id: "glm-5.3-flash",
    name: "glm-5.3-flash",
    vision: true,
    tools: true,
    tags: ["对话", "工具", "识图", "1M"],
  }),
  model(1.095, {
    id: "deepseek-v4.1-flash",
    name: "deepseek-v4.1-flash",
    vision: true,
    reasoning: true,
    tools: true,
    tags: ["对话", "工具", "思考", "识图", "1M"],
    description: "DeepSeek V4.1 Flash：偏向推理与工具调用的高性价比档位。",
  }),
  model(7.3, {
    id: "claude-sonnet-5",
    name: "claude-sonnet-5",
    vision: true,
    tools: true,
    tags: ["对话", "识图", "工具", "1M"],
    description: "Claude Sonnet 5 配备默认 100 万标记上下文窗口，适合长文档与多轮协作。",
  }),
  model(7.3, {
    id: "grok-4.7",
    name: "grok-4.7",
    vision: true,
    reasoning: true,
    tools: true,
    tags: ["对话", "工具", "识图", "思考", "500K"],
    contextWindow: 500000,
  }),
  model(18.25, {
    id: "claude-opus-5-5",
    name: "claude-opus-5-5",
    vision: true,
    tools: true,
    tags: ["对话", "工具", "识图", "1M"],
    description: "Claude Opus 5.5：旗舰档，长链路 Agent 与复杂重构。",
  }),
  { id: "gemini-nano-banana-2.1", name: "gemini-nano-banana-2.1", perCall: 0.943379, imageOut: true, tags: ["绘画"] },
  {
    id: "claude-sonnet-5-5",
    name: "claude-sonnet-5-5",
    vision: true,
    tools: true,
    tags: ["对话", "识图", "工具", "1M"],
    ratio: 7.3,
    contextWindow: 1000000,
    contextSource: "panel",
  },
];

export const STATUS = {
  apiBase: "https://relay.example.com",
  keyName: "dsh",
  keyGroup: "",
  loggedIn: true,
  expired: false,
  username: "example-user",
  email: "user@example.com",
  userId: 42,
  accessExpiresAt: Date.now() + 12 * 60_000,
  refreshExpiresAt: Date.now() + 27 * 24 * 3600_000,
  hasKey: true,
  keyMasked: "sk-9fQ2a…7Kd1",
  quota: 8_420_000,
  usedQuota: 1_180_000,
  requestCount: 268,
  group: "default",
  money: {
    quotaPerUnit: 500000,
    displayType: "CNY",
    symbol: "¥",
    rate: 1,
    priceRatio: 0.5,
    siteName: "SVP AI",
    siteVersion: "v1.0.0-rc.52",
    docsLink: "https://relay.example.com/pricing",
  },
  models: {
    fetchedAt: Date.now() - 90_000,
    stale: false,
    error: null,
    needsRecharge: false,
    pricingFetchedAt: Date.now() - 90_000,
    pricingError: null,
    models: MODELS,
    all: MODELS,
    hidden: [],
    unavailable: [],
  },
  panel: {
    visible: [],
    pinned: ["claude-sonnet-5"],
    contextOverrides: { "claude-sonnet-5-5": 200000 },
    defaultModelApplied: false,
  },
  feedbackEmail: "pscly@outlook.com",
  // Where the sign-in screen's 忘记密码 link points; the real status derives it from apiBase.
  resetPasswordUrl: "https://relay.example.com/console",
  version: "0.3.2",
  site: { name: "SVP AI", version: "v1.0.0-rc.52", registerEnabled: true },
};

export const DIAGNOSE = {
  ok: false,
  summary: "1 项需要处理",
  checks: [
    { id: "login", label: "登录状态", ok: true, detail: "example-user · user@example.com" },
    { id: "token-ttl", label: "访问令牌", ok: true, detail: "12 分钟后到期（会自动续期）" },
    { id: "key", label: "API 密钥", ok: true, detail: "sk-9fQ2a…7Kd1" },
    { id: "quota", label: "账户额度", ok: true, detail: "¥16.84（8420000 额度）" },
    { id: "catalog", label: "模型目录", ok: true, detail: "10 个可选" },
    { id: "pricing", label: "价格与能力", ok: true, detail: "已从站点读取模型价格与上下文标签" },
    { id: "reach", label: "推理端点", ok: true, detail: "用这个密钥能列到模型" },
    { id: "probe", label: "渠道连通性", ok: false, detail: "glm-5.4 探测不通：站点没有配置这个模型的渠道", tone: "warn" },
  ],
  probed: [
    { id: "hy4-flash", ok: true, ms: 640 },
    { id: "claude-haiku-5-5", ok: true, ms: 910 },
    { id: "qwen3.8-flash", ok: true, ms: 720 },
    { id: "glm-5.4", ok: false, reason: "站点没有配置这个模型的渠道", ms: 380 },
  ],
  // Oldest first: the adapter appends, and the panel reverses for display.
  streams: [
    { at: Date.now() - 640_000, model: "glm-5.3-flash", outcome: "interrupted", code: "SERVER", chunks: 34, ms: 5100, status: 502 },
    { at: Date.now() - 310_000, model: "hy4-flash", outcome: "retried", code: "TRANSPORT", chunks: 0, ms: 1200 },
    { at: Date.now() - 42_000, model: "claude-sonnet-5", outcome: "ok", chunks: 186, ms: 6400 },
  ],
};

export const USAGE = {
  money: STATUS.money,
  logs: {
    page: 1,
    pageSize: 30,
    total: 268,
    items: [
      { id: 1, created_at: Math.floor(Date.now() / 1000) - 240, model_name: "claude-sonnet-5", prompt_tokens: 18420, completion_tokens: 2310, quota: 166_450, type: 2, content: "" },
      { id: 2, created_at: Math.floor(Date.now() / 1000) - 1500, model_name: "hy4-flash", prompt_tokens: 4210, completion_tokens: 610, quota: 1_610, type: 2, content: "" },
      { id: 3, created_at: Math.floor(Date.now() / 1000) - 3600, model_name: "glm-5.3-flash", prompt_tokens: 8300, completion_tokens: 0, quota: 9_100, type: 5, content: "upstream 502" },
      { id: 4, created_at: Math.floor(Date.now() / 1000) - 7200, model_name: "qwen3.8-flash", prompt_tokens: 2210, completion_tokens: 980, quota: 3_050, type: 2, content: "" },
      { id: 5, created_at: Math.floor(Date.now() / 1000) - 86400, model_name: "claude-haiku-5-5", prompt_tokens: 6400, completion_tokens: 1200, quota: 4_800, type: 2, content: "" },
    ],
  },
  // Hourly buckets for 14 days, which is what a site with `data_export_default_time: "hour"`
  // returns; the panel sums them by local date before drawing.
  daily: Array.from({ length: 14 * 24 }, (_, index) => {
    const hoursAgo = 14 * 24 - 1 - index;
    const dayLoad = 0.35 + 0.65 * Math.abs(Math.sin((index / 24) / 1.9));
    const workHours = Math.abs(Math.sin(((index % 24) - 3) / 5.5));
    return {
      created_at: Math.floor(Date.now() / 1000) - hoursAgo * 3600,
      quota: Math.round(220 * dayLoad * workHours * 100) / 10,
    };
  }),
};

export const TOPUP = {
  money: STATUS.money,
  topupUrl: "https://relay.example.com/console/topup",
  aff: "9fQ2aB",
  info: {
    amount_options: [1, 5, 10, 20, 50, 100, 200, 500],
    enable_redemption: true,
    min_topup: 1,
    pay_methods: [{ icon: "SiWechat", name: "微信支付", type: "wxpay" }],
  },
};
