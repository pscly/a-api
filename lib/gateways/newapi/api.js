/**
 * New API HTTP client — the wire, and nothing else.
 *
 * This module knows the endpoints and the envelopes; it does **not** know how to stay logged in.
 * Refresh lives in `session.js` because it mutates stored state, and keeping a retry-after-refresh
 * loop here would make the client own a policy that belongs to the store.
 *
 * Two credentials, deliberately kept apart:
 *
 * - the **session** — New API's control plane (`/api/*`) takes `Authorization: Bearer <access
 *   token>`, a 15-minute JWT, with a 30-day refresh cookie beside it. Note this is *not* the
 *   `session=…` cookie + `New-Api-User` pair older builds used;
 * - the **API key** — an `sk-…` token that authenticates `/v1/*`.
 *
 * Mixing them fails: `/api/user/self` with `sk-…` answers 401, `/v1/models` with the JWT answers
 * 401 too. Measured on ai.svpai.net `v1.0.0-rc.52`.
 * @module dsh-api/gateways/newapi/api
 */
import { constants as cryptoConstants, createCipheriv, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { GatewayError, findSetCookie, isMaskedKey, originOf, requestJson, unwrap } from "../../util.js";

/** Cookie names the gateway sets beside the access token. */
export const REFRESH_COOKIE = "new_api_refresh";

/**
 * Encrypt a password the way the site's own login form does, for sites that enabled it.
 *
 * `password_login_encryption_enabled` is off by default and on for every site that cares about
 * plaintext in transit. The server decrypts RSA-OAEP/SHA-256 with no label; passwords longer than
 * the modulus allow travel in a `v2.` envelope whose AES-GCM key is wrapped by the same RSA key.
 * @param {string} password
 * @param {{kid: string, publicKey: string}} key
 * @returns {string}
 */
export function encryptPassword(password, key) {
  const plaintext = Buffer.from(password, "utf8");
  const pem = key.publicKey;
  const modulusBytes = pemModulusBytes(pem);
  const rsa = (buffer, label) => publicEncrypt(
    {
      key: pem,
      padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
      ...(label === undefined ? {} : { oaepLabel: Buffer.from(label, "utf8") }),
    },
    buffer,
  );

  // 66 bytes is the OAEP-SHA-256 overhead the server's decryptor enforces.
  if (modulusBytes === undefined || plaintext.length <= modulusBytes - 66) {
    return rsa(plaintext).toString("base64");
  }

  const secret = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, nonce);
  cipher.setAAD(Buffer.from(`password-v2:${key.kid}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const wrapped = rsa(secret, "password-v2");
  return ["v2", wrapped.toString("base64"), nonce.toString("base64"), ciphertext.toString("base64")].join(".");
}

/**
 * The RSA modulus length in bytes.
 *
 * This used to walk the DER by hand, and the walk was off by one field: it returned the BIT STRING
 * length (271 for a 2048-bit key) instead of the modulus (256). The consequence was quiet — a
 * password between 191 and 205 bytes went to `publicEncrypt` instead of the hybrid envelope and
 * threw `ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE`, so those users simply could not sign in.
 * @param {string} pem
 * @returns {number | undefined}
 */
function pemModulusBytes(pem) {
  try {
    const bits = createPublicKey(pem).asymmetricKeyDetails?.modulusLength;
    return typeof bits === "number" && bits > 0 ? Math.floor(bits / 8) : undefined;
  } catch {
    return undefined;
  }
}

export class NewApiApi {
  /**
   * @param {{apiBase: () => string, timeoutMs: () => number, fetchImpl?: any, logger?: any}} deps
   */
  constructor(deps) {
    this.deps = deps;
  }

  /** @returns {string} */
  base() {
    return String(this.deps.apiBase?.() ?? "").replace(/\/+$/, "");
  }

  /**
   * A password must not travel in the clear. Loopback is exempt: a local gateway is a test rig.
   * @throws {GatewayError} `insecure_transport`
   */
  assertSecurePassword() {
    let parsed;
    try {
      parsed = new URL(this.base());
    } catch {
      return;
    }
    if (parsed.protocol === "https:") return;
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") return;
    throw new GatewayError(
      "这个地址不是 HTTPS，密码不会以明文发送。把「站点地址」改成 https:// 开头的地址（本机地址除外）。",
      { code: "insecure_transport" },
    );
  }

  /**
   * One unauthenticated JSON call.
   * @param {string} path
   * @param {{method?: string, body?: any, headers?: Record<string,string>, signal?: AbortSignal}} [options]
   */
  async publicCall(path, options = {}) {
    const { payload } = await requestJson(`${this.base()}${path}`, {
      method: options.method ?? "GET",
      headers: options.headers,
      body: options.body,
      timeoutMs: this.deps.timeoutMs(),
      signal: options.signal,
      fetchImpl: this.deps.fetchImpl,
    });
    return payload;
  }

  /**
   * Ask the site to mail a reset link.
   *
   * New API does this over `GET /api/reset_password?email=…`, guarded by a critical rate limit and,
   * on deployments that enable it, Turnstile — which the plugin cannot solve, so a captcha answer
   * has to be translated into "go do this on the site's page".
   * @param {string} email
   * @param {AbortSignal} [signal]
   */
  async forgotPassword(email, signal) {
    this.assertSecurePassword();
    const payload = await this.publicCall(`/api/reset_password?email=${encodeURIComponent(email)}`, { signal });
    return payload ?? {};
  }

  /**
   * Consume the token from that mail.
   *
   * The stock handler takes `{email, token}` and mails a generated password; some builds accept a
   * chosen one as well. Sending `password` is therefore harmless on both and useful on one.
   * @param {{email: string, token: string, password?: string}} input
   * @param {AbortSignal} [signal]
   */
  async resetPassword(input, signal) {
    this.assertSecurePassword();
    const body = { email: input.email, token: input.token };
    if (typeof input.password === "string" && input.password !== "") body.password = input.password;
    const payload = await this.publicCall("/api/user/reset", { method: "POST", body, signal });
    return payload ?? {};
  }

  /**
   * One control-plane call with a bearer token.
   * @param {string} path
   * @param {{method?: string, body?: any, accessToken: string, signal?: AbortSignal, origin?: string}} options
   */
  async control(path, options) {
    const headers = {};
    if (typeof options.accessToken === "string" && options.accessToken !== "") {
      headers.Authorization = `Bearer ${options.accessToken}`;
    }
    // An empty token is only an error when the call needs one; sign-in itself is anonymous.
    if (typeof options.accessToken !== "string" || (options.accessToken === "" && options.allowAnonymous !== true)) {
      throw new GatewayError("登录状态已失效，需要重新登录。", { code: "re_auth_required", status: 401 });
    }
    // The refresh endpoint is guarded by an Origin check; a wrong Origin is a 403 rather than a
    // 401, so every control call that may touch a cookie carries the site's own origin.
    const origin = options.origin ?? this.#origin();
    if (origin !== undefined) headers.Origin = origin;
    const { payload, headers: responseHeaders } = await requestJson(`${this.base()}${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body,
      timeoutMs: this.deps.timeoutMs() * (options.upload === true ? 2 : 1),
      signal: options.signal,
      fetchImpl: this.deps.fetchImpl,
    });
    return { payload, headers: responseHeaders };
  }

  #origin() {
    return originOf(this.base());
  }

  /** Site configuration every panel wants: currency, quota factor, registration state. */
  async siteStatus(signal) {
    return unwrap(await this.publicCall("/api/status", { signal })) ?? {};
  }

  /**
   * The model price table. Public: it is what the site's own pricing page reads.
   *
   * The whole envelope is returned, because `group_ratio` and `usable_group` beside `data` decide
   * what a token is actually billed at, and a panel that shows prices without the ratio lies.
   */
  async pricing(signal) {
    return this.publicCall("/api/pricing", { signal });
  }

  /** @returns {Promise<{enabled: boolean, kid?: string, publicKey?: string}>} */
  async passwordEncryptionKey(signal) {
    try {
      const data = unwrap(await this.publicCall("/api/user/login/encryption-key", { signal })) ?? {};
      if (data?.enabled === true && typeof data.kid === "string" && typeof data.public_key === "string") {
        return { enabled: true, kid: data.kid, publicKey: data.public_key };
      }
      return { enabled: false };
    } catch {
      // A site without the endpoint simply does not encrypt.
      return { enabled: false };
    }
  }

  /**
   * Sign in.
   * @param {string} username
   * @param {string} password
   * @param {AbortSignal} [signal]
   */
  async login(username, password, signal) {
    this.assertSecurePassword();
    const encryption = await this.passwordEncryptionKey(signal);
    const body = encryption.enabled
      ? {
        username,
        password_encrypted: encryptPassword(password, { kid: encryption.kid, publicKey: encryption.publicKey }),
        encryption_key_id: encryption.kid,
      }
      : { username, password };

    const { payload, headers } = await this.control("/api/user/login", {
      method: "POST",
      body,
      accessToken: "",
      allowAnonymous: true,
      signal,
    });

    const data = unwrap(payload);
    if (data === undefined || data === null) {
      throw new GatewayError("登录被拒绝了。检查用户名和密码；如果账号被封禁，站点会拒绝所有登录。", {
        code: "login_rejected",
        status: 200,
      });
    }
    if (data?.require_verification === true) {
      throw new GatewayError(
        "这个账号要求额外验证（两步验证或安全验证），插件无法完成。关掉两步验证后再登录。",
        { code: "verification_required" },
      );
    }
    if (typeof data?.access_token !== "string" || data.access_token === "") {
      throw new GatewayError(
        "登录成功了，但站点没有返回访问令牌（可能是旧版本 New API）。这个插件需要 v1.0.0 之后的服务端。",
        { code: "no_access_token" },
      );
    }

    const refresh = findSetCookie(headers, REFRESH_COOKIE);
    if (refresh === undefined) {
      throw new GatewayError(
        "登录成功，但站点没有下发刷新 cookie。常见原因：反向代理吃掉了 Set-Cookie，或站点把 SESSION_COOKIE_SECURE 打开而你在用 http 访问。",
        { code: "no_refresh_cookie" },
      );
    }

    const sessionRecord = data.session ?? {};
    return {
      accessToken: data.access_token,
      accessExpiresAt: Number(data.access_expires_at) > 0
        ? Number(data.access_expires_at) * 1000
        : Date.now() + 14 * 60_000,
      refreshCookie: `${REFRESH_COOKIE}=${refresh.value}`,
      refreshExpiresAt: Number(sessionRecord.expires_at) > 0
        ? Number(sessionRecord.expires_at) * 1000
        : Date.now() + 29 * 24 * 3600_000,
      sid: typeof sessionRecord.sid === "string" ? sessionRecord.sid : undefined,
      user: data.user,
      username: String(data.user?.username ?? username),
      userId: Number(data.user?.id) || undefined,
      email: typeof data.user?.email === "string" && data.user.email !== "" ? data.user.email : undefined,
    };
  }

  /**
   * Exchange the refresh cookie for a new access token.
   *
   * A separate path from `control` because this is the one call whose credential is the
   * `new_api_refresh` cookie rather than a bearer token, and the site guards it with an Origin
   * check — a wrong Origin answers 403, which is a different fix from a stale token.
   * @param {{refreshCookie: string, sid?: string}} session
   * @param {AbortSignal} [signal]
   */
  async refresh(session, signal) {
    const origin = this.#origin();
    let response;
    try {
      response = await requestJson(`${this.base()}/api/user/auth/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: session.refreshCookie,
          ...(origin === undefined ? {} : { Origin: origin }),
          ...(session.sid === undefined ? {} : { "X-Auth-Session": session.sid }),
        },
        body: {},
        timeoutMs: this.deps.timeoutMs(),
        signal,
        fetchImpl: this.deps.fetchImpl,
      });
    } catch (error) {
      // 403 is the Origin fence, 401 means the cookie is dead. Both arrive as thrown errors from
      // the envelope reader, and both need their own sentence; anything else is a real failure.
      if (error instanceof GatewayError && error.status === 403) {
        throw new GatewayError(
          "站点拒绝了刷新请求（Origin 校验失败）。把插件里的站点地址改成站点对外公开的地址，别用内网 IP 或反代域名。",
          { code: "refresh_origin_rejected", status: 403, cause: error },
        );
      }
      if (error instanceof GatewayError && error.status === 401) {
        throw new GatewayError(
          "登录已过期（刷新 cookie 失效或被站点撤销）。打开 设置 → dsh-api 重新登录一次即可。",
          { code: "re_auth_required", status: 401, cause: error },
        );
      }
      throw error;
    }

    const { payload, headers } = response;
    const data = unwrap(payload);
    if (typeof data?.access_token !== "string" || data.access_token === "") {
      throw new GatewayError(
        "登录已过期（刷新 cookie 失效或被站点撤销）。打开 设置 → dsh-api 重新登录一次即可。",
        { code: "re_auth_required", status: 401 },
      );
    }
    const rotated = findSetCookie(headers, REFRESH_COOKIE);
    const record = data.session ?? {};
    return {
      accessToken: data.access_token,
      accessExpiresAt: Number(data.access_expires_at) > 0
        ? Number(data.access_expires_at) * 1000
        : Date.now() + 14 * 60_000,
      refreshCookie: rotated === undefined ? session.refreshCookie : `${REFRESH_COOKIE}=${rotated.value}`,
      refreshExpiresAt: Number(record.expires_at) > 0
        ? Number(record.expires_at) * 1000
        : sessionRefreshExpiry(session),
      sid: typeof record.sid === "string" ? record.sid : session.sid,
      // Absent fields are omitted rather than written as `undefined`: a refresh that does not echo
      // the user must not erase the stored one.
      ...(data.user === undefined ? {} : { user: data.user }),
      username: String(data.user?.username ?? session.username ?? ""),
      userId: Number(data.user?.id) || session.userId,
      ...(typeof data.user?.email === "string" && data.user.email !== ""
        ? { email: data.user.email }
        : (session.email === undefined ? {} : { email: session.email })),
    };
  }

  /** Revoke this login session (best effort: a stale token still logs out locally). */
  async logout(session, signal) {
    await requestJson(`${this.base()}/api/user/auth/logout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.accessToken}`,
        Cookie: session.refreshCookie,
        ...(session.sid === undefined ? {} : { "X-Auth-Session": session.sid }),
        ...(this.#origin() === undefined ? {} : { Origin: this.#origin() }),
      },
      body: {},
      timeoutMs: Math.min(10_000, this.deps.timeoutMs()),
      signal,
      fetchImpl: this.deps.fetchImpl,
    });
  }

  /** The account's own record: quota, used quota, request count. */
  async profile(session, signal) {
    const { payload } = await this.control("/api/user/self", { accessToken: session.accessToken, signal });
    return unwrap(payload);
  }

  /** Groups this account may mint tokens in, with their billing ratio. */
  async groups(session, signal) {
    const { payload } = await this.control("/api/user/self/groups", { accessToken: session.accessToken, signal });
    return unwrap(payload) ?? {};
  }

  /** Models the account itself may call, as ids. Cheaper than `/v1/models` and needs no key. */
  async userModels(session, signal) {
    const { payload } = await this.control("/api/user/models", { accessToken: session.accessToken, signal });
    const data = unwrap(payload);
    return Array.isArray(data) ? data.map(String) : [];
  }

  /** Tokens belonging to this account. **Keys come back masked** on v1.0.0. */
  async listKeys(session, signal) {
    const { payload } = await this.control("/api/token/?p=0&size=100", { accessToken: session.accessToken, signal });
    const data = unwrap(payload);
    const items = Array.isArray(data) ? data : data?.items ?? [];
    return items
      .filter((entry) => entry !== null && typeof entry === "object")
      .map((entry) => ({
      id: Number(entry.id),
      name: String(entry.name ?? ""),
      maskedKey: typeof entry.key === "string" ? entry.key : "",
      status: entry.status,
      groupId: entry.group ?? "",
      unlimited: entry.unlimited_quota === true,
      remainQuota: Number(entry.remain_quota) || 0,
      usedQuota: Number(entry.used_quota) || 0,
      modelLimitsEnabled: entry.model_limits_enabled === true,
      modelLimits: typeof entry.model_limits === "string" ? entry.model_limits : "",
      allowIps: typeof entry.allow_ips === "string" ? entry.allow_ips : "",
      crossedAt: Number(entry.accessed_time) || 0,
      createdAt: Number(entry.created_time) || 0,
    }))
      .filter((entry) => Number.isSafeInteger(entry.id) && entry.id > 0);
  }

  /**
   * The plaintext of one token.
   *
   * v1.0.0-rc.52 masks every listed key and exposes the plaintext only here, behind a
   * rate-limited POST. Reading the list and assuming `entry.key` was the token is exactly how
   * provisioning once stored `7XlB**********kg8B` and then failed every chat with 401.
   * @param {any} session @param {number} id
   */
  async revealKey(session, id, signal) {
    assertTokenId(id);
    const { payload } = await this.control(`/api/token/${id}/key`, {
      method: "POST",
      body: {},
      accessToken: session.accessToken,
      signal,
    });
    const data = unwrap(payload);
    const key = typeof data?.key === "string" ? data.key : "";
    if (key === "" || isMaskedKey(key)) {
      throw new GatewayError("站点没有返回可用的令牌明文，请到站点后台复制后手动粘贴。", { code: "key_not_returned" });
    }
    return key.startsWith("sk-") ? key : `sk-${key}`;
  }

  /**
   * Create a token, then read its plaintext back.
   *
   * `unlimited_quota` is on by default: the account quota is what limits spending, and a
   * token-level cap silently cuts a user off mid-month.
   */
  async createKey(session, { name, groupId, modelLimits } = {}, signal) {
    const knownIds = new Set((await this.listKeys(session, signal)).map((entry) => entry.id));
    const body = {
      name,
      remain_quota: 0,
      expired_time: -1,
      unlimited_quota: true,
      model_limits_enabled: Array.isArray(modelLimits) && modelLimits.length > 0,
      model_limits: Array.isArray(modelLimits) && modelLimits.length > 0 ? modelLimits.join(",") : "",
      allow_user_quota_query: true,
    };
    if (groupId !== undefined && groupId !== null && groupId !== "") body.group = String(groupId);

    const { payload } = await this.control("/api/token/", {
      method: "POST",
      body,
      accessToken: session.accessToken,
      signal,
    }).catch((error) => {
      // `readEnvelope` rejects `{success:false}` before this point, so the create failure arrives
      // as a thrown `rejected`; re-labelling it here keeps the code the panel switches on.
      throw error instanceof GatewayError && error.code === "rejected"
        ? new GatewayError(`创建令牌失败：${error.message}`, { code: "key_create_failed", cause: error })
        : error;
    });
    void payload;

    // The create endpoint answers `{success:true}` and nothing else, so the id has to be found in
    // the list. Two rules keep that lookup from grabbing the wrong token:
    //
    // - only an id that did not exist before this call counts, and
    // - among those, only one with the name just created (highest id wins; names are not unique).
    //
    // There is deliberately no `?? listed[0]` fallback: adopting an unrelated token and recording
    // its id as "managed" is what let 删除插件建的令牌 destroy a token the user made by hand.
    const after = await this.listKeys(session, signal);
    const candidates = after
      .filter((entry) => !knownIds.has(entry.id))
      .filter((entry) => name === undefined || entry.name === name);
    const created = candidates.sort((left, right) => right.id - left.id)[0];
    if (created === undefined) {
      throw new GatewayError(
        "令牌创建命令发出去了，但在列表里找不到它。刷新一下面板；如果站点上多了同名令牌，删掉多余的再试。",
        { code: "key_not_listed" },
      );
    }
    const key = await this.revealKey(session, created.id, signal);
    return { id: created.id, name: created.name || name, key, groupId: created.groupId };
  }

  /** @param {any} session @param {number} id */
  async deleteKey(session, id, signal) {
    assertTokenId(id);
    await this.control(`/api/token/${id}`, { method: "DELETE", accessToken: session.accessToken, signal });
  }

  /** Recharge-option catalogue and whether redemption is on. */
  async topupInfo(session, signal) {
    const { payload } = await this.control("/api/user/topup/info", { accessToken: session.accessToken, signal });
    return unwrap(payload) ?? {};
  }

  /** Redeem a code. The gateway answers `success:false` for a wrong or spent code. */
  async redeem(session, code, signal) {
    let payload;
    try {
      ({ payload } = await this.control("/api/user/topup", {
        method: "POST",
        body: { key: code },
        accessToken: session.accessToken,
        signal,
      }));
    } catch (error) {
      throw error instanceof GatewayError && error.code === "rejected"
        ? new GatewayError(error.message, { code: "redeem_failed", cause: error })
        : error;
    }
    const raw = unwrap(payload);
    // `Number(null)` and `Number("")` are both 0, and reporting "+0 额度" after a successful redeem
    // would be a lie; an absent number is the honest answer.
    const added = raw === null || raw === "" || typeof raw === "boolean" ? undefined : Number(raw);
    return { added: Number.isFinite(added) ? added : undefined };
  }

  /** The account's own request log, newest first. */
  async logs(session, { page = 0, pageSize = 20, type, startAt, endAt } = {}, signal) {
    const params = new URLSearchParams({ p: String(page), page_size: String(pageSize) });
    if (Number.isFinite(type)) params.set("type", String(Math.trunc(type)));
    if (Number.isFinite(startAt)) params.set("start_timestamp", String(Math.trunc(startAt)));
    if (Number.isFinite(endAt)) params.set("end_timestamp", String(Math.trunc(endAt)));
    const { payload } = await this.control(`/api/log/self?${params.toString()}`, {
      accessToken: session.accessToken,
      signal,
    });
    const data = unwrap(payload) ?? {};
    return {
      page: Number(data.page) || 1,
      pageSize: Number(data.page_size) || pageSize,
      total: Number(data.total) || 0,
      items: Array.isArray(data.items) ? data.items : [],
    };
  }

  /** Daily quota consumption, for the usage strip. */
  async quotaDates(session, { days = 14 } = {}, signal) {
    const span = Number.isFinite(days) ? Math.min(365, Math.max(1, Math.trunc(days))) : 14;
    const end = Math.floor(Date.now() / 1000);
    const start = end - span * 86400;
    const params = new URLSearchParams({ start_timestamp: String(start), end_timestamp: String(end) });
    const { payload } = await this.control(`/api/data/self?${params.toString()}`, {
      accessToken: session.accessToken,
      signal,
    });
    const data = unwrap(payload);
    return Array.isArray(data) ? data : [];
  }

  /** The account's invitation code, for the panel's "邀请" line. */
  async affCode(session, signal) {
    try {
      const { payload } = await this.control("/api/user/aff", { accessToken: session.accessToken, signal });
      const data = unwrap(payload);
      return typeof data === "string" && data !== "" ? data : undefined;
    } catch {
      return undefined;
    }
  }

  /** `/v1/models` — plain OpenAI, and the API key is the credential here. */
  async gatewayModels(apiKey, signal, baseUrl) {
    const root = baseUrl ? String(baseUrl).replace(/\/+$/, "") : this.base();
    const { payload } = await requestJson(`${root}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs: this.deps.timeoutMs(),
      signal,
      fetchImpl: this.deps.fetchImpl,
    });
    return payload;
  }
}

/**
 * Refuse a token id that cannot be a real one before it is interpolated into a URL path.
 * @param {unknown} id
 */
function assertTokenId(id) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) {
    throw new GatewayError("令牌 id 不合法。", { code: "invalid_token_id" });
  }
}

/** @param {{refreshExpiresAt?: number}} session */
function sessionRefreshExpiry(session) {
  return Number(session.refreshExpiresAt) > 0 ? Number(session.refreshExpiresAt) : Date.now() + 29 * 24 * 3600_000;
}
