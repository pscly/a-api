/**
 * Model facts the gateway can actually prove.
 *
 * New API's `/v1/models` answers an id and nothing else — no context length, no output cap, no
 * vision flag, no price. The site *does* know all of it, in two other places:
 *
 * - `/api/pricing` → per-model `model_ratio`, `completion_ratio`, `cache_ratio`, `quota_type`,
 *   `tags`, `enable_groups`, `supported_endpoint_types`;
 * - `/api/status` → `quota_per_unit`, the display currency, its exchange rate.
 *
 * Deriving the picker's numbers from those beats guessing. The tag vocabulary this site uses is
 * `对话 / 识图 / 多模态 / 工具 / 思考 / 绘画` plus a context tag of the form `1M`, `500K`, `128K`.
 *
 * Nothing here throws: a gateway that answers with less simply produces fewer facts, and the
 * caller falls back to its own defaults.
 * @module dsh-api/pricing
 */

/** A tag like `1M`, `1.5M`, `500K`, or `128K` → a window in tokens. */
const CONTEXT_TAG = /^(\d+(?:\.\d+)?)\s*([KMG])$/i;

/**
 * Parse one context tag.
 *
 * Decimal, not binary, on purpose. Vendors quote windows in decimal (`1M` = 1,000,000 for
 * Gemini and Claude, `128K` = 131,072 for a model whose real cap is binary). Choosing decimal
 * makes every tag read slightly *low*, and under-claiming a window is the safe direction: the
 * host compacts a little early instead of sending a request the upstream then rejects with 400.
 * @param {string} tag
 * @returns {number | undefined} tokens
 */
export function parseContextTag(tag) {
  const match = CONTEXT_TAG.exec(String(tag ?? "").trim());
  if (match === null) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const unit = { K: 1_000, M: 1_000_000, G: 1_000_000_000 }[match[2].toUpperCase()];
  const tokens = Math.round(value * unit);
  // A window of `1K` is nonsense for a model and a window above 100M is a parse accident.
  return tokens >= 1_000 && tokens <= 100 * 1_000_000 ? tokens : undefined;
}

/**
 * Turn one `/api/pricing` row into the facts the picker and the panel need.
 *
 * `quota_type` is the site's own discriminant: `0` bills per token by `model_ratio`, `1` bills
 * per call by `model_price` (image and video models do this). A per-call model has no token
 * price, and printing one would be a lie, so `pricePerMTokens` is left undefined.
 * @param {any} entry one element of `data` from `/api/pricing`
 * @returns {import("./catalog.js").ModelFacts | undefined}
 */
