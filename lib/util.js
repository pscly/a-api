/**
 * Shared helpers: an HTTP JSON client with timeout/cancellation, the plugin's error type,
 * secret masking, request guards and atomic file writes.
 *
 * Nothing here imports DSH, so every function is testable on its own.
 * @module dsh-api/util
 */
import { rename, rm, writeFile } from "node:fs/promises";

/**
 * Strip the shapes that are secrets from any string that may reach a log or a panel.
 *
 * Upstream bodies are echoed into error messages, and those bodies contain the very things this
 * plugin is supposed to keep: a bearer token, an `sk-…` key, a refresh cookie, a JWT, or a
 * password embedded in a URL. The JSDoc on `GatewayError` promises "already redacted"; this is the
 * function that makes that true.
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  return String(text ?? "")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer ***")
    .replace(/\bnew_api_refresh=[^;\s]+/g, "new_api_refresh=***")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "jwt.***")
    .replace(/\b(password|passwd|pwd)=([^&\s]+)/gi, "$1=***")
    .replace(/\/\/([^/@\s:]+):([^/@\s]+)@/g, "//***:***@");
}

/**
 * Clamp a timeout to something `AbortSignal.timeout` accepts.
 *
 * Node rejects a non-finite or out-of-range delay with a `RangeError` thrown *outside* any try
 * block, and silently clamps anything above 2^31-1 ms to 1 ms. A settings field that accepts `0`
 * therefore turns every request into an instant timeout with an unrelated error.
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} [min]
 * @returns {number}
 */
export function clampTimeout(value, fallback, min = 1) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(min, Math.trunc(n)), 2_147_483_647);
}

