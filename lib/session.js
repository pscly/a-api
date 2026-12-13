/**
 * Durable login session and API key, stored in the host's credential store.
 *
 * The interesting part is not persistence, it is time: New API's control plane takes a **15-minute**
 * access token with a 30-day refresh cookie beside it. A plugin that stores the token and forgets
 * about it works for a quarter of an hour and then reports "未登录" forever, which is exactly what
 * a naive port does. `control()` here refreshes ahead of expiry and retries once on 401, so every
 * caller above this layer can treat the session as always valid.
 *
 * The session is stored as an opaque `grant` payload; only the gateway module interprets it.
 * @module dsh-api/session
 */
import { ACCESS_TOKEN_LEAD_MS } from "./constants.js";
import { GatewayError } from "./util.js";

/**
 * A credential key must be exactly `<scope>/<id>`, each segment matching `/^[a-z][a-z0-9-]*$/`.
 * A second slash makes the host refuse the whole document at boot, so the profile goes inside
 * the scope half rather than adding a segment.
 * @param {string} scope @param {string} id @param {string} [profile]
 */
function recordKey(scope, id, profile) {
  const safe = typeof profile === "string"
    ? profile.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "")
    : "";
  return `${safe === "" ? scope : `${scope}-${safe}`}/${id}`;
}

/**
 * One sentence for one situation. It said "已过期" in three places and "已失效" in two, with the next
 * step present in only one of them, so the same state read like distinct problems.
 */
const RE_AUTH_MESSAGE = "登录已过期，重新登录一次即可（设置 → AI 网关）。";

export class SessionStore {
  /**
   * @param {object} deps
   * @param {() => any} deps.credentials
   * @param {() => string} deps.apiKeyEnv
   * @param {() => string} [deps.legacyKeyEnv]
   * @param {() => string} [deps.profile]
   * @param {any} deps.api the gateway client, for refresh and key adoption
   * @param {() => string} [deps.keyName]
   * @param {any} [deps.logger]
   * @param {string} deps.scope credential scope, e.g. `llm-dshapi`
   * @param {string} deps.id credential id, e.g. `session`
   */
  constructor(deps) {
    this.deps = deps;
    this.cached = undefined;
    this.adopting = undefined;
    this.refreshing = undefined;
    /**
     * Which token the last successful `#adopt()` used: `{ id, name }`. The panel reports it when a
     * rebuild happens (e.g. after the plugin's own token was deleted) so the switch is visible
     * rather than silent.
     * @type {{ id: number | undefined, name: string } | undefined}
     */
    this.lastAdoption = undefined;
    /**
     * Bumped by `clear()`. Anything that was awaiting the network when the user logged out compares
     * against it before writing state back, so a slow refresh cannot resurrect a signed-out
     * session or re-store the key that logout just deleted.
     */
    this.epoch = 0;
  }

  /** @returns {Promise<any | undefined>} */
  async read() {
    if (this.cached !== undefined) return this.cached;
    const credentials = this.deps.credentials();
    if (credentials === undefined) return undefined;

    const profile = this.deps.profile?.();
    const key = recordKey(this.deps.scope, this.deps.id, profile);
    const record = await credentials.readRecord(key);
    let payload = record?.kind === "grant" ? record.payload : undefined;

    // A session written before per-profile scoping lives under the shared key. Read it once and
    // copy it forward; leave the original, another profile may still be migrating from it.
    if ((!payload || typeof payload !== "object") && profile !== undefined) {
      const legacy = await credentials.readRecord(recordKey(this.deps.scope, this.deps.id));
      const carried = legacy?.kind === "grant" ? legacy.payload : undefined;
      if (carried !== undefined && typeof carried === "object") {
        payload = carried;
        try {
          await credentials.modifyRecord(key, async () => ({ kind: "grant", payload: carried }));
        } catch {
          // Keep going with what was read.
        }
      }
    }

    if (!payload || typeof payload !== "object") return undefined;
    this.cached = payload;
    return this.cached;
  }

