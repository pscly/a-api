/**
 * Plugin entry: wire the pieces the host provides to the ones this plugin owns.
 *
 * The layering is deliberate and is the point of this repository:
 *
 *   host services ──► index (this file) ──► routes / adapter / catalog / session
 *                                             │
 *                                             └── gateways/<name>/  ← swap this to change gateway
 *
 * Nothing above the `gateways/` layer knows what a "New API" is beyond the shape of the objects its
 * methods return.
 * @module dsh-api
 */
import { createRequire } from "node:module";
import {
  API_KEY_REF,
  PLUGIN_NAME,
  PROVIDER,
  SESSION_ID,
  SESSION_SCOPE,
  SETTINGS_NS,
} from "./constants.js";
import { ModelCatalog } from "./catalog.js";
import { SiteStore } from "./site-store.js";
import { NewApiAdapter, recentStreams } from "./adapter.js";
import { PanelStore } from "./panel-store.js";
import { SessionStore } from "./session.js";
import { makeRoutes, ROUTE_PREFIX } from "./routes.js";
import { NewApiGateway } from "./gateways/newapi/index.js";
import { apiKeyRefFor, resolveConfig } from "./config.js";
import { Config } from "./schema.js";
import { GatewayError, probeModels, probeOrder } from "./health.js";
import { moneyFromStatus } from "./pricing.js";

/** Read an optional host service without assuming it exists. */
function optional(ctx, name) {
  try {
    return ctx.get?.(name);
  } catch {
    return undefined;
  }
}

/**
 * The plugin's own version, read from its manifest once.
 *
 * A hardcoded copy drifts: the first release of this file declared `0.2.0` while `package.json`
 * said `0.1.0`, and the panel's 诊断 page reported the wrong one.
 */
function readVersion() {
  try {
    const require = createRequire(import.meta.url);
    return String(require("../package.json").version ?? "0.0.0");
  } catch {
    return "0.0.0";
  }
}

const VERSION = readVersion();

// Re-exported because the panel's tests read it directly; the rule itself lives in config.js.
export { apiKeyRefFor };


/**
 * Register everything the host offers, tolerating a host that offers less.
 * @param {any} ctx
 * @param {any} rawConfig
 */