/** One failed remote or local operation, carrying enough context for a UI message. */
export class GatewayError extends Error {
  /**
   * @param {string} message human-readable, already redacted
   * @param {object} [options]
   * @param {number} [options.status] HTTP status when the failure came from a response
   * @param {string} [options.code] gateway error code or a local discriminant
   * @param {unknown} [options.cause] original error
   * @param {boolean} [options.retryable] whether a second identical attempt may succeed
   */
  constructor(message, options = {}) {
    super(redactSecrets(message));
    this.name = "GatewayError";
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

/**
 * Translate the gateway's English fault sentences into something a Chinese panel can show.
 *
 * New API answers business failures with HTTP 200 and a `message` string, and those strings
 * are English and aimed at a developer ("Username or password is incorrect, or user has been
 * banned"). Passing them through means the panel shows English next to Chinese labels.
 * @param {string} text
 * @returns {string}
 */
export function explainGatewayMessage(text) {
  const said = String(text ?? "").trim();
  if (said === "") return "站点没有说明原因";

  if (/username or password is incorrect|user has been banned|invalid credentials/i.test(said)) {
    return "用户名或密码不对，或者这个账号已被封禁。检查后重试；连续失败会被站点限流。";
  }
  if (/password login has been disabled/i.test(said)) {
    return "这个站点关闭了密码登录，只能用第三方账号登录。插件暂时接不了这类站点。";
  }
  if (/insufficient[^.]*\b(balance|quota)\b|insufficient_balance|余额不足|额度不足|remaining quota/i.test(said)) {
    return "账户余额不足，站点拒绝了这次请求。到站点充值后额度会自动恢复。";
  }
  if (/invalid token|invalid api key|api key is required|token is invalid|token 无效/i.test(said)) {
    return "这个 API 密钥在站点上无效或已被删除。打开 设置 → dsh-api，点「重建令牌」换一个。";
  }
  if (/token (has )?expired|令牌已过期/i.test(said)) {
    return "令牌已过期。打开 设置 → dsh-api，点「重建令牌」生成一个新的。";
  }
  if (/maximum number of tokens/i.test(said)) {
    return "账号的令牌数量到上限了。先到站点控制台删掉不用的令牌，再回来重建。";
  }
  if (/token name is too long/i.test(said)) {
    return "令牌名称太长（站点上限 50 字符）。把插件配置里的 keyName 改短一点。";
  }
  if (/redemption failed/i.test(said)) {
    // New API answers one generic sentence for every redemption failure, but other builds
    // and the site's own error text distinguish the three cases. Saying all three when the
    // site said one leaves the user unable to decide between "retype it" and "ask support",
    // so branch when the text actually tells us, and otherwise admit it does not.
    if (/not found|不存在|invalid|无效/i.test(said)) return "兑换失败：站点上不存在这个兑换码，核对一下字符。";
    if (/已使用|used|already/i.test(said)) return "兑换失败：这个兑换码已经被用过了。";
    if (/过期|expired/i.test(said)) return "兑换失败：这个兑换码已经过期。";
    return "兑换失败：站点没有说明具体原因（码不对、已被用过或已过期都有可能）。";
  }
  if (/redemption code (is )?(empty|invalid)/i.test(said)) {
    return "请输入兑换码。";
  }
  if (/unauthorized, invalid access token|unauthorized/i.test(said)) {
    return "登录状态已失效，需要重新登录。";
  }
  if (/request origin is not allowed/i.test(said)) {
    return "站点拒绝了这次请求的来源（反向代理改了 Host 或没透传 Origin）。把插件里的站点地址改成站点公开访问的地址。";
  }
  if (/model .* not found|model_not_found|无可用渠道|not configured for any group|model_not_configured/i.test(said)) {
    return "站点上没有这个模型，或者没给它配可用渠道（也可能没对你所在的用户组开放）。换一个模型，或到面板点「同步目录」。";
  }
  if (/database error/i.test(said)) {
    return "站点数据库出错，这是站点侧的问题，稍后再试。";
  }
  if (/rate limit|too many requests|请稍后再试/i.test(said)) {
    return "请求太频繁，被站点限流了。等一分钟再试。";
  }
  return said.length > 300 ? `${said.slice(0, 300)}…` : said;
}

/**
 * Pull a human-readable sentence out of whatever error body came back.
 *
 * Four shapes reach this: this plugin's own envelope (`{code, message}`), New API's business
 * envelope (`{success:false, message, message_key}`), OpenAI's `{error:{message, type}}`, and a
 * bare HTML page from a proxy. Casting `body.error` to a string is how an error surfaces as
 * "[object Object]" in a panel.
 * @param {any} body parsed response body
 * @param {number} status HTTP status, used as the last resort
 * @returns {string}
 */
export function readableMessage(body, status) {
  if (typeof body === "string" && body.trim() !== "") return explainGatewayMessage(body.trim().slice(0, 500));

  if (body !== null && typeof body === "object") {
    for (const candidate of [body.message, body.message_key, body.detail, body.code]) {
      if (typeof candidate === "string" && candidate.trim() !== "" && candidate !== "0") {
        return explainGatewayMessage(candidate);
      }
    }
    if (body.error !== null && typeof body.error === "object") {
      for (const inner of [body.error.message, body.error.code, body.error.type]) {
        if (typeof inner === "string" && inner.trim() !== "") return explainGatewayMessage(inner);
      }
    }
    if (typeof body.error === "string" && body.error.trim() !== "") {
      return explainGatewayMessage(body.error);
    }
  }

  return `站点返回 HTTP ${status}，没有说明原因`;
}

/**
 * Parse one `Response` body as JSON and reject the three "this failed" shapes.
 *
 * The **raw body** is returned, not `data`: callers need different parts of the same answer
 * (`success`, `group_ratio` beside `data`, or the whole pricing envelope), and unwrapping here
 * meant half of them read `payload.data.data`. Use {@link unwrap} when the payload of interest is
 * the `data` member.
 *
 * New API wraps control-plane answers as `{success, message, data}` and data-plane failures as
 * `{error:{message, code, type}}`; it also answers business failures with HTTP **200** and
 * `success: false`, which is why that check exists here rather than at each call site.
 * @param {Response} response
 * @returns {Promise<any>} the parsed body
 * @throws {GatewayError} for a non-2xx status or an explicit `success: false`
 */
export async function readEnvelope(response) {
  // Deliberately not `.catch(() => "")`: a body that times out or is cut off must not read as an
  // empty, and therefore successful, answer.
  let text;
  try {
    text = await response.text();
  } catch (cause) {
    throw new GatewayError("读取站点响应时连接中断了。稍后重试；持续如此就确认站点是否在线。", {
      status: response.status,
      code: "body_read_failed",
      retryable: true,
      cause,
    });
  }

  let body;
  let parsed = true;
  try {
    body = text === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
    parsed = false;
  }

  // A 200 that is not JSON is a proxy page, a captive portal, or the wrong address — never data.
  if (parsed === false && response.ok && text.trim() !== "") {
    throw new GatewayError(
      "站点返回的不是 JSON（可能是反向代理的错误页、登录页，或者「站点地址」写错了）。检查地址后重试。",
      { status: response.status, code: "invalid_json" },
    );
  }

  if (!response.ok) {
    throw new GatewayError(readableMessage(body, response.status), {
      status: response.status,
      code: typeof body?.code === "string" ? body.code : `http_${response.status}`,
      retryable: response.status >= 500 || response.status === 429,
    });
  }

  if (body !== null && typeof body === "object") {
    if (body.success === false) {
      const message = readableMessage(body, response.status);
      throw new GatewayError(message, {
        status: response.status,
        code: typeof body.code === "string" ? body.code : "rejected",
        // A blanket "the site said no" is not retryable; a rate limit is.
        retryable: /限流|rate limit|too many/i.test(message),
      });
    }
    // OpenAI-shaped failures arrive with `error` and no `data`; a success envelope never does.
    if (body.error !== undefined && body.data === undefined && body.success !== true) {
      throw new GatewayError(readableMessage(body, response.status), {
        status: response.status,
        code: typeof body.error?.code === "string" ? body.error.code : "upstream",
      });
    }
  }

  return body;
}

/**
 * The payload of interest: a `{data: …}` envelope's `data`, or the body itself.
 * @param {any} body
 */
export function unwrap(body) {
  return body !== null && typeof body === "object" && "data" in body ? body.data : body;
}

/**
 * Perform one JSON request with a deadline and an optional caller signal.
 * @param {string} url absolute URL
 * @param {object} [options]
 * @param {string} [options.method] HTTP method, GET when omitted
 * @param {Record<string,string>} [options.headers] extra headers
 * @param {unknown} [options.body] JSON-serializable request body
 * @param {number} [options.timeoutMs] overall deadline
 * @param {AbortSignal} [options.signal] caller cancellation
 * @param {typeof fetch} [options.fetchImpl] replacement transport for tests
 * @returns {Promise<{status:number, headers:Headers, payload:any}>}
 */
export async function requestJson(url, options = {}) {
  const {
    method = "GET",
    headers = {},
    body,
    timeoutMs = 30000,
    signal,
    fetchImpl = fetch,
  } = options;

  const timeoutSignal = AbortSignal.timeout(clampTimeout(timeoutMs, 30_000));
  const merged = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);

  const init = {
    method,
    headers: { Accept: "application/json", ...headers },
    signal: merged,
  };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json", ...init.headers };
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (cause) {
    const callerAborted = signal?.aborted === true;
    const timedOut = !callerAborted && timeoutSignal.aborted;
    const raw = String(cause?.message ?? cause);
    const message = timedOut
      ? "等这个站点响应超时了。网络慢或站点繁忙时可以调大配置里的 requestTimeoutMs；一直超时先确认站点地址能打开"
      : callerAborted
        ? "请求被取消了。"
        : /fetch failed|socket|ECONNRESET|other side closed|EPROTO|EAI_AGAIN|ENOTFOUND/i.test(raw)
          ? "和这个站点的连接没建立起来。可能是站点在重启、DNS/证书有问题，或者中间的代理把请求切断了；确认站点地址能打开后重试"
          : `网络请求失败：${raw}`;
    throw new GatewayError(message, {
      code: timedOut ? "timeout" : callerAborted ? "aborted" : "network",
      // A timeout is worth one more attempt; a caller who cancelled is not.
      retryable: !callerAborted,
      cause,
    });
  }

  const payload = await readEnvelope(response);
  return { status: response.status, headers: response.headers, payload };
}

/**
 * Find one cookie in a response's `set-cookie` headers.
 * @param {Headers | undefined} headers
 * @param {string} name cookie name without `=`
 * @returns {{value: string, raw: string} | undefined}
 */
export function findSetCookie(headers, name) {
  const list = typeof headers?.getSetCookie === "function"
    ? headers.getSetCookie()
    : [headers?.get?.("set-cookie") ?? ""];
  // The fallback path hands back several cookies folded into one string, separated by `", "`.
  // Splitting blindly on commas also splits `Expires=Wed, 21 Oct …`, so the split is anchored on
  // the start of a cookie name.
  const entries = (Array.isArray(list) ? list : [])
    .flatMap((entry) => (typeof entry === "string" ? entry.split(/,(?=\s*[A-Za-z0-9!#$%&'*+.^_`|~-]+=)/) : []));

  let found;
  for (const entry of entries) {
    const parts = String(entry).split(";").map((part) => part.trim());
    const pair = parts[0] ?? "";
    if (!pair.startsWith(`${name}=`)) continue;
    const value = pair.slice(name.length + 1);
    // `name=; Max-Age=0` is the site *clearing* the cookie. Storing its empty value would overwrite
    // a usable refresh cookie with nothing, and every later refresh would fail.
    const cleared = value === "" || parts.some((part) => /^max-age=0$/i.test(part));
    if (cleared) continue;
    // With more than one header for the same name, browsers keep the last; so does this.
    found = { value, raw: pair };
  }
  return found;
}

/**
 * Whether a key is a masked display value rather than a usable secret.
 *
 * New API v1.0.0-rc.52 masks every key it lists (`7XlB**********kg8B`); older builds returned
 * the plaintext. Treating the masked form as a key is how provisioning "reused" a token that
 * could never authenticate — measured against ai.svpai.net on rc.52.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isMaskedKey(value) {
  return typeof value === "string" && value.includes("*");
}

/**
 * Mask a secret for display: keep a short head and tail so users can tell keys apart.
 * @param {string | undefined} value
 * @returns {string}
 */
export function maskSecret(value) {
  if (typeof value !== "string" || value === "") return "";
  if (value.length <= 12) return "…";
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

/** The `scheme://host` of a URL, which is what an `Origin` header must carry. */
export function originOf(url) {
  try {
    const parsed = new URL(String(url));
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return undefined;
  }
}

/**
 * Whether a write may be served: loopback, or a page DSH itself served.
 *
 * Loopback-only is correct for a desktop install and wrong for every other one: DSH in Docker,
 * on a home server, or behind a tunnel answers the browser from another machine, and the panel
 * then refuses every call. DSH already gates the whole app behind its own token, so the question
 * here is narrower: is this request from a page we served, or from another site? A same-origin
 * `Origin`/`Referer` answers that, and a cross-site page can neither forge it nor send
 * `application/json` without a preflight we never allow.
 * @param {import("node:http").IncomingMessage} req
 * @returns {boolean}
 */
export function isSameOriginRequest(req) {
  const host = String(req?.headers?.host ?? "").toLowerCase();
  if (host === "") return false;
  const source = req?.headers?.origin ?? req?.headers?.referer;
  if (typeof source !== "string" || source === "" || source === "null") return false;

  // `Sec-Fetch-Site` is the browser's own answer, and it is the one header a page cannot set.
  const fetchSite = String(req?.headers?.["sec-fetch-site"] ?? "").toLowerCase();
  if (fetchSite === "cross-site") return false;

  try {
    const parsed = new URL(source);
    const sourceHost = parsed.host.toLowerCase();
    if (sourceHost === host) return true;
    // `URL.host` keeps an explicit port and drops a default one, so `example.com:443` and
    // `example.com` are the same origin over https and must compare equal.
    return stripDefaultPort(sourceHost, parsed.protocol) === stripDefaultPort(host, parsed.protocol);
  } catch {
    return false;
  }
}

/**
 * @param {string} host a `host` or `host:port`
 * @param {string} protocol
 */
function stripDefaultPort(host, protocol) {
  if (protocol === "https:" && host.endsWith(":443")) return host.slice(0, -4);
  if (protocol === "http:" && host.endsWith(":80")) return host.slice(0, -3);
  return host;
}

/** Whether a `Host` header names the loopback interface (used when no `Origin` was sent). */
export function isLoopbackHost(host) {
  const name = String(host ?? "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "127.0.0.1" || name === "::1" || name.startsWith("127.");
}

/** Whether a request originates from the loopback interface. */
export function isLoopbackRequest(req) {
  const address = req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? "";
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1" ||
    address.startsWith("127.")
  );
}

/** Normalize a base URL: strip trailing slashes and an accidental /v1 suffix. */
export function normalizeBaseUrl(value) {
  const trimmed = String(value ?? "").trim().replace(/\/+$/, "");
  return trimmed.replace(/\/v1$/, "");
}

/** Distinguishes concurrent writes from the same process. */
let atomicSeq = 0;

/**
 * Write a file so a reader never sees half of it.
 *
 * A plain `writeFile` leaves truncated JSON behind when a crash or a full disk interrupts it.
 * The read path copes by falling back to defaults, which is the right recovery and the wrong
 * outcome: a user's allowlist and their per-model overrides silently disappear. Writing beside
 * the target and renaming is atomic on one filesystem, so the file is either the old one or the
 * new one.
 *
 * The temporary name is unique per call, not per process: two panel actions can be in flight at
 * once, and a shared temporary name makes the second rename fail with ENOENT.
 * @param {string} path
 * @param {string} data
 * @param {{mode?: number}} [options]
 * @returns {Promise<void>}
 */
export async function writeFileAtomic(path, data, options = {}) {
  const temporary = `${path}.${process.pid}.${++atomicSeq}.tmp`;
  await writeFile(temporary, data, options);
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
