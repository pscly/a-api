/**
 * The panel's HTTP surface.
 *
 * Every route goes through {@link defineRoute}, which owns the four things a route must not get
 * wrong: the origin guard, the method guard, the content-type guard and error translation. Keeping
 * that in one place is what stops a new route from shipping without the check.
 * @module dsh-api/routes
 */
import { API_KEY_REF } from "./constants.js";
import { pickToken, provisionAccount } from "./provision.js";
import {
  GatewayError,
  isLoopbackHost,
  isLoopbackRequest,
  isSameOriginRequest,
  maskSecret,
} from "./util.js";
import { formatQuota } from "./pricing.js";

/** Path prefix of every route this plugin adds. */
export const ROUTE_PREFIX = "/api/dshapi";

/**
 * @param {object} deps
 * @param {any} deps.gateway
 * @param {any} deps.session
 * @param {any} deps.catalog
 * @param {any} deps.panel
 * @param {() => any} deps.cfg
 * @param {() => any} deps.site the live site facts (money, name, version)
 * @param {() => Promise<void>} [deps.refreshSite]
 * @param {(key: string) => Promise<number>} deps.refreshCatalog
 * @param {() => Promise<any>} [deps.probe]
 * @param {() => void} [deps.announceCatalog]
 * @param {() => Promise<void>} [deps.applyDefaultModel]
 * @param {any} [deps.logger]
 * @param {string} [deps.version]
 */