export function apply(ctx, rawConfig = {}) {
  /**
   * The plugin's own log, kept where the user can see it.
   *
   * Everything below logs through `logger`, which the host may route somewhere the panel cannot
   * read — in practice the startup log held a single `dsh web:` line, so "为什么没续上期" had no
   * evidence at all. This ring keeps the last few events for the diagnostics page.
   * @type {Array<{ at: number, level: string, text: string }>}
   */
  const events = [];
  const record = (level, text) => {
    try {
      events.push({ at: Date.now(), level, text: String(text).slice(0, 300) });
      if (events.length > 40) events.shift();
    } catch {
      // Never let bookkeeping break the call it is describing.
    }
  };
  const hostLogger = ctx.logger ?? { info() {}, warn() {} };
  const logger = {
    info: (text) => { record("info", text); hostLogger.info?.(text); },
    warn: (text) => { record("warn", text); hostLogger.warn?.(text); },
  };

  /** The profile this instance runs as, when the host says. */
  const profileName = () => {
    const context = optional(ctx, "profileContext");
    const name = context?.name;
    return typeof name === "string" && name !== "" ? name : undefined;
  };

  /**
   * The site address the user typed into the panel.
   *
   * It lives in the plugin's own sidecar rather than in the profile patch: the patch is hand-edited
   * and host-owned, and a fresh profile ships it with an `[]` marker that breaks parsing if appended
   * to naively. Reading it per call is what makes the address editable without a restart.
   */
  const siteStore = new SiteStore({ path: () => resolveConfig(rawConfig, profileName()).sitePath, logger });

  /**
   * Configuration is read fresh so a settings change applies to the next request.
   *
   * `apiBase` precedence: an explicit value in the profile patch (anything but the shipped
   * placeholder) wins, then the sidecar, then the placeholder — which `unconfigured` reports.
   */
  const cfg = () => {
    const resolved = resolveConfig(rawConfig, profileName());
    if (resolved.unconfigured !== true) return resolved;
    const stored = siteStore.apiBase();
    if (stored === undefined || stored === "") return resolved;
    return { ...resolved, apiBase: stored, unconfigured: false };
  };

  const gateway = new NewApiGateway({
    apiBase: () => cfg().apiBase,
    timeoutMs: () => cfg().requestTimeoutMs,
    logger,
  });

  /**
   * The site's own facts, cached in memory.
   *
   * `/api/status` decides the currency, the quota factor and the site name; reading it on every
   * panel render would put a network call in front of every click.
   */
  let site = {};
  let siteFetchedAt = 0;
  let siteInflight;

  const refreshSite = async () => {
    if (siteInflight !== undefined) return siteInflight;
    siteInflight = (async () => {
      try {
        const raw = await gateway.siteStatus();
        site = moneyFromStatus(raw);
        siteFetchedAt = Date.now();
        logger.info?.(`[dshapi] 站点 ${site.siteName ?? ""} ${site.siteVersion ?? ""}`.trim());
      } catch (error) {
        logger.warn?.(`[dshapi] 读取站点配置失败：${String(error?.message ?? error).slice(0, 120)}`);
      } finally {
        siteInflight = undefined;
      }
      return site;
    })();
    return siteInflight;
  };

  /**
   * Kick a site read when the panel asks and the facts are missing or old.
   *
   * The first panel open used to show `TOKENS` as the currency and a 500000 factor for up to
   * fifteen seconds, because the warm-up timer had not fired yet. Firing it from `/status` and
   * answering with what is known now is strictly better than answering with a default.
   */
  /** How long a failed probe keeps a model out of the picker. Long enough to stop offering a broken
   * model on every open; short enough that a transient network blip cannot hide it for a session. */
  const VERDICT_TTL_MS = 30 * 60_000;

  let siteAttemptAt = 0;
  const ensureSite = () => {
    if (Date.now() - siteFetchedAt > 10 * 60_000 || site.quotaPerUnit === undefined) {
      // A site that is down must not be retried on every `/status` poll; one attempt a minute is
      // enough to notice it coming back.
      if (Date.now() - siteAttemptAt < 60_000) return;
      siteAttemptAt = Date.now();
      void refreshSite();
    }
  };

  /**
   * The first `/status` used to answer with the built-in defaults (`TOKENS`, no symbol) and only
   * correct itself on a later poll, so the panel showed a bare number for up to 45 seconds. Waiting a
   * bounded moment for the site facts is cheap: the call is the same one the warm-up makes anyway.
   * @param {number} [budgetMs]
   */
  const awaitSite = async (budgetMs = 1500) => {
    if (site.quotaPerUnit !== undefined && Date.now() - siteFetchedAt < 10 * 60_000) return;
    await Promise.race([
      refreshSite().catch(() => undefined),
      new Promise((resolve) => { const timer = setTimeout(resolve, budgetMs); timer.unref?.(); }),
    ]);
  };

  const currentSite = () => {
    const money = { ...site };
    // An explicit configuration value wins over what the site says: an operator who pinned the
    // factor knows their deployment better than a status endpoint.
    if (cfg().quotaPerUnitOverride !== undefined) money.quotaPerUnit = cfg().quotaPerUnitOverride;
    if (cfg().currencySymbol !== "") money.symbol = cfg().currencySymbol;
    if (money.quotaPerUnit === undefined) money.quotaPerUnit = cfg().quotaPerUnit;
    if (money.rate === undefined) money.rate = 1;
    if (money.displayType === undefined) money.displayType = "TOKENS";
    return money;
  };

  const apiKeyRef = () => apiKeyRefFor(cfg().apiKeyEnv, profileName());

  const session = new SessionStore({
    credentials: () => optional(ctx, "credentials"),
    apiKeyEnv: apiKeyRef,
    legacyKeyEnv: () => (cfg().apiKeyEnv === API_KEY_REF ? undefined : API_KEY_REF),
    keyName: () => cfg().keyName,
    api: gateway,
    profile: profileName,
    logger,
    scope: SESSION_SCOPE,
    id: SESSION_ID,
  });

  const panel = new PanelStore({
    path: () => cfg().panelPath,
    // The 0.1.x allowlist lived in its own file; reading it once keeps an upgrade from silently
    // resetting the user's model selection.
    legacyPath: () => cfg().selectionPath,
    sharedPath: () => {
      const shared = cfg().sharedPanelPath;
      return shared === cfg().panelPath ? undefined : shared;
    },
    logger,
  });

  const catalog = new ModelCatalog({
    api: gateway,
    cachePath: () => cfg().modelsCachePath,
    apiBase: () => cfg().apiBase,
    apiKey: () => session.apiKey(),
    visibleModels: () => cfg().visibleModels,
    panel,
    contextWindow: () => cfg().contextWindow,
    defaultContextWindow: () => cfg().defaultContextWindow,
    defaultReasoningEffort: () => undefined,
    logger,
  });

  /**
   * Point DSH's default model here, once.
   *
   * Goes through the host's `agentDefaultModel` service (`saveSelection`), which is what the model
   * picker itself writes; writing a `settings` key by hand invented a setting nobody reads.
   */
  const applyDefaultModel = async () => {
    if (panel.defaultModelApplied()) return;
    await catalog.load();
    const first = catalog.visible().find((model) => typeof model.id === "string" && model.id !== "");
    if (first === undefined) return;
    const service = optional(ctx, "agentDefaultModel");
    if (service === undefined || typeof service.saveSelection !== "function") return;
    try {
      await service.saveSelection({ provider: PROVIDER, model: first.id });
      await panel.markDefaultModelApplied();
      logger.info?.(`[dshapi] 默认模型已指向 ${first.id}`);
    } catch (error) {
      logger.warn?.(`[dshapi] 设置默认模型失败：${String(error?.message ?? error).slice(0, 120)}`);
    }
  };

  let announceCatalog;
  if (typeof ctx.inject === "function") {
    ctx.inject(["llm"], (llmCtx) => {
      const adapter = new NewApiAdapter({
        ctx: llmCtx,
        catalog,
        apiBase: () => cfg().apiBase,
        apiKeyEnv: apiKeyRef,
        session: () => session,
        timeoutMs: () => cfg().requestTimeoutMs,
        idleTimeoutMs: () => cfg().streamIdleTimeoutMs,
        transportRetries: () => cfg().retries,
        logger,
      });
      try {
        llmCtx.llm.registerAdapter(PROVIDER, adapter);
        logger.info?.(`[dshapi] provider ${PROVIDER} 已注册`);
      } catch (error) {
        logger.warn?.(`[dshapi] provider 注册失败：${error?.message ?? error}`);
      }
      // The host caches the model list per provider; without this the picker keeps the old one
      // after a refresh until the page reloads.
      announceCatalog = () => {
        try {
          llmCtx.llm.emit?.("models-changed", PROVIDER);
        } catch {
          // Older hosts have no such signal; the models arrive on the next request anyway.
        }
      };
    });
  }

  /**
   * Probe a slice of the catalogue with one minimal real request each.
   *
   * Single-flight: the timer and a panel button can ask at the same time, and two sweeps would
   * double the credit spent to learn the same thing.
   * @param {AbortSignal} [signal]
   */
  let probing;
  const probe = async (signal) => {
    if (probing !== undefined) return probing;
    probing = (async () => {
      const apiKey = await session.apiKey();
      if (typeof apiKey !== "string" || apiKey === "") {
        throw new GatewayError("还没有可用的 API Key，无法探测", { code: "no_api_key" });
      }
      await panel.load();
      await catalog.load();
      const all = catalog.snapshot().all;
      const order = cfg().probeModel !== ""
        ? [cfg().probeModel, ...probeOrder(all, panel.pinned(), 5)]
        : probeOrder(all, panel.pinned(), 8);
      const unique = [...new Set(order)].filter((id) => typeof id === "string" && id !== "");
      const verdicts = await probeModels({
        baseUrl: cfg().apiBase,
        apiKey,
        models: unique,
        limit: unique.length,
        timeoutMs: Math.min(cfg().requestTimeoutMs, 45000),
        signal,
      });

      // Merge, never replace: a sweep of eight models must not erase the verdicts of the others.
      const merged = new Map(catalog.unavailable);
      // A failed probe used to hide the model for the rest of the process, so one timeout convinced
      // the user the model was gone. Verdicts now expire: after VERDICT_TTL_MS the model is offered
      // again and the next probe decides.
      const keepFreshOnly = new Map();
      for (const [id, verdict] of merged) {
        const at = Number(verdict?.at);
        if (Number.isFinite(at) && Date.now() - at < VERDICT_TTL_MS) keepFreshOnly.set(id, verdict);
      }
      merged.clear();
      for (const [id, verdict] of keepFreshOnly) merged.set(id, verdict);
      for (const [id, result] of verdicts) {
        if (result.ok) merged.delete(id);
        else merged.set(id, { ok: false, reason: result.reason, status: result.status, at: Date.now() });
      }
      catalog.setUnavailable(merged);
      return {
        probed: [...verdicts.entries()].map(([id, result]) => ({ id, ...result })),
        failing: [...verdicts.values()].filter((result) => !result.ok).length,
      };
    })().finally(() => {
      probing = undefined;
    });
    return probing;
  };

  // `webServer` is provided by another plugin, so it may not exist yet; `ctx.inject` waits for it,
  // and the effect gives the routes a lifetime that ends with the plugin.
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (webCtx) => webCtx.effect(() => {
      const webServer = webCtx.webServer;
      if (webServer === undefined || typeof webServer.register !== "function") {
        logger.warn?.("[dshapi] 宿主的 webServer 不可用，面板路由未注册（设置页会显示 404）");
        return () => {};
      }
      const routes = makeRoutes({
        gateway,
        session,
        catalog,
        panel,
        cfg,
        site: currentSite,
        ensureSite,
        awaitSite,
        siteStore,
        recentEvents: () => events.slice(-20).reverse(),
        refreshSite,
        refreshCatalog: async (key) => {
          const count = await catalog.refresh(key);
          // The price table is what gives the picker its context windows and prices, and it is a
          // different endpoint. Fetching it here means the model list is complete the moment a
          // login finishes, instead of after the next five-minute tick.
          void catalog.refreshPricing().catch(() => {});
          return count;
        },
        probe: () => probe(),
        announceCatalog: () => announceCatalog?.(),
        applyDefaultModel,
        recentStreams,
        logger,
        version: VERSION,
      });
      const disposers = routes.map((route) => webServer.register(route));
      logger.info?.(`[dshapi] 面板路由已注册：${routes.length} 条（${ROUTE_PREFIX}）`);
      return () => disposers.forEach((dispose) => dispose?.());
    }));
  }

  if (typeof ctx.inject === "function") {
    ctx.inject(["systemPrompt"], (promptCtx) => {
      try {
        promptCtx.systemPrompt.section({
          id: "dshapi",
          title: "dsh-api 网关",
          content: () =>
            `当前模型来自 AI 网关 ${cfg().apiBase}。额度、令牌与模型目录在 设置 → ${SETTINGS_NS} 面板里；`
            + "用户问额度或充值入口时，让他们打开那个面板，不要猜数字。",
        });
      } catch {
        // A host without prompts is still a working host.
      }
    });
  }

  // Keep the catalogue and the site facts warm. One sweep at a time; a slow gateway must not stack
  // them, and nothing here runs before a key exists.
  ctx.effect(() => {
    let stopped = false;
    // One controller for everything this effect starts, so disposing the plugin also cancels the
    // requests it had in flight instead of letting them finish against a torn-down profile.
    const controller = new AbortController();

    const tickCatalog = async () => {
      if (stopped) return;
      const key = await session.apiKey().catch(() => undefined);
      if (key === undefined) return;
      if (!catalog.stale && catalog.models.length > 0) return;
      try {
        const count = await catalog.refresh(key, controller.signal);
        // The picker would otherwise keep the previous list until a page reload.
        announceCatalog?.();
        if (count > 0) logger.info?.(`[dshapi] 目录已更新：${count} 个模型`);
      } catch {
        // Recorded on the catalogue and shown by the panel.
      }
    };

    const tickSite = async () => {
      if (stopped) return;
      if (Date.now() - siteFetchedAt < 30 * 60_000 && site.quotaPerUnit !== undefined) return;
      await refreshSite();
      if (stopped) return;
      // The price table only matters once there is something to price.
      if (catalog.models.length > 0 && catalog.pricingStale) {
        await catalog.refreshPricing(controller.signal).catch(() => {});
      }
    };

    const tickProbe = async () => {
      if (stopped) return;
      if (cfg().healthProbe !== true) return;
      const key = await session.apiKey().catch(() => undefined);
      if (key === undefined) return;
      await probe(controller.signal).catch((error) => {
        logger.warn?.(`[dshapi] 健康探测失败：${String(error?.message ?? error).slice(0, 120)}`);
      });
    };

    // Read the sidecar before anything asks for the site: otherwise the first `/status` would
    // report the placeholder for a user who has already typed their address into the panel.
    void siteStore.load().then(() => {
      if (!stopped) void refreshSite();
    });

    const first = setTimeout(() => {
      void refreshSite();
      void tickCatalog();
    }, 15_000);
    const timer = setInterval(() => {
      void tickSite();
      void tickCatalog();
    }, 5 * 60_000);
    const probeTimer = setInterval(() => {
      void tickProbe();
    }, 30 * 60_000);

    return () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
      clearInterval(probeTimer);
    };
  }, "dshapi: auto-sync");

  return { gateway, session, catalog, panel, routes: ROUTE_PREFIX };
}

/**
 * These exports are how Cordis recognises the module as a plugin: without `name` and `apply` it is
 * an ordinary ESM module, which is why it once loaded silently and registered nothing.
 */
export const name = PLUGIN_NAME;
export const inject = [];
export { Config, PROVIDER };