export function factsFromPricing(entry) {
  const id = typeof entry?.model_name === "string" ? entry.model_name.trim() : "";
  if (id === "") return undefined;

  const tags = Array.isArray(entry?.tags)
    ? entry.tags.map((tag) => String(tag).trim()).filter((tag) => tag !== "")
    : typeof entry?.tags === "string"
      ? entry.tags.split(/[,，]/).map((tag) => tag.trim()).filter((tag) => tag !== "")
      : [];

  /** @type {import("./catalog.js").ModelFacts} */
  const facts = { id, tags };

  for (const tag of tags) {
    const context = parseContextTag(tag);
    if (context !== undefined) {
      // `"128K"` and `"4K"` can both appear (a window and an image size); the window is the larger
      // number, so the largest tag wins rather than whichever came last.
      if (facts.contextWindow === undefined || context > facts.contextWindow) facts.contextWindow = context;
      continue;
    }
    if (tag === "识图" || tag === "多模态") facts.vision = true;
    else if (tag === "工具") facts.tools = true;
    else if (tag === "思考") facts.reasoning = true;
    else if (tag === "绘画" || tag === "绘图") facts.imageOut = true;
  }

  const quotaType = Number(entry.quota_type);
  const ratio = Number(entry.model_ratio);
  const completionRatio = Number(entry.completion_ratio);
  const cacheRatio = Number(entry.cache_ratio);
  const fixedPrice = Number(entry.model_price);

  if (quotaType === 1) {
    // Per-call billing says nothing about what the model does: plenty of sites bill a chat model
    // by the request. Only the tags (or the endpoint list) say "this draws".
    facts.perCall = Number.isFinite(fixedPrice) && fixedPrice > 0 ? fixedPrice : undefined;
  } else if (Number.isFinite(ratio) && ratio >= 0) {
    // The site's own arithmetic: 1 quota = 1/quotaPerUnit USD, and the ratio is per token, so
    // 1M tokens at ratio 1 costs 1M/quotaPerUnit = 2 USD. Verified against `quota_per_unit`
    // 500000 on ai.svpai.net, where claude-sonnet-5 has ratio 7.3 → $14.6/1M input.
    facts.ratio = ratio;
    facts.completionRatio = Number.isFinite(completionRatio) && completionRatio > 0 ? completionRatio : 1;
    facts.cacheRatio = Number.isFinite(cacheRatio) && cacheRatio >= 0 ? cacheRatio : undefined;
    if (facts.cacheRatio === undefined) delete facts.cacheRatio;
  }

  if (typeof entry.description === "string" && entry.description.trim() !== "") {
    facts.description = entry.description.trim();
  }
  if (typeof entry.icon === "string" && entry.icon !== "") facts.icon = entry.icon;
  if (typeof entry.vendor_id === "number") facts.vendorId = entry.vendor_id;
  if (Array.isArray(entry.enable_groups)) facts.groups = entry.enable_groups.map(String);
  if (Array.isArray(entry.supported_endpoint_types)) {
    facts.endpoints = entry.supported_endpoint_types.map(String);
  }

  return facts;
}

/**
 * Build the whole fact table from one `/api/pricing` response.
 * @param {any} payload the full envelope
 * @returns {{facts: Map<string, import("./catalog.js").ModelFacts>, groupRatio: Record<string, number>, vendors: any[], order: string[]}}
 */
export function buildFactTable(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const facts = new Map();
  for (const row of rows) {
    const fact = factsFromPricing(row);
    if (fact !== undefined) facts.set(fact.id, fact);
  }

  const groupRatio = {};
  const rawRatios = payload?.group_ratio;
  if (rawRatios !== null && typeof rawRatios === "object") {
    for (const [name, value] of Object.entries(rawRatios)) {
      const ratio = Number(value);
      if (Number.isFinite(ratio) && ratio > 0) groupRatio[name] = ratio;
    }
  }

  const order = Array.isArray(payload?.model_order?.requests)
    ? payload.model_order.requests.map(String)
    : [];

  return {
    facts,
    groupRatio,
    vendors: Array.isArray(payload?.vendors) ? payload.vendors : [],
    order,
  };
}

/**
 * Convert one model's ratio into a price per million tokens, the way the site's pricing page does.
 * @param {import("./catalog.js").ModelFacts} facts
 * @param {{quotaPerUnit: number, groupRatio?: number}} money
 */
export function pricePerMTokens(facts, money) {
  const ratio = Number(facts?.ratio);
  const perUnit = Number(money?.quotaPerUnit);
  if (!Number.isFinite(ratio) || ratio < 0 || !Number.isFinite(perUnit) || perUnit <= 0) return undefined;
  const group = Number(money.groupRatio) > 0 ? Number(money.groupRatio) : 1;
  // The result is in the site's own display currency, exactly like the balance: a `¥` panel that
  // quietly printed dollars would be worse than printing no price.
  const rate = Number(money?.rate) > 0 ? Number(money.rate) : 1;
  const unit = (1_000_000 / perUnit) * rate;
  return {
    input: unit * ratio * group,
    output: unit * ratio * (facts.completionRatio ?? 1) * group,
    ...(facts.cacheRatio === undefined ? {} : { cached: unit * ratio * facts.cacheRatio * group }),
  };
}