  /**
   * Round-trip a session through JSON before storing it.
   *
   * The host's credential store validates losslessly with `isJsonValue`, which **rejects a key
   * whose value is `undefined`** — and a login answer naturally carries `sid: undefined`,
   * `email: undefined`. Writing the object as-is fails with
   * `payload holds a value JSON cannot represent`, which reads like a storage bug rather than the
   * one-line fix it is.
   * @param {any} value
   */
  #jsonSafe(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /** @param {any} session */
  async write(session) {
    const credentials = this.deps.credentials();
    if (credentials === undefined) {
      throw new GatewayError("当前运行环境没有凭据服务，无法保存登录状态", { code: "no_credentials_service" });
    }
    const next = {
      ...session,
      // A session without an expiry is treated as already old, so the next call refreshes it
      // rather than trusting a token whose lifetime is unknown.
      accessExpiresAt: Number(session.accessExpiresAt) || 0,
      refreshExpiresAt: Number(session.refreshExpiresAt) || 0,
    };
    for (const key of Object.keys(next)) {
      if (next[key] === undefined) delete next[key];
    }
    const payload = this.#jsonSafe(next);
    await this.#credentialCall(() => credentials.modifyRecord(this.#key(), async () => ({ kind: "grant", payload })));
    this.cached = payload;
  }

  /** Patch a few fields of the stored session without replacing the rest. */
  async patch(fields) {
    const current = await this.read();
    if (current === undefined) return undefined;
    const next = { ...current, ...fields };
    await this.write(next);
    return next;
  }

  async clear() {
    this.epoch += 1;
    this.cached = undefined;
    this.adopting = undefined;
    this.refreshing = undefined;
    const credentials = this.deps.credentials();
    if (credentials === undefined) return;
    await credentials.deleteRecord(this.#key());
    await this.clearApiKey();
  }

  /**
   * Forget the API key but keep the login.
   *
   * Used when the plugin deletes the token it created: leaving the deleted `sk-…` in the credential
   * store means the panel still reports `hasKey: true` and every message fails 401 against a token
   * that no longer exists.
   */
  async clearApiKey() {
    const credentials = this.deps.credentials();
    this.adopting = undefined;
    if (credentials === undefined) return;
    try {
      await credentials.unset(this.deps.apiKeyEnv());
    } catch {
      // A missing reference is not a failure worth surfacing.
    }
  }

  #key() {
    return recordKey(this.deps.scope, this.deps.id, this.deps.profile?.());
  }

