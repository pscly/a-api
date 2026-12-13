/**
 * A New API server and a DSH host, both fake, for the tests.
 *
 * The fake server answers the *real* shapes measured on ai.svpai.net `v1.0.0-rc.52`:
 *
 * - login returns a 15-minute bearer token plus a `new_api_refresh` cookie;
 * - `/api/token/` lists **masked** keys, and plaintext comes only from `POST /api/token/:id/key`;
 * - a business failure is HTTP **200** with `success:false`;
 * - `/api/token/` (create) answers `{success:true}` and nothing else;
 * - `/v1/models` is plain OpenAI.
 *
 * Fidelity matters more than convenience here: three of the bugs this suite exists to catch were
 * "the code assumed the convenient shape and the real server does not have it".
 * @module dsh-api/test/fake-world
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOUR = 3600_000;

/** The model table the fake site serves. Deliberately mixed: cheap, expensive, per-call, image-only. */
const MODELS = [
  { id: "cheap-chat", ratio: 0.5, completion: 4, cache: 0.1, tags: "对话,工具,128K", endpoints: ["openai"] },
  { id: "reasoner", ratio: 2, completion: 3, cache: 0.05, tags: "对话,思考,工具,1M", endpoints: ["openai"] },
  { id: "seer", ratio: 4, completion: 5, cache: 0.1, tags: "对话,识图,多模态,1M", endpoints: ["openai"] },
  { id: "half-m", ratio: 1, completion: 2, cache: 0.2, tags: "对话,500K", endpoints: ["openai"] },
  { id: "untagged", ratio: 3, completion: 1, cache: 0, tags: "", endpoints: ["openai"] },
  { id: "painter", price: 0.9, quotaType: 1, tags: "绘画", endpoints: ["openai"] },
  { id: "native-only", ratio: 5, completion: 5, tags: "对话", endpoints: ["anthropic"] },
];

/** @param {number} seconds */
const nowSeconds = () => Math.floor(Date.now() / 1000);

export class FakeGateway {
  /**
   * @param {object} [options]
   * @param {string} [options.username]
   * @param {string} [options.password]
   * @param {number} [options.quota]
   * @param {boolean} [options.pricingDisabled] make `/api/pricing` 404
   * @param {boolean} [options.requireOrigin] reject a refresh without the site's own Origin
   * @param {number} [options.accessTokenTtlMs] set short to force a refresh
   */
  constructor(options = {}) {
    this.username = options.username ?? "user@example.com";
    this.password = options.password ?? "secret";
    this.quota = options.quota ?? 5_000_000;
    this.usedQuota = 42_000;
    this.requestCount = 7;
    this.pricingDisabled = options.pricingDisabled === true;
    /** When set, a created token's name is rewritten server-side (a real build trims/limits it). */
    this.rewriteTokenName = options.rewriteTokenName;
    this.requireOrigin = options.requireOrigin !== false;
    this.accessTokenTtlMs = options.accessTokenTtlMs ?? 15 * 60_000;

    /** @type {Array<{id: number, name: string, key: string, group: string, status: number}>} */
    this.tokens = [];
    this.nextTokenId = 1;
    this.refreshSerial = 1;
    /** Current refresh cookie value, rotated on every refresh. */
    this.refreshToken = this._mintRefresh();
    /** Every request the fake saw, for assertions about what the plugin actually sent. */
    this.calls = [];
    /** One live reset token per address, exactly like a one-time link. */
    this.resetTokens = new Map();
    /** Whether the last reset took the "mail a generated password" branch. */
    this.resetEmailed = false;
    /** Set to a status code to make the next `/v1/*` answer fail. */
    this.nextInferenceFailure = undefined;
    /** Set to force the next control call to answer 401 once. */
    this.expireAccessOnce = false;
    this.accessToken = this._mintAccess(Date.now() + this.accessTokenTtlMs);
    this.delayMs = 0;
    /** Cookies to attach to the next response, reset by every `_respond`. */
    this._pendingCookies = [];
    this.fetch = this.fetch.bind(this);
  }

  // ------------------------------------------------------------- internals

  _mintRefresh() {
    return `refresh-${this.refreshSerial++}-${Math.random().toString(36).slice(2, 10)}`;
  }

  _mintAccess(expiresAt) {
    const payload = Buffer.from(JSON.stringify({
      sub: "7",
      sid: `sid-${this.refreshSerial}`,
      exp: Math.floor(expiresAt / 1000),
    })).toString("base64url");
    return `header.${payload}.signature`;
  }