export function makeRoutes(deps) {
  const { gateway, session, catalog, panel, cfg } = deps;
  const logger = deps.logger ?? { info() {}, warn() {} };
  /** In-flight sign-in, so two concurrent logins do not each create a token. */
  let authInFlight;

  /** Run one read, mapping a failure to `undefined`. */
  async function safe(run) {
    try {
      return await run();
    } catch {
      return undefined;
    }
  }

  /**
   * Whether a failure means the caller has to sign in again.
   * @param {unknown} error
   */
  function isAuthFailure(error) {
    return error instanceof GatewayError
      && (error.status === 401 || error.code === "re_auth_required" || error.code === "not_logged_in");
  }

  /**
   * Run one optional read, but never hide a dead session.
   *
   * `safe()` is right for the panel's own status render, which must paint whatever it can. It is
   * wrong for the usage and recharge reads: swallowing a 401 there turns "your login expired" into
   * an empty table, and the user concludes they have never called the API.
   */
  async function tolerant(run) {
    try {
      return await run();
    } catch (error) {
      if (isAuthFailure(error)) throw error;
      return undefined;
    }
  }

  /** What the panel renders. */
  async function status() {
    deps.ensureSite?.();
    await panel.load();
    await catalog.load();
    // Deliberately read the session once more after the profile call below: a failed refresh
    // rewrites it (access token cleared), and a snapshot taken beforehand would report the account
    // as still signed in while every other route answers 401.
    // Only when the table is actually stale. Firing this on every `/status` poll turned one panel
    // render into an `/api/pricing` request every 45 seconds.
    if (catalog.models.length > 0 && catalog.pricingStale) {
      void catalog.refreshPricing().catch(() => {});
    }
    let stored = await session.read();
    const apiKey = await session.apiKey();
    const money = deps.site();

    const profile = stored === undefined ? undefined : await safe(() => session.control((s, sig) => gateway.profile(s, sig)));
    stored = await session.read();
    const loggedIn = stored !== undefined && typeof stored.accessToken === "string" && stored.accessToken !== "";
    // "Signed in before, but cannot act now": the difference decides whether the panel shows the
    // console or the sign-in form, and whether it says «未登录» or «登录已过期».
    const expired = stored !== undefined && !loggedIn;

    return {
      apiBase: cfg().apiBase,
      keyName: cfg().keyName,
      keyGroup: cfg().keyGroup,
      loggedIn,
      expired,
      username: stored?.username ?? null,
      email: stored?.email ?? null,
      userId: stored?.userId ?? null,
      accessExpiresAt: stored?.accessExpiresAt ?? null,
      refreshExpiresAt: stored?.refreshExpiresAt ?? null,
      hasKey: typeof apiKey === "string" && apiKey !== "",
      keyMasked: typeof apiKey === "string" ? maskSecret(apiKey) : "",
      quota: typeof profile?.quota === "number" ? profile.quota : null,
      usedQuota: typeof profile?.used_quota === "number" ? profile.used_quota : null,
      requestCount: typeof profile?.request_count === "number" ? profile.request_count : null,
      group: typeof profile?.group === "string" ? profile.group : null,
      money,
      models: catalog.snapshot(),
      panel: panel.snapshot(),
      feedbackEmail: cfg().feedbackEmail,
      version: deps.version ?? "unknown",
      site: {
        name: money?.siteName ?? null,
        version: money?.siteVersion ?? null,
        registerEnabled: money?.registerEnabled ?? false,
      },
    };
  }

  /**
   * Wrap one handler with the guards and error translation.
   *
   * The host's route object is `{kind, path, handler}` — `kind: "exact"` means the path matches
   * literally. Getting this shape wrong makes the host answer 400 before the handler is called,
   * which looks like a broken handler and is not.
   * @param {"GET"|"POST"} method
   * @param {string} path
   * @param {(body: any, req: any) => Promise<any>} run
   */
  function defineRoute(method, path, run) {
    return {
      kind: "exact",
      path,
      handler: async (req, res) => {
        const send = (status_, payload) => {
          res.statusCode = status_;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(JSON.stringify(payload));
        };

        // Two cases, and the order matters:
        //
        // 1. a request that carries `Origin`/`Referer` is a browser request from *some* page, so it
        //    must come from this origin — even when it arrives over loopback. Skipping the check for
        //    loopback was a real CSRF hole: any site the user visits can post `text/plain` (no
        //    preflight) to 127.0.0.1 and the guard waved it through on the address alone.
        // 2. a request with no origin header is a same-machine client (curl, a script, the desktop
        //    shell), which loopback or a loopback `Host` identifies.
        const claimsOrigin = typeof req.headers?.origin === "string" || typeof req.headers?.referer === "string";
        const trusted = claimsOrigin
          ? isSameOriginRequest(req)
          : isLoopbackRequest(req) || isLoopbackHost(req.headers?.host);
        if (!trusted) {
          send(403, { ok: false, error: "forbidden: cross-origin request", code: "cross_origin" });
          return;
        }
        if (String(req.method ?? "GET").toUpperCase() !== method) {
          send(405, { ok: false, error: `method not allowed: ${req.method}`, code: "method" });
          return;
        }
        // The MIME *essence*, compared case-insensitively. A substring test let
        // `text/plain; x=application/json` through, which is a CORS-safelisted type and therefore a
        // cross-site POST with no preflight at all.
        if (method !== "GET") {
          const essence = String(req.headers?.["content-type"] ?? "").split(";")[0].trim().toLowerCase();
          if (essence !== "application/json") {
            send(415, { ok: false, error: "unsupported media type: expected application/json", code: "media_type" });
            return;
          }
        }

        try {
          let body;
          if (method !== "GET") {
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
              // A host middleware may have switched the stream to text; count and concatenate bytes
              // either way, or `Buffer.concat` throws a 500 on a perfectly ordinary request.
              const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
              size += buffer.length;
              // A login body is a few hundred bytes; anything past 64 KiB is not a panel action.
              if (size > 64 * 1024) throw new GatewayError("请求体过大", { code: "body_too_large", status: 413 });
              chunks.push(buffer);
            }
            const text = Buffer.concat(chunks).toString("utf8").trim();
            if (text === "") {
              body = {};
            } else {
              try {
                body = JSON.parse(text);
              } catch {
                // Never echo the parser's message: V8 quotes the offending input, which on `/auth`
                // is the user's password, and on `/topup/redeem` is their code.
                throw new GatewayError("请求体不是有效的 JSON。", { code: "invalid_json", status: 400 });
              }
            }
          }
          const data = await run(body, req);
          send(200, { ok: true, data });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const code = error instanceof GatewayError ? error.code : "error";
          // A gateway that answers a business failure with HTTP 200 and `success:false` must not
          // become a 200 on this side either: the panel reads the status code to decide between
          // "worked" and "show this sentence", and 200 with `ok:false` is exactly the ambiguity
          // that made a wrong password look like a successful sign-in.
          const reported = error instanceof GatewayError ? Number(error.status) : NaN;
          const status_ = Number.isFinite(reported) && reported >= 400 && reported <= 599 ? reported : 400;
          if (!(error instanceof GatewayError)) logger.warn?.(`[dshapi] ${path} 失败：${message}`);
          send(Number.isFinite(status_) ? status_ : 500, { ok: false, error: message, code });
        }
      },
    };
  }

  return [
    defineRoute("GET", `${ROUTE_PREFIX}/status`, async () => status()),

    /**
     * Sign in and provision. Serialised: two concurrent sign-ins on an account with no token each
     * listed, each saw none, and each created one — the gateway does not refuse duplicate names.
     */
    defineRoute("POST", `${ROUTE_PREFIX}/auth`, async (body) => {
      while (authInFlight !== undefined) await authInFlight.catch(() => {});
      const run = (async () => {
        const username = typeof body?.username === "string" ? body.username.trim() : "";
        const password = typeof body?.password === "string" ? body.password : "";
        if (username === "") throw new GatewayError("请输入用户名或邮箱", { code: "invalid_username" });
        if (password === "") throw new GatewayError("请输入密码", { code: "invalid_password" });

        const provisioned = await provisionAccount({
          gateway,
          username,
          password,
          keyName: cfg().keyName,
          group: body?.group ?? (cfg().keyGroup === "" ? undefined : cfg().keyGroup),
          saveSession: (record) => session.write(record),
          saveApiKey: (key) => session.setApiKey(key),
          refreshCatalog: (key) => deps.refreshCatalog(key),
          recordManagedKey: (id) => panel.setManagedKeyId(id),
          logger,
        });

        logger.info?.(`[dshapi] 登录成功：${username}`);
        await safe(() => deps.refreshSite?.());
        deps.announceCatalog?.();
        if (cfg().autoDefaultModel === true) await safe(() => deps.applyDefaultModel?.());
        return { steps: provisioned.steps, state: await status() };
      })();

      authInFlight = run;
      try {
        return await run;
      } finally {
        if (authInFlight === run) authInFlight = undefined;
      }
    }),

    defineRoute("POST", `${ROUTE_PREFIX}/logout`, async () => {
      const stored = await session.read();
      // Best effort: a revoked or expired token cannot revoke itself, and local state must clear
      // either way, or the panel stays stuck on a login that no longer works.
      if (stored !== undefined) await safe(() => gateway.logout(stored));
      await session.clear();
      await catalog.reset();
      deps.announceCatalog?.();
      return { state: await status() };
    }),

    defineRoute("POST", `${ROUTE_PREFIX}/key/reveal`, async () => {
      const key = await session.requireApiKey();
      return { key };
    }),

    /** Create or reuse the token. Mirrors provisioning so the two cannot drift. */
    defineRoute("POST", `${ROUTE_PREFIX}/key`, async (body) => {
      // Serialised for the same reason sign-in is: two concurrent clicks each list, each see none,
      // and each create — the site does not refuse duplicate names.
      while (authInFlight !== undefined) await authInFlight.catch(() => {});
      const run = (async () => {
        const stored = await session.read();
        if (stored === undefined) {
          throw new GatewayError("还没有登录，请先登录", { code: "not_logged_in" });
        }
        const group = typeof body?.group === "string" && body.group !== ""
          ? body.group
          : (cfg().keyGroup === "" ? undefined : cfg().keyGroup);

        // Not `safe()`: swallowing a failed listing would make the plugin create a second token on
        // every transient network error.
        const listed = await session.control((s, sig) => gateway.listKeys(s, sig));
        const existing = pickToken({ keys: listed, name: cfg().keyName, group });

        if (existing !== undefined) {
          const revealed = await safe(() => session.control((s, sig) => gateway.revealKey(s, existing.id, sig)));
          if (revealed !== undefined) {
            await session.setApiKey(revealed);
            const models = await deps.refreshCatalog(revealed).catch(() => 0);
            deps.announceCatalog?.();
            return { reused: true, keyMasked: maskSecret(revealed), models, state: await status() };
          }
          logger.warn?.("[dshapi] 已有令牌取不到明文，改为新建");
        }

        // The create call is its own `control()`: if the 15-minute token expires between creating
        // and revealing, only the reveal is retried, not the create.
        const created = await session.control((s, sig) => gateway.createKey(s, { name: cfg().keyName, groupId: group }, sig));
        await session.setApiKey(created.key);
        await panel.setManagedKeyId(created.id);
        const models = await deps.refreshCatalog(created.key).catch(() => 0);
        deps.announceCatalog?.();
        return { reused: false, keyMasked: maskSecret(created.key), models, state: await status() };
      })();

      authInFlight = run;
      try {
        return await run;
      } finally {
        if (authInFlight === run) authInFlight = undefined;
      }
    }),

    /**
     * Delete a token this plugin created.
     *
     * Refused for an id it did not record: matching by name is not ownership, and a deleted secret
     * cannot be recovered from the panel.
     */
    defineRoute("POST", `${ROUTE_PREFIX}/key/delete`, async () => {
      const id = panel.managedKeyId();
      if (id === undefined) {
        throw new GatewayError("这个插件没有记录自己创建过令牌，不能替你删。到站点控制台删更安全。", {
          code: "not_owned",
        });
      }
      await session.control((s, sig) => gateway.deleteKey(s, id, sig));
      // The token is gone on the site; leaving it in the credential store made the panel report
      // `hasKey: true` and every message fail 401 against a key that no longer exists.
      await session.clearApiKey();
      await panel.clearManagedKeyId();
      await catalog.reset();
      deps.announceCatalog?.();
      return { deleted: id, state: await status() };
    }),

    defineRoute("GET", `${ROUTE_PREFIX}/models`, async () => {
      await catalog.load();
      return catalog.snapshot();
    }),

    defineRoute("POST", `${ROUTE_PREFIX}/models/refresh`, async () => {
      const apiKey = await session.apiKey();
      const count = await deps.refreshCatalog(apiKey);
      await safe(() => catalog.refreshPricing());
      deps.announceCatalog?.();
      if (cfg().autoDefaultModel === true) await safe(() => deps.applyDefaultModel?.());
      return { count, state: await status() };
    }),

    defineRoute("POST", `${ROUTE_PREFIX}/models/visible`, async (body) => {
      // Raw values, not `.map(String)`: that turned `1` into `"1"` and `{}` into
      // `"[object Object]"`, defeating the store's own type guard.
      if (!Array.isArray(body?.ids)) throw new GatewayError("ids 必须是字符串数组", { code: "invalid_ids" });
      const ids = body.ids;
      await panel.setVisible(ids);
      deps.announceCatalog?.();
      return { ids: panel.visible(), state: await status() };
    }),

    defineRoute("POST", `${ROUTE_PREFIX}/models/pinned`, async (body) => {
      if (!Array.isArray(body?.ids)) throw new GatewayError("ids 必须是字符串数组", { code: "invalid_ids" });
      const ids = body.ids;
      await panel.setPinned(ids);
      return { ids: panel.pinned(), state: await status() };
    }),

    defineRoute("POST", `${ROUTE_PREFIX}/models/context`, async (body) => {
      const id = typeof body?.id === "string" ? body.id.trim() : "";
      if (id === "") throw new GatewayError("缺少模型 id", { code: "invalid_model" });
      const raw = body?.contextWindow;
      // `""` is how the panel says "forget my override"; `Number("")` is 0, which would fail
      // validation instead of clearing.
      const value = raw === undefined || raw === null || raw === "" ? undefined : Number(raw);
      try {
        await panel.setContextOverride(id, value);
      } catch (error) {
        throw new GatewayError(error instanceof Error ? error.message : String(error), { code: "invalid_context" });
      }
      deps.announceCatalog?.();
      return { overrides: panel.contextOverrides(), state: await status() };
    }),

    /** Six checks, each independently useful, so a failure points somewhere. */
    defineRoute("GET", `${ROUTE_PREFIX}/diagnose`, async () => {
      deps.ensureSite?.();
      await panel.load();
      await catalog.load();
      let stored = await session.read();
      const apiKey = await session.apiKey();
      const money = deps.site();
      const checks = [];
      const add = (id, label, ok, detail, tone) =>
        checks.push({ id, label, ok, detail, ...(tone === undefined ? {} : { tone }) });

      const loggedIn = stored !== undefined && typeof stored.accessToken === "string" && stored.accessToken !== "";
      add("login", "登录状态", loggedIn, loggedIn
        ? `${stored.username ?? "(未命名)"}${stored.email ? ` · ${stored.email}` : ""}`
        : stored === undefined ? "未登录" : "登录已过期，需要重新登录", loggedIn ? undefined : "warn");

      if (loggedIn) {
        // Read the profile first, so an expired access token is refreshed before the TTL row is
        // computed — otherwise the check reports "0 分钟后到期" about a token the next call renews.
        await safe(() => session.control((s, sig) => gateway.profile(s, sig)));
        stored = await session.read();
        const expires = Number(stored?.accessExpiresAt);
        add(
          "token-ttl",
          "访问令牌",
          !Number.isFinite(expires) || expires - Date.now() > 60_000,
          Number.isFinite(expires) && expires > 0
            ? `${Math.max(0, Math.round((expires - Date.now()) / 60000))} 分钟后到期（会自动续期）`
            : "到期时间未知",
          Number.isFinite(expires) && expires - Date.now() > 60_000 ? undefined : "warn",
        );
      }

      add("key", "API 密钥", typeof apiKey === "string" && apiKey !== "", apiKey ? maskSecret(apiKey) : "未创建",
        typeof apiKey === "string" && apiKey !== "" ? undefined : "warn");

      if (loggedIn) {
        const profile = await safe(() => session.control((s, sig) => gateway.profile(s, sig)));
        const quota = Number(profile?.quota);
        add(
          "quota",
          "账户额度",
          Number.isFinite(quota) && quota > 0,
          Number.isFinite(quota)
            ? `${formatQuota(quota, money).text}（${quota} 额度）`
            : "读取失败",
          Number.isFinite(quota) && quota > 0 ? undefined : "warn",
        );
      }

      const models = catalog.snapshot();
      add(
        "catalog",
        "模型目录",
        models.models.length > 0,
        models.error ? String(models.error.message ?? "").slice(0, 80) : `${models.models.length} 个可选`,
        models.models.length > 0 ? undefined : "warn",
      );

      add(
        "pricing",
        "价格与能力",
        models.pricingFetchedAt > 0 && !models.pricingError,
        models.pricingError
          ? String(models.pricingError.message ?? "").slice(0, 80)
          : models.pricingFetchedAt > 0
            ? "已从站点读取模型价格与上下文标签"
            : "尚未读取（模型仍可用）",
        models.pricingFetchedAt > 0 && !models.pricingError ? undefined : "warn",
      );

      if (typeof apiKey === "string" && apiKey !== "") {
        const reached = await safe(() => gateway.gatewayModels(apiKey));
        add("reach", "推理端点", reached !== undefined, reached === undefined
          ? "用这个密钥调 /v1/models 失败了"
          : "用这个密钥能列到模型", reached === undefined ? "warn" : undefined);
      }

      const failing = checks.filter((check) => !check.ok);
      return {
        checks,
        ok: failing.length === 0,
        summary: failing.length === 0 ? "一切正常" : `${failing.length} 项需要处理`,
        streams: deps.recentStreams?.() ?? [],
      };
    }),

    /** Probe every model with one minimal real request. Off unless the user asks for it. */
    defineRoute("POST", `${ROUTE_PREFIX}/diagnose/probe`, async () => {
      if (deps.probe === undefined) {
        throw new GatewayError("这个版本没有提供健康探测", { code: "unsupported" });
      }
      const result = await deps.probe();
      deps.announceCatalog?.();
      return { ...result, state: await status() };
    }),

    /** Usage: recent requests plus a per-day strip. */
    defineRoute("GET", `${ROUTE_PREFIX}/usage`, async () => {
      const stored = await session.read();
      if (stored === undefined) throw new GatewayError("还没有登录，请先登录", { code: "not_logged_in" });
      const money = deps.site();
      const logs = await tolerant(() => session.control((s, sig) => gateway.logs(s, { pageSize: 30 }, sig)));
      const dates = await tolerant(() => session.control((s, sig) => gateway.quotaDates(s, { days: 14 }, sig)));
      return {
        logs: logs ?? { items: [], total: 0, page: 1, pageSize: 30 },
        daily: Array.isArray(dates) ? dates : [],
        money,
      };
    }),

    /** Recharge options and whether redemption is open. */
    defineRoute("GET", `${ROUTE_PREFIX}/topup`, async () => {
      const stored = await session.read();
      if (stored === undefined) throw new GatewayError("还没有登录，请先登录", { code: "not_logged_in" });
      const info = await tolerant(() => session.control((s, sig) => gateway.topupInfo(s, sig)));
      const aff = await tolerant(() => session.control((s, sig) => gateway.affCode(s, sig)));
      return {
        info: info ?? null,
        aff: aff ?? null,
        topupUrl: `${cfg().apiBase.replace(/\/+$/, "")}/console/topup`,
        money: deps.site(),
      };
    }),

    /** Redeem a code the account owns. */
    defineRoute("POST", `${ROUTE_PREFIX}/topup/redeem`, async (body) => {
      const code = typeof body?.code === "string" ? body.code.trim() : "";
      if (code === "") throw new GatewayError("请输入兑换码", { code: "empty_code" });
      const result = await session.control((s, sig) => gateway.redeem(s, code, sig));
      return { added: result.added, state: await status() };
    }),

    /** Re-read the site's own configuration: currency, quota factor, price table. */
    defineRoute("POST", `${ROUTE_PREFIX}/site/refresh`, async () => {
      await safe(() => deps.refreshSite?.());
      await safe(() => catalog.refreshPricing());
      return { state: await status() };
    }),
  ];
}

export { API_KEY_REF };