/**
 * Everything the UI needs about money, derived from `/api/status`.
 *
 * `quota_display_type` decides the unit the *site* shows (`USD`, `CNY`, `TOKENS`, `CUSTOM`), and
 * a panel that shows dollars on a CNY site contradicts the page the user just recharged on.
 * @param {any} status the `data` of `/api/status`
 */
export function moneyFromStatus(status) {
  const quotaPerUnit = Number(status?.quota_per_unit);
  const type = typeof status?.quota_display_type === "string" ? status.quota_display_type.toUpperCase() : "";
  const exchangeRate = Number(status?.usd_exchange_rate);
  const customSymbol = typeof status?.custom_currency_symbol === "string" ? status.custom_currency_symbol : "¤";
  const customRate = Number(status?.custom_currency_exchange_rate);

  const displayType = ["USD", "CNY", "TOKENS", "CUSTOM"].includes(type)
    ? type
    : status?.display_in_currency === true
      ? "USD"
      : "TOKENS";

  const symbol = displayType === "CNY"
    ? "¥"
    : displayType === "CUSTOM"
      ? customSymbol
      : displayType === "USD"
        ? "$"
        : "";
  const rate = displayType === "CUSTOM"
    ? (Number.isFinite(customRate) && customRate > 0 ? customRate : 1)
    : displayType === "CNY"
      // `usd_exchange_rate` is "how much of this currency one unit of credit is worth"; it is only
      // applied when the site actually displays in CNY. Applying it to a TOKENS site printed a
      // money amount for a panel that had no money.
      ? (Number.isFinite(exchangeRate) && exchangeRate > 0 ? exchangeRate : 1)
      : 1;

  return {
    quotaPerUnit: Number.isFinite(quotaPerUnit) && quotaPerUnit > 0 ? quotaPerUnit : 500000,
    displayType,
    symbol,
    rate,
    // What one credit unit costs to buy, when the site says. Used for the recharge hint only:
    // `price` is "how much local currency for one unit of credit".
    priceRatio: Number(status?.price) > 0 ? Number(status.price) : undefined,
    siteName: typeof status?.system_name === "string" && status.system_name.trim() !== ""
      ? status.system_name.trim()
      : undefined,
    siteVersion: typeof status?.version === "string" ? status.version : undefined,
    registerEnabled: status?.register_enabled === true,
    redemptionEnabled: undefined,
    docsLink: typeof status?.docs_link === "string" ? status.docs_link : undefined,
  };
}

/**
 * Format a raw quota value the way the site would.
 * @param {number} quota
 * @param {{quotaPerUnit: number, displayType: string, symbol: string, rate: number}} money
 * @returns {{text: string, amount: number, unit: "credit" | "tokens"}}
 */
export function formatQuota(quota, money) {
  const value = Number(quota);
  if (!Number.isFinite(value)) return { text: "—", amount: 0, unit: "credit" };
  const perUnit = Number(money?.quotaPerUnit);
  if (money?.displayType === "TOKENS" || !Number.isFinite(perUnit) || perUnit <= 0) {
    return { text: `${Math.round(value).toLocaleString("zh-CN")} 额度`, amount: value, unit: "tokens" };
  }
  const rate = Number(money?.rate);
  const amount = (value / perUnit) * (Number.isFinite(rate) && rate > 0 ? rate : 1);
  return { text: `${money?.symbol ?? ""}${formatAmount(amount)}`, amount, unit: "credit" };
}

/** @param {number} amount */
function formatAmount(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs === 0) return "0.00";
  if (abs >= 1000) return value.toFixed(0);
  if (abs >= 10) return value.toFixed(2);
  if (abs >= 0.01) return value.toFixed(2);
  if (abs >= 0.0001) return value.toFixed(4);
  return value.toExponential(1);
}