  /** Force the access token to look expired, so the next control call must refresh. */
  expireAccess() {
    this.accessToken = this._mintAccess(Date.now() - 1000);
  }

  /** @param {string} path */
  _callsTo(path) {
    return this.calls.filter((call) => call.path === path);
  }

  /** @param {string} path */
  callCount(path) {
    return this._callsTo(path).length;
  }

  /** The last request to one path, for header assertions. */
  lastCall(path) {
    const all = this._callsTo(path);
    return all[all.length - 1];
  }

  // ---------------------------------------------------------------- server

  /** @param {string} rawUrl @param {any} init */
  async fetch(rawUrl, init = {}) {
    const url = new URL(String(rawUrl));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = {};
    const rawHeaders = init.headers ?? {};
    for (const [key, value] of Object.entries(rawHeaders)) headers[key.toLowerCase()] = String(value);

    let body;
    if (typeof init.body === "string" && init.body !== "") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }

    this.calls.push({ path: url.pathname, method, headers, body, at: Date.now() });
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));

    const bearer = /^Bearer\s+(.+)$/i.exec(headers.authorization ?? "")?.[1];
    const route = `${method} ${url.pathname}`;

    if (url.pathname === "/api/status") return this._json(this._status());
    if (url.pathname === "/api/pricing") {
      if (this.pricingDisabled) return this._json({ success: false, message: "not found" }, 404);
      return this._json(this._pricing());
    }
    if (route === "POST /api/user/login") return this._login(body);
    if (route === "POST /api/user/auth/refresh") return this._refresh(headers);
    if (route === "POST /api/user/auth/logout") return this._json({ success: true, data: {} });
    if (url.pathname === "/api/user/login/encryption-key") {
      return this._json({ success: true, data: { enabled: false } });
    }

    if (url.pathname.startsWith("/v1/")) return this._inference(url.pathname, bearer);

    // Password recovery, in the shape the real site answers: the send call is anonymous and always
    // says success, the consume call needs both the address and the token.
    if (url.pathname === "/api/reset_password" && method === "GET") {
      const email = String(url.searchParams.get("email") ?? "").toLowerCase();
      if (email !== "") this.resetTokens.set(email, "tok-" + email.length);
      return this._json({ success: true, message: "" });
    }
    if (url.pathname === "/api/user/reset" && method === "POST") {
      const email = String(body?.email ?? "").toLowerCase();
      const expected = this.resetTokens.get(email);
      if (expected === undefined || expected !== body?.token) {
        return this._json({ success: false, message: "Password reset link is invalid or has expired" });
      }
      // One account on this fake, named by `username`; a real deployment looks it up by address.
      if (email === String(this.username).toLowerCase() && typeof body?.password === "string" && body.password !== "") {
        this.password = body.password;
      }
      // A real deployment mails a generated password when none was supplied; the fake records that
      // it took the branch instead of inventing a mailbox.
      this.resetEmailed = body?.password === undefined || body?.password === "";
      this.resetTokens.delete(email);
      return this._json({ success: true, message: "" });
    }

    // Everything below is the control plane and needs a live bearer token.
    const authorized = this._checkBearer(bearer);
    if (authorized !== undefined) return authorized;

    if (url.pathname === "/api/user/self") return this._json({ success: true, data: this._self() });
    if (url.pathname === "/api/user/self/groups") {
      return this._json({ success: true, data: { default: { desc: "Default", ratio: 1 }, vip: { desc: "VIP", ratio: 1.5 } } });
    }
    if (url.pathname === "/api/user/models") {
      return this._json({ success: true, data: MODELS.map((model) => model.id) });
    }
    if (url.pathname === "/api/user/aff") return this._json({ success: true, data: "AFF123" });
    if (url.pathname === "/api/user/topup/info") {
      return this._json({
        success: true,
        data: {
          amount_options: [1, 10, 50],
          enable_redemption: true,
          min_topup: 1,
          pay_methods: [{ name: "微信支付", type: "wxpay" }],
        },
      });
    }
    if (route === "POST /api/user/topup") {
      if (body?.key === "GOOD-CODE") {
        this.quota += 1_000_000;
        return this._json({ success: true, data: 1_000_000 });
      }
      return this._json({ success: false, message: "Redemption failed, please try again later" });
    }
    if (url.pathname === "/api/token/" && method === "GET") {
      return this._json({ success: true, data: { page: 1, page_size: 100, total: this.tokens.length, items: this.tokens.map((token) => this._tokenRow(token)) } });
    }
    if (url.pathname === "/api/token/" && method === "POST") return this._createToken(body);
    if (/^\/api\/token\/\d+\/key$/.test(url.pathname) && method === "POST") {
      const id = Number(url.pathname.split("/")[3]);
      const token = this.tokens.find((entry) => entry.id === id);
      if (token === undefined) return this._json({ success: false, message: "not found" });
      return this._json({ success: true, data: { key: token.key } });
    }
    if (/^\/api\/token\/\d+$/.test(url.pathname) && method === "DELETE") {
      const id = Number(url.pathname.split("/")[3]);
      this.tokens = this.tokens.filter((entry) => entry.id !== id);
      return this._json({ success: true, data: {} });
    }
    if (url.pathname === "/api/log/self") {
      return this._json({
        success: true,
        data: {
          page: 1,
          page_size: 30,
          total: 2,
          items: [
            { id: 1, created_at: nowSeconds() - 300, model_name: "cheap-chat", prompt_tokens: 100, completion_tokens: 20, quota: 900, type: 2 },
            { id: 2, created_at: nowSeconds() - 900, model_name: "reasoner", prompt_tokens: 50, completion_tokens: 0, quota: 100, type: 5 },
          ],
        },
      });
    }
    if (url.pathname === "/api/data/self") {
      return this._json({
        success: true,
        data: [
          { created_at: nowSeconds() - 7200, quota: 400 },
          { created_at: nowSeconds() - 3600, quota: 600 },
          { created_at: nowSeconds() - 60, quota: 200 },
        ],
      });
    }

    return this._json({ success: false, message: `no such route: ${route}` }, 404);
  }

  _json(payload, status = 200) {
    const text = JSON.stringify(payload);
    const headers = new Map([["content-type", "application/json"]]);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : String(status),
      headers: {
        get: (name) => headers.get(String(name).toLowerCase()) ?? null,
        getSetCookie: () => (this._pendingCookies ?? []),
      },
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  }

  _respond(payload, { status = 200, cookies = [] } = {}) {
    this._pendingCookies = cookies;
    const text = JSON.stringify(payload);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : String(status),
      headers: {
        get: (name) => (String(name).toLowerCase() === "content-type" ? "application/json" : null),
        getSetCookie: () => cookies,
      },
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  }

  _login(body) {
    const identifier = String(body?.username ?? "");
    const password = String(body?.password ?? "");
    if (identifier !== this.username && identifier !== "user") {
      return this._respond({ success: false, message: "Username or password is incorrect, or user has been banned" });
    }
    if (password !== this.password) {
      return this._respond({ success: false, message: "Username or password is incorrect, or user has been banned" });
    }
    if (body?.password_encrypted !== undefined) {
      // The fake does not decrypt; it only records that the field arrived instead of the password.
      this.calls.push({ path: "/api/user/login", method: "POST", headers: {}, body: { encrypted: true }, at: Date.now() });
    }
    this.accessToken = this._mintAccess(Date.now() + this.accessTokenTtlMs);
    const withCookie = this._respond({
      success: true,
      message: "",
      data: {
        access_token: this.accessToken,
        token_type: "Bearer",
        access_expires_at: nowSeconds() + Math.round(this.accessTokenTtlMs / 1000),
        session: { sid: `sid-${this.refreshSerial}`, expires_at: nowSeconds() + 30 * 24 * 3600 },
        user: this._self(),
      },
    }, {
      cookies: [
        `new_api_refresh=${this.refreshToken}; Path=/api/user/auth; HttpOnly; Secure; SameSite=Strict`,
        "new_api_has_session=1; Path=/; Secure; SameSite=Strict",
      ],
    });
    return withCookie;
  }

  _refresh(headers) {
    if (this.requireOrigin && headers.origin !== "https://relay.example.com") {
      return this._respond({ success: false, code: "AUTH_ORIGIN_FORBIDDEN", message: "request origin is not allowed" }, { status: 403 });
    }
    const cookie = headers.cookie ?? "";
    if (!cookie.includes(`new_api_refresh=${this.refreshToken}`)) {
      return this._respond({ success: false, code: "AUTH_UNAUTHORIZED", message: "Unauthorized" }, { status: 401 });
    }
    this.refreshToken = this._mintRefresh();
    this.accessToken = this._mintAccess(Date.now() + this.accessTokenTtlMs);
    return this._respond({
      success: true,
      message: "",
      data: {
        access_token: this.accessToken,
        access_expires_at: nowSeconds() + Math.round(this.accessTokenTtlMs / 1000),
        session: { sid: `sid-${this.refreshSerial}`, expires_at: nowSeconds() + 30 * 24 * 3600 },
        user: this._self(),
      },
    }, { cookies: [`new_api_refresh=${this.refreshToken}; Path=/api/user/auth; HttpOnly; Secure; SameSite=Strict`] });
  }

  /** @param {string | undefined} bearer */
  _checkBearer(bearer) {
    if (this.expireAccessOnce) {
      this.expireAccessOnce = false;
      return this._respond({ success: false, code: "AUTH_UNAUTHORIZED", message: "Unauthorized, invalid access token" }, { status: 401 });
    }
    if (typeof bearer !== "string" || bearer === "") {
      return this._respond({ success: false, code: "AUTH_UNAUTHORIZED", message: "Unauthorized, invalid access token" }, { status: 401 });
    }
    if (bearer !== this.accessToken) {
      return this._respond({ success: false, code: "AUTH_UNAUTHORIZED", message: "Unauthorized, invalid access token" }, { status: 401 });
    }
    // An `sk-…` key on the control plane is the mistake this fake must reproduce.
    if (bearer.startsWith("sk-")) {
      return this._respond({ success: false, code: "AUTH_UNAUTHORIZED", message: "Unauthorized, invalid access token" }, { status: 401 });
    }
    return undefined;
  }

  _self() {
    return {
      id: 7,
      username: "user",
      display_name: "User",
      email: this.username,
      group: "default",
      quota: this.quota,
      used_quota: this.usedQuota,
      request_count: this.requestCount,
      role: 1,
      status: 1,
      aff_code: "AFF123",
    };
  }

  _status() {
    return {
      success: true,
      data: {
        system_name: "Relay Example",
        version: "v1.0.0-rc.52",
        quota_per_unit: 500000,
        quota_display_type: "CNY",
        display_in_currency: true,
        usd_exchange_rate: 1,
        custom_currency_symbol: "¤",
        custom_currency_exchange_rate: 1,
        price: 0.5,
        register_enabled: true,
        docs_link: "https://relay.example.com/pricing",
      },
    };
  }

  _pricing() {
    return {
      success: true,
      data: MODELS.map((model) => ({
        model_name: model.id,
        description: `${model.id} 的说明`,
        tags: model.tags,
        model_ratio: model.ratio ?? 0,
        model_price: model.price ?? 0,
        completion_ratio: model.completion ?? 0,
        cache_ratio: model.cache ?? 0,
        quota_type: model.quotaType ?? 0,
        enable_groups: ["default"],
        supported_endpoint_types: model.endpoints,
      })),
      group_ratio: { default: 1, vip: 1.5 },
      usable_group: { default: "Default", vip: "VIP" },
      vendors: [{ id: 1, name: "Anthropic" }],
      model_order: { requests: MODELS.map((model) => model.id) },
    };
  }

  /** Masked exactly the way the real server masks: head 4, ten stars, tail 4. */
  _mask(key) {
    if (key.length <= 8) return `${key.slice(0, 2)}****${key.slice(-2)}`;
    return `${key.slice(0, 4)}**********${key.slice(-4)}`;
  }

  _tokenRow(token) {
    return {
      id: token.id,
      name: token.name,
      // The trap: the list never carries the plaintext on v1.0.0.
      key: this._mask(token.key),
      status: token.status,
      group: token.group,
      unlimited_quota: true,
      remain_quota: 0,
      used_quota: 0,
      model_limits_enabled: false,
      model_limits: "",
      allow_ips: "",
      created_time: nowSeconds(),
      accessed_time: nowSeconds(),
    };
  }

  _createToken(body) {
    const name = String(body?.name ?? "");
    if (name.length > 50) return this._json({ success: false, message: "Token name is too long" });
    if (this.tokens.length >= 30) {
      return this._json({ success: false, message: "Maximum number of tokens reached (30)" });
    }
    const token = {
      id: this.nextTokenId++,
      name: typeof this.rewriteTokenName === "function" ? this.rewriteTokenName(name) : name,
      // 48 random-looking characters, the real length of a v1.0.0 key.
      key: Array.from({ length: 48 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join(""),
      group: String(body?.group ?? ""),
      status: 1,
    };
    this.tokens.push(token);
    // Deliberately `{success:true}` only: the real endpoint does not return the key.
    return this._json({ success: true, message: "" });
  }

  /** @param {string} path @param {string | undefined} bearer */
  _inference(path, bearer) {
    if (this.nextInferenceFailure !== undefined) {
      const failure = this.nextInferenceFailure;
      this.nextInferenceFailure = undefined;
      if (failure === "quota") {
        return this._respond({ error: { message: "Insufficient user quota, remaining quota: ¥0.000000", type: "new_api_error" } }, { status: 403 });
      }
      if (failure === "model") {
        return this._respond({ error: { code: "model_not_found", message: "Model missing-model is not configured for any group available to this request" } }, { status: 404 });
      }
      return this._respond({ error: { message: "upstream is gone" } }, { status: failure });
    }

    const key = (bearer ?? "").replace(/^sk-/, "");
    const known = this.tokens.find((token) => token.key === key);
    if (known === undefined) {
      return this._respond({ error: { message: "Invalid token", type: "new_api_error" } }, { status: 401 });
    }
    if (path === "/v1/models") {
      return this._respond({
        object: "list",
        data: MODELS.map((model) => ({
          id: model.id,
          object: "model",
          created: 1_700_000_000,
          owned_by: "system",
          supported_endpoint_types: model.endpoints,
        })),
      });
    }
    return this._respond({ id: "chatcmpl-fake", choices: [{ message: { content: "ok" } }] });
  }
}

/**
 * An in-memory stand-in for the host's credential service.
 *
 * The real one validates losslessly with `isJsonValue`, which rejects a key whose value is
 * `undefined`; reproducing that here is what keeps the session store honest about stripping them.
 */
export class FakeCredentials {
  constructor() {
    /** @type {Map<string, any>} */
    this.records = new Map();
    /** @type {Map<string, string>} */
    this.values = new Map();
  }

  async readRecord(key) {
    return this.records.get(key);
  }

  async modifyRecord(key, mutate) {
    const next = await mutate(this.records.get(key));
    assertJsonValue(next, `record ${key}`);
    this.records.set(key, next);
    return next;
  }

  async deleteRecord(key) {
    this.records.delete(key);
  }

  async resolve(ref) {
    const value = this.values.get(ref);
    return value === undefined ? undefined : { value };
  }

  async set(ref, value) {
    this.values.set(ref, value);
  }

  async unset(ref) {
    this.values.delete(ref);
  }
}

/**
 * The same lossless-JSON rule the host applies: no nested `undefined`, no functions, no cycles.
 * @param {unknown} value @param {string} path
 */
export function assertJsonValue(value, path = "value", seen = new Set()) {
  if (value === null) return;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return;
  if (kind === "number") {
    if (!Number.isFinite(value)) throw new Error(`${path} holds a non-finite number, which JSON cannot represent`);
    return;
  }
  if (kind !== "object") throw new Error(`${path} holds a ${kind}, which JSON cannot represent`);
  if (seen.has(value)) throw new Error(`${path} is circular`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) assertJsonValue(entry, `${path}[${index}]`, seen);
  } else {
    for (const [key, entry] of Object.entries(value)) assertJsonValue(entry, `${path}.${key}`, seen);
  }
  seen.delete(value);
}

