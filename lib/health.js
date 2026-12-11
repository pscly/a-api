/**
 * Can this key actually call this model?
 *
 * `/v1/models` lists a model the route table knows about; it says nothing about whether a channel
 * is healthy, and a gateway happily lists models whose upstream account is dead. The only honest
 * answer is a real request, so this module sends the smallest one that still proves the path works:
 * a one-token completion with `max_tokens: 1`.
 *
 * It costs a trickle of credit, so it never runs on its own. `healthProbe` in the configuration
 * turns it on, and the panel's 诊断 page has a button for a one-off sweep.
 * @module dsh-api/health
 */
import { GatewayError, clampTimeout } from "./util.js";

/** How many probes may be in flight at once. */
const CONCURRENCY = 4;

/**
 * Send one minimal completion.
 * @param {object} deps
 * @param {string} deps.baseUrl site root, without `/v1`
 * @param {string} deps.apiKey
 * @param {string} deps.model
 * @param {number} [deps.timeoutMs]
 * @param {AbortSignal} [deps.signal]
 * @param {typeof fetch} [deps.fetchImpl]
 * @returns {Promise<{ok: boolean, reason?: string, status?: number, ms: number}>}
 */
export async function probeModel({ baseUrl, apiKey, model, timeoutMs = 45000, signal, fetchImpl = fetch }) {
  const startedAt = Date.now();
  const limit = clampTimeout(timeoutMs, 45000, 1000);
  const timeout = AbortSignal.timeout(limit);
  const merged = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  try {
    const response = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        stream: false,
      }),
      signal: merged,
    });
    const text = await response.text().catch(() => "");
    // A 200 is not proof by itself: some relays wrap failures in a success envelope, and a proxy
    // error page arrives as HTML with a 200. Both mean "this model cannot answer".
    const failure = failureIn(text);
    if (response.ok && failure === undefined) return { ok: true, ms: Date.now() - startedAt };

    const reason = failure ?? reasonOf(text, response.status);
    return { ok: false, reason, status: response.status, ms: Date.now() - startedAt };
  } catch (error) {
    // A caller who cancelled the sweep is not a verdict about the model.
    if (signal?.aborted === true) {
      return { ok: false, reason: "已取消", ms: Date.now() - startedAt, cancelled: true };
    }
    return {
      ok: false,
      reason: timeout.aborted
        ? `超时（${Math.round(limit / 1000)} 秒内没有响应）`
        : `请求没发出去：${String(error?.message ?? error).slice(0, 120)}`,
      ms: Date.now() - startedAt,
    };
  }
}

/**
 * Turn a failed probe body into one short sentence.
 *
 * `model_not_found` and an empty channel list mean the same thing to a user — this model will not
 * answer — but they need different advice, so the distinction is kept.
 * @param {string} text @param {number} status
 */
export function reasonOf(text, status) {
  const failure = failureIn(text);
  if (failure !== undefined) return failure;
  const raw = String(text ?? "").trim();
  if (raw === "") return `HTTP ${status}`;
  // An HTML error page is not a sentence; keep only what a person can read.
  const stripped = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return stripped.length > 160 ? `${stripped.slice(0, 160)}…` : stripped;
}

/**
 * Whether a 200 body actually reports a failure.
 *
 * Checked before "ok", because several relays answer `{success:false}` or `{error:{…}}` with HTTP
 * 200, and a probe that counts those as healthy tells the user a dead model works.
 * @param {string} text
 * @returns {string | undefined} the reason, or undefined when the body is not a failure
 */
export function failureIn(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("{")) return undefined;
  let body;
  try {
    body = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const failed = body?.success === false
    || (body?.error !== undefined && body?.choices === undefined && body?.data === undefined);
  if (!failed) return undefined;

  const said = String(
    body?.error?.message
      ?? body?.error?.code
      ?? body?.message
      ?? "",
  );
  // Key faults are checked before balance: "Invalid token: insufficient permissions" is a key
  // problem, and telling the user to top up would waste their time.
  if (/invalid token|invalid api key|api key is required|unauthorized/i.test(said)) return "密钥无效";
  if (/model_not_found|not configured for any group|无可用渠道/i.test(said)) return "站点没有配置这个模型的渠道";
  if (/insufficient|余额不足|remaining quota/i.test(said)) return "余额不足";
  if (/rate limit|too many requests/i.test(said)) return "被限流";
  return said === "" ? "站点拒绝了这次请求" : (said.length > 160 ? `${said.slice(0, 160)}…` : said);
}

/**
 * Probe a list of models, at most {@link CONCURRENCY} at a time.
 * @param {object} deps
 * @param {string} deps.baseUrl
 * @param {string} deps.apiKey
 * @param {string[]} deps.models
 * @param {number} [deps.limit] how many models to probe, cheapest-first is the caller's job
 * @param {number} [deps.timeoutMs]
 * @param {AbortSignal} [deps.signal]
 * @param {typeof fetch} [deps.fetchImpl]
 * @returns {Promise<Map<string, {ok: boolean, reason?: string, status?: number, ms: number}>>}
 */
export async function probeModels({ baseUrl, apiKey, models, limit = 12, timeoutMs, signal, fetchImpl }) {
  const queue = models.slice(0, Math.max(0, limit));
  const results = new Map();
  let index = 0;

  const worker = async () => {
    for (;;) {
      // Stop walking the queue once the sweep was cancelled; recording every remaining model as a
      // failure would hide healthy models from the picker for as long as the verdict lives.
      if (signal?.aborted === true) return;
      const position = index++;
      if (position >= queue.length) return;
      const model = queue[position];
      const result = await probeModel({ baseUrl, apiKey, model, timeoutMs, signal, fetchImpl });
      if (result.cancelled !== true) results.set(model, result);
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  return results;
}

/**
 * Pick the models worth probing: the cheapest per-token ones, then anything that has none.
 *
 * Probing 36 models to learn that one is down wastes credit and time; the models a user is likely
 * to pick are the cheap ones and the ones already pinned.
 * @param {any[]} models described models from the catalogue
 * @param {string[]} [pinned]
 * @param {number} [limit]
 */
export function probeOrder(models, pinned = [], limit = 12) {
  const pinRank = new Map((Array.isArray(pinned) ? pinned : []).map((id, index) => [id, index]));
  const cap = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 12;
  return [...(Array.isArray(models) ? models : [])]
    .filter((model) => model !== null && typeof model === "object" && typeof model.id === "string")
    .filter((model) => model.imageOut !== true)
    .sort((left, right) => {
      const leftPin = pinRank.get(left.id);
      const rightPin = pinRank.get(right.id);
      if (leftPin !== undefined || rightPin !== undefined) {
        return (leftPin ?? Number.MAX_SAFE_INTEGER) - (rightPin ?? Number.MAX_SAFE_INTEGER);
      }
      const leftCost = typeof left.ratio === "number" && Number.isFinite(left.ratio)
        ? left.ratio
        : Number.MAX_SAFE_INTEGER;
      const rightCost = typeof right.ratio === "number" && Number.isFinite(right.ratio)
        ? right.ratio
        : Number.MAX_SAFE_INTEGER;
      return leftCost - rightCost;
    })
    .slice(0, cap)
    .map((model) => model.id);
}

export { GatewayError };