  /**
   * A session whose access token is valid for at least `ACCESS_TOKEN_LEAD_MS` longer.
   *
   * Serialised: a panel that fires five calls on load must not start five refresh requests, and
   * the gateway rotates the refresh cookie on every one — five parallel refreshes means four of
   * them store a cookie that has already been superseded.
   * @param {AbortSignal} [signal]
   * @returns {Promise<any | undefined>}
   */
  async usable(signal) {
    const session = await this.read();
    if (session === undefined) return undefined;
    // An empty token means a previous refresh failed and marked the session dead. Sending it would
    // earn a 401 that then triggers another refresh attempt on the same dead cookie.
    if (typeof session.accessToken !== "string" || session.accessToken === "") {
      throw new GatewayError(RE_AUTH_MESSAGE, { code: "re_auth_required", status: 401 });
    }

    const fresh = Number(session.accessExpiresAt) - Date.now() > ACCESS_TOKEN_LEAD_MS;
    if (fresh) return session;
    if (typeof session.refreshCookie !== "string" || session.refreshCookie === "") {
      // A session with no refresh cookie cannot be renewed; report it as requiring sign-in
      // instead of sending a token that is about to expire.
      if (Number(session.accessExpiresAt) > Date.now()) return session;
      throw new GatewayError(RE_AUTH_MESSAGE, { code: "re_auth_required", status: 401 });
    }
    if (this.refreshing === undefined) {
      this.refreshing = this.#refresh(session, signal).finally(() => {
        this.refreshing = undefined;
      });
    }
    return this.refreshing;
  }

  /**
   * Run one credential-store call, translating the failures users actually hit.
   *
   * The host's credential service answers with English technical sentences — most often a DSH_HOME
   * whose permissions are too wide (`… is readable beyond its owner (mode 777)`), which happens after
   * copying a home directory or running as another user. Passing that through leaves the user with an
   * English sentence and no idea that one `chmod 600` fixes it.
   * @template T
   * @param {() => Promise<T>} run
   * @returns {Promise<T>}
   */
  async #credentialCall(run) {
    try {
      return await run();
    } catch (error) {
      const said = String(error instanceof Error ? error.message : error);
      if (/readable beyond its owner|ownership|EACCES|permission denied/i.test(said)) {
        throw new GatewayError(
          `DSH 的凭据文件权限不对，插件存不了登录状态。在运行 DSH 的那台机器上执行 chmod 600 修一下：${said}`,
          { code: "credentials_permission", cause: error },
        );
      }
      throw new GatewayError(`凭据服务出错了，登录状态没能保存：${said}`, {
        code: "credentials_failed",
        cause: error,
      });
    }
  }

  /** @param {any} session @param {AbortSignal} [signal] */
  async #refresh(session, signal) {
    const epoch = this.epoch;
    try {
      const renewed = await this.deps.api.refresh(session, signal);
      const merged = { ...session, ...renewed };
      // Signed out while the request was in flight: discard the answer rather than write it back.
      if (epoch !== this.epoch) {
        throw new GatewayError("已退出登录。", { code: "re_auth_required", status: 401 });
      }
      await this.write(merged);
      this.deps.onRefresh?.(merged);
      this.deps.logger?.info?.("[dshapi] 访问令牌已续期");
      return merged;
    } catch (error) {
      if (error instanceof GatewayError && error.code === "re_auth_required") {
        // The refresh cookie is dead. Keep the record so the panel can say "登录已过期" instead of
        // showing the sign-in form as if nothing had ever happened, and let the user decide.
        if (epoch === this.epoch) {
          this.cached = { ...session, accessToken: "", accessExpiresAt: 0 };
          await this.write(this.cached).catch(() => {});
        }
        throw new GatewayError(
          RE_AUTH_MESSAGE,
          { code: "re_auth_required", status: 401, cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * One control-plane call, with the bearer token and one retry after a refresh.
   *
   * The retry is unconditional on `401` and happens at most once: a second 401 means the freshly
   * minted token is also refused, which is a permission problem, not an expiry problem.
   * @param {(session: any, signal?: AbortSignal) => Promise<any>} run
   * @param {AbortSignal} [signal]
   */
  async control(run, signal) {
    const session = await this.usable(signal);
    if (session === undefined) {
      throw new GatewayError("还没有登录 newapi。打开 设置 → dsh-api，用站点账号密码登录即可。", {
        code: "not_logged_in",
      });
    }
    try {
      return await run(session, signal);
    } catch (error) {
      const unauthorized = error instanceof GatewayError
        && (error.status === 401 || error.code === "AUTH_UNAUTHORIZED");
      if (!unauthorized) throw error;
      if (typeof session.refreshCookie !== "string" || session.refreshCookie === "") {
        throw new GatewayError(RE_AUTH_MESSAGE, { code: "re_auth_required", status: 401, cause: error });
      }

      // Join the in-flight refresh rather than starting a second one. The gateway rotates the
      // refresh cookie on every call, so two parallel refreshes mean one of them stores a cookie
      // that has already been superseded — which reads as "the session died for no reason".
      if (this.refreshing === undefined) {
        const current = await this.read();
        // Somebody else already renewed while this call was failing; use their token.
        if (current !== undefined
          && typeof current.accessToken === "string"
          && current.accessToken !== ""
          && current.accessToken !== session.accessToken) {
          return run(current, signal);
        }
        this.refreshing = this.#refresh(session, signal).finally(() => {
          this.refreshing = undefined;
        });
      }
      const renewed = await this.refreshing;
      return run(renewed, signal);
    }
  }

  /**
   * The API key for this profile, adopting one when the profile has none.
   *
   * Order: this profile's reference; the pre-scoping reference **only if the gateway confirms the
   * key belongs to this account**; otherwise one of the account's own tokens, fetched with the
   * session. An existing profile key is never replaced.
   * @returns {Promise<string | undefined>}
   */
  async apiKey() {
    const current = await this.#readRef(this.deps.apiKeyEnv());
    if (current !== undefined) return current;

    if (this.adopting === undefined) {
      // Cleared on every exit, not just the empty one: a cached resolved promise kept returning a
      // key that logout had already deleted.
      this.adopting = this.#adopt()
        .catch(() => undefined)
        .finally(() => {
          this.adopting = undefined;
        });
    }
    const adopted = await this.adopting;
    return adopted ?? undefined;
  }

  /** Which token the last adoption used, if any. @returns {{ id: number | undefined, name: string } | undefined} */
  adoption() {
    return this.lastAdoption;
  }

  /** The key, or an error that says which of the two situations this is. */
  async requireApiKey() {
    const key = await this.apiKey();
    if (key !== undefined) return key;
    const session = await this.read();
    if (session === undefined) {
      throw new GatewayError("还没有登录 newapi。打开 设置 → dsh-api，用站点账号密码登录即可。", {
        code: "not_logged_in",
      });
    }
    throw new GatewayError("已登录，当前配置缺少 API 密钥。打开 设置 → dsh-api，点「创建令牌」生成一个即可。", {
      code: "no_api_key",
    });
  }

  /** @param {string} ref */
  async #readRef(ref) {
    const credentials = this.deps.credentials();
    if (credentials === undefined) return undefined;
    const resolved = await credentials.resolve(ref);
    const value = typeof resolved?.value === "string" ? resolved.value : undefined;
    return value === undefined || value === "" ? undefined : value;
  }

  /**
   * Take over a token this account already has.
   *
   * The plaintext has to come from the reveal endpoint, because the list is masked; a token that
   * cannot be revealed is skipped rather than stored as `7XlB**********kg8B`.
   */
  async #adopt() {
    const epoch = this.epoch;

    // A key kept under the pre-scoping reference is only adopted when the gateway confirms it works
    // for this account; otherwise an old install's key would be silently reused against a
    // different site.
    const legacy = this.deps.legacyKeyEnv?.();
    if (legacy !== undefined) {
      const carried = await this.#readRef(legacy);
      if (carried !== undefined) {
        const works = await this.deps.api.gatewayModels(carried).then(() => true, () => false);
        if (works && epoch === this.epoch) {
          await this.setApiKey(carried);
          this.lastAdoption = { id: undefined, name: "升级前保存的 Key" };
          this.deps.logger?.info?.("[dshapi] 沿用升级前的 API Key（已验证可用）");
          return carried;
        }
      }
    }

    const items = await this.control((session, signal) => this.deps.api.listKeys(session, signal));
    const usable = (Array.isArray(items) ? items : [])
      .filter((entry) => Number.isSafeInteger(entry?.id) && entry.id > 0)
      .filter((entry) => entry.status === undefined || entry.status === 1 || entry.status === "active"
        || entry.status === "enabled");
    if (usable.length === 0) return undefined;

    // The named token first, then the rest: a token that cannot be revealed is skipped rather than
    // ending the search, because the account may hold several.
    const ordered = [
      ...usable.filter((entry) => entry.name === this.deps.keyName?.()),
      ...usable.filter((entry) => entry.name !== this.deps.keyName?.()),
    ];

    for (const candidate of ordered) {
      const key = await this.control((session, signal) => this.deps.api.revealKey(session, candidate.id, signal))
        .catch(() => undefined);
      if (key === undefined) continue;
      if (epoch !== this.epoch) return undefined;
      await this.setApiKey(key);
      this.lastAdoption = { id: candidate.id, name: String(candidate.name ?? candidate.id) };
      this.deps.logger?.info?.(`[dshapi] 为当前 profile 采用已有令牌 ${candidate.name ?? candidate.id}`.trim());
      return key;
    }
    return undefined;
  }

  /** @param {string} value */
  async setApiKey(value) {
    const credentials = this.deps.credentials();
    if (credentials === undefined) {
      throw new GatewayError("当前运行环境没有凭据服务，无法保存 API Key", { code: "no_credentials_service" });
    }
    await this.#credentialCall(() => credentials.set(this.deps.apiKeyEnv(), value));
  }
}