/** A temporary directory that cleans itself up. */
export async function tempHome() {
  const dir = await mkdtemp(join(tmpdir(), "dshapi-test-"));
  return {
    dir,
    path: (name) => join(dir, name),
    read: (name) => readFile(join(dir, name), "utf8"),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

/** A host context good enough for `apply()`: services by name, effects tracked for disposal. */
export function fakeHost({ credentials, extra = {} } = {}) {
  const services = new Map([["credentials", credentials]]);
  for (const [name, value] of Object.entries(extra)) services.set(name, value);
  const effects = [];
  const warnings = [];
  const infos = [];

  const ctx = {
    logger: {
      info: (line) => infos.push(String(line)),
      warn: (line) => warnings.push(String(line)),
    },
    get(name) {
      if (!services.has(name)) throw new Error(`service ${name} is not available`);
      return services.get(name);
    },
    effect(run) {
      const dispose = run();
      effects.push(dispose);
      return dispose;
    },
    inject(names, run) {
      const available = names.every((name) => services.has(name));
      if (available) run(makeSubContext(names));
      return () => {};
    },
  };

  function makeSubContext(names) {
    const sub = {
      ...ctx,
      get: (name) => (names.includes(name) ? services.get(name) : ctx.get(name)),
      effect: ctx.effect,
      inject: ctx.inject,
    };
    for (const name of names) sub[name] = services.get(name);
    return sub;
  }

  return {
    ctx,
    services,
    effects,
    warnings,
    infos,
    dispose() {
      for (const effect of effects.splice(0)) {
        if (typeof effect === "function") effect();
      }
    },
  };
}

export const SITE = "https://relay.example.com";
export { MODELS as FAKE_MODELS };
