/**
 * Settings schema.
 *
 * Exporting this is not cosmetic: the Models page only lists provider cards whose settings
 * namespace is schema-declared, and the settings page only projects fields a schema marks.
 * Without it the plugin registers routes no surface can configure.
 * @module dsh-api/schema
 */
import z from "@deepseek-ai/schemastery";
import { API_KEY_REF, DEFAULT_FEEDBACK_EMAIL, KEY_NAME } from "./constants.js";

const text = (fallback, description) =>
  z.string().default(fallback).description(description).volatile();

const count = (description) => z.natural().description(description).volatile();

export const Config = z.object({
  apiBase: text("https://api.example.com", "New API 站点地址；末尾的 /v1 会被自动去掉"),
  apiKeyEnv: text(API_KEY_REF, "存放 API Key 的凭据引用名"),
  keyName: text(KEY_NAME, "自动创建/复用的令牌名称（站点上限 50 字符）"),
  keyGroup: text("", "令牌放进哪个用户组；留空用站点默认组"),
  resetPasswordUrl: text("", "忘记密码的跳转地址；留空用站点的 /console（各家部署的重置页路径不一样，所以可配）"),
  quotaPerUnit: count("多少额度等于 1 个计价单位；留空跟随站点 /api/status（New API 默认 500000）"),
  currencySymbol: text("", "强制使用某个货币符号；留空跟随站点 /api/status"),
  requestTimeoutMs: count("普通请求超时（毫秒）").default(300000),
  streamIdleTimeoutMs: count("流式请求空闲超时（毫秒）").default(300000),
  retries: count("首字之前的重试次数（0-5，默认 2）").default(2),
  modelsCachePath: text("", "模型目录缓存路径；留空使用 $DSH_HOME/dshapi-models-<profile>.json"),
  selectionPath: text("", "模型选择的存放路径；留空跟随 profile"),
  panelPath: text("", "面板状态路径；留空跟随 profile"),
  visibleModels: z.array(z.string()).description("只在这些模型 id 中显示；留空显示全部").volatile(),
  contextWindow: count("强制覆盖所有模型的上下文窗口；留空则逐模型解析"),
  defaultContextWindow: count("站点没有声明上下文窗口时使用的兜底值（默认 128000）").default(128000),
  showSidebarQuota: z.boolean().default(true).description("在侧栏显示余额徽章").volatile(),
  autoDefaultModel: z.boolean().default(false)
    .description("第一次同步到模型后，把 DSH 的默认模型指到本网关（只做一次，不抢用户后来的选择）")
    .volatile(),
  healthProbe: z.boolean().default(false)
    .description("定期发一个极小的真实请求，确认模型真的能通（会消耗极少量额度）")
    .volatile(),
  probeModel: text("", "健康探测用的模型 id；留空自动选一个最便宜的"),
  feedbackEmail: text(DEFAULT_FEEDBACK_EMAIL, "面板「反馈」按钮的收件地址"),
}).description("AI 网关接入：账号、令牌、模型、额度、充值，一个控制台管完");
