/**
 * dsh-api browser UI — a New API console inside DSH.
 *
 * Design contract
 * ---------------
 * THESIS. A New API site is a *multi-vendor marketplace*: the decision a user makes here is
 * "which model, at what price, with what context window", not "am I logged in". So the panel leads
 * with money and the model market, then the account and its token, then usage, then diagnostics.
 * Every price shown is derived from the site's own `/api/pricing` ratios — nothing is guessed.
 *
 * OWN-WORLD. DSH's own surface hierarchy (`--dsw-alias-bg-layer-1/2`,
 * `--dsw-alias-bg-module-platform`) and cobalt accent, a locked radius scale (14px container,
 * 12px inset, 10px control, 6px micro-tag), tabular numerals for every figure, and 1.5px stroke
 * icons. Light and dark both come from the host tokens, so nothing here can drift from the app.
 *
 * SURFACES. The settings section (console + sign-in + skeleton + host-missing recovery), the
 * settings-nav icon, an optional sidebar balance card, and the chat composer badge.
 *
 * Everything is registered through slots; the panel never touches another plugin's DOM and never
 * appends to `document.body`.
 */
window.__ModuleLoader__.load({
  // The client module id must equal the package name; the host matches on it.
  id: "a-apis",
  factory: (require) => {
    const react = require("react");
    const h = react.createElement;
    const { useEffect, useMemo, useRef, useState } = react;

    // ---------------------------------------------------------------- api

    const PREFIX = "/api/dshapi";
    const PROVIDER_ID = "newapi";
    const SECTION_ID = "newapi";
    /**
     * The settings nav label. Docs (README, DETAIL) have always said 「AI 网关」 — the label said
     * `dsh-api`, so people following the docs looked for a name that was not on screen. The card
     * title still carries `dsh-api`, which is where the package name belongs.
     */
    const SECTION_LABEL = "AI 网关";

    class ApiError extends Error {
      constructor(message, code, steps) {
        super(message);
        this.code = code;
        // A failed sign-in still has a per-step story (account ok, token rejected…). Carry it on the
        // error so the panel can show which step failed instead of one sentence with no context.
        this.steps = Array.isArray(steps) ? steps : undefined;
      }
    }

    /**
     * Default deadline for one panel request.
     *
     * Without one, a route that never answered left the button spinning with no way out but a page
     * reload. The host's own timeout can be five minutes.
     */
    const CALL_TIMEOUT_MS = 45000;

    async function call(path, options) {
      const init = { method: (options && options.method) || "GET", headers: {} };
      if (options && options.body !== undefined) {
        init.headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(options.body);
      }
      const limit = Number(options && options.timeoutMs) > 0 ? Number(options.timeoutMs) : CALL_TIMEOUT_MS;
      const controller = typeof AbortController === "function" ? new AbortController() : undefined;
      let timer;
      if (controller !== undefined) {
        init.signal = controller.signal;
        timer = setTimeout(() => controller.abort(), limit);
      }

      let response;
      try {
        response = await fetch(PREFIX + path, init);
      } catch (error) {
        const aborted = controller !== undefined && controller.signal.aborted;
        throw new ApiError(
          aborted
            ? "等太久了，已放弃这次请求。站点可能很慢或卡住了；稍后重试，持续如此可调大插件配置里的 requestTimeoutMs。"
            : "网络请求失败：" + String(error && error.message ? error.message : error),
          aborted ? "client_timeout" : undefined,
        );
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }

      let payload;
      try {
        payload = await response.json();
      } catch {
        // A 404 here means the host half never mounted: the browser bundle loads on its own, so the
        // panel renders while every route is missing. Say that instead of "响应不是 JSON".
        if (response.status === 404) {
          throw new ApiError("插件后端没有加载：/api/dshapi 返回 404。确认插件已启用，然后重启 DSH。", "host_missing");
        }
        throw new ApiError("HTTP " + response.status + "：响应不是 JSON（可能是代理返回了错误页）", "not_json");
      }

      if (!payload || payload.ok !== true) {
        throw new ApiError(
          payload && payload.error ? payload.error : "HTTP " + response.status,
          payload && payload.code,
          payload && payload.steps,
        );
      }
      return payload.data;
    }

    function currentTheme() {
      if (typeof document === "undefined" || !document.body) return "light";
      return document.body.hasAttribute("data-ds-dark-theme") ? "dark" : "light";
    }

    /** Host name of a URL, for a label that stays short. */
    function hostLabel(url) {
      if (typeof url !== "string" || url.trim() === "") return "";
      try {
        return new URL(url).host;
      } catch {
        return url.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
      }
    }

    // -------------------------------------------------------------- store

    /**
     * One shared view of the account, polled once.
     *
     * The panel, the composer badge and the optional sidebar card mount in different slots; sharing
     * one store guarantees they never disagree or duplicate `/status` polling.
     */
    const statusStore = {
      state: null,
      error: "",
      inflight: null,
      timer: null,
      listeners: new Set(),

      subscribe(fn) {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
      },

      emit() {
        for (const fn of [...this.listeners]) {
          try { fn(); } catch { /* a broken subscriber must not stop the others */ }
        }
      },

      /** Read the account, sharing one request between concurrent callers. */
      async refresh() {
        if (this.inflight) return this.inflight;
        this.inflight = (async () => {
          try {
            this.state = await call("/status");
            this.error = "";
          } catch (error) {
            this.error = error instanceof Error ? error.message : String(error);
          } finally {
            this.inflight = null;
            this.emit();
          }
        })();
        return this.inflight;
      },

      /** Refresh on a slow cadence while any surface is mounted and visible. */
      startPolling() {
        if (this.timer !== null) return;
        this.timer = setInterval(() => {
          if (typeof document === "undefined" || document.visibilityState !== "hidden") {
            this.refresh();
          }
        }, 45000);
      },

      stopPolling() {
        if (this.timer === null) return;
        clearInterval(this.timer);
        this.timer = null;
      },

      /** Apply a response the caller already has, so the UI updates instantly. */
      accept(next) {
        if (next === undefined) return;
        this.state = next;
        this.error = "";
        this.emit();
      },
    };

    function useStatus() {
      const [snapshot, setSnapshot] = useState(() => ({ state: statusStore.state, error: statusStore.error }));

      useEffect(() => {
        const unsubscribe = statusStore.subscribe(() => {
          setSnapshot({ state: statusStore.state, error: statusStore.error });
        });
        statusStore.refresh();
        statusStore.startPolling();
        return () => {
          unsubscribe();
          if (statusStore.listeners.size === 0) statusStore.stopPolling();
        };
      }, []);

      return snapshot;
    }

    // --------------------------------------------------- host navigation

    let hostCtx = null;
    let hostSlots = null;

    const tabIntent = {
      pending: null,
      listeners: new Set(),
      request(tab) {
        this.pending = tab;
        for (const fn of [...this.listeners]) {
          try { fn(tab); } catch { /* ignore */ }
        }
      },
      consume() {
        const next = this.pending;
        this.pending = null;
        return next;
      },
      subscribe(fn) {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
      },
    };

    /**
     * Open DSH Settings on the `dsh-api` section.
     *
     * Uses the settings shell's published `sidebar.settings` store seat first, then the stable
     * dialog trigger attribute for older hosts. The DOM path is a fallback for a host that does not
     * publish the seat; it only clicks the host's own trigger and a row with our label, and it
     * schedules at most one deferred attempt. Never throws; returns `false` when no route is
     * available so the caller can show an inline hint instead of failing silently.
     */
    function openPluginSettings(preferredTab) {
      if (preferredTab) tabIntent.request(preferredTab);

      try {
        if (hostSlots && typeof hostSlots.entries === "function") {
          const seat = hostSlots.entries("sidebar.settings")?.[0]?.store;
          if (seat && typeof seat.create === "function") {
            const instance = seat.create();
            if (instance?.actions && typeof instance.actions.openSection === "function") {
              instance.actions.openSection(SECTION_ID);
              return true;
            }
            if (instance?.actions && typeof instance.actions.open === "function") {
              instance.actions.open();
              return true;
            }
          }
        }
      } catch {
        // Fall through to the DOM route.
      }

      try {
        if (typeof document === "undefined") return false;
        const clickSectionRow = () => {
          const panel = document.querySelector('[data-shortcut-modal="settings"]');
          if (!panel) return false;
          // Accept the old label too: this shortcut runs inside a page the user may have open from
          // before an upgrade, where the nav row still says the previous name.
          const wanted = new Set([SECTION_LABEL, "dsh-api"]);
          const button = Array.from(panel.querySelectorAll("button")).find(
            (element) => wanted.has((element.textContent || "").trim()),
          );
          if (button) {
            button.click();
            return true;
          }
          return false;
        };

        if (clickSectionRow()) return true;
        const trigger = Array.from(
          document.querySelectorAll('button[aria-haspopup="dialog"][aria-expanded]'),
        ).find((button) => button.getAttribute("aria-expanded") !== "true");
        if (!trigger) return false;
        trigger.click();
        // One deferred attempt, not a fan of four: the settings shell mounts synchronously in every
        // host this runs on, and a pile of timers firing into a closed dialog is how a "jump to
        // settings" button ends up clicking something unrelated a quarter second later.
        setTimeout(() => { void clickSectionRow(); }, 80);
        return true;
      } catch {
        return false;
      }
    }

    // -------------------------------------------------------------- toast

    /** Copy text to the clipboard, reporting either outcome. Shared so every copy button agrees. */
    async function copyText(value) {
      try {
        await navigator.clipboard.writeText(value);
        toastStore.push("已复制到剪贴板");
      } catch {
        toastStore.push("浏览器不允许访问剪贴板，请手动选中复制", "bad");
      }
    }

    const toastStore = {
      items: [],
      nextId: 1,
      listeners: new Set(),
      /** Every pending auto-dismiss, so disposal can cancel them instead of firing into a dead tree. */
      timers: new Map(),
      push(text, tone = "ok") {
        const item = { id: this.nextId++, text, tone };
        this.items = [...this.items.slice(-2), item];
        this.emit();
        const timer = setTimeout(() => this.dismiss(item.id), 3200);
        this.timers.set(item.id, timer);
      },
      dismiss(id) {
        const timer = this.timers.get(id);
        if (timer !== undefined) {
          clearTimeout(timer);
          this.timers.delete(id);
        }
        this.items = this.items.filter((item) => item.id !== id);
        this.emit();
      },
      /** Drop every toast and cancel its timer; called when the plugin is disposed. */
      clear() {
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
        this.items = [];
        this.emit();
      },
      subscribe(fn) {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
      },
      emit() {
        for (const fn of [...this.listeners]) {
          try { fn(); } catch { /* ignore */ }
        }
      },
    };

    function useToasts() {
      const [items, setItems] = useState(toastStore.items);
      useEffect(() => toastStore.subscribe(() => setItems(toastStore.items)), []);
      return items;
    }

    // --------------------------------------------------- section / tab state

    const TAB_KEY = "dsh-api:tab";
    const VALID_TABS = ["models", "account", "usage", "recharge", "diagnose", "feedback"];

    function readActiveTab() {
      try {
        const raw = window.localStorage.getItem(TAB_KEY);
        return VALID_TABS.includes(raw) ? raw : "models";
      } catch {
        return "models";
      }
    }

    function writeActiveTab(tab) {
      try {
        window.localStorage.setItem(TAB_KEY, tab);
      } catch {
        // A browser with storage disabled still gets a working panel.
      }
    }

    const FILTER_KEY = "dsh-api:filter";

    function readFilter() {
      try {
        return window.localStorage.getItem(FILTER_KEY) || "all";
      } catch {
        return "all";
      }
    }

    // --------------------------------------------- active session provider

    function injectModelDirectory(sessionId) {
      try {
        const directories = typeof hostCtx?.get === "function"
          ? hostCtx.get("modelDirectories")
          : hostCtx?.modelDirectories;
        if (directories && typeof directories.directoryFor === "function" && sessionId !== undefined) {
          const directory = directories.directoryFor(sessionId);
          if (directory && directory.store) return { sessionId, directory: directory.store };
        }
      } catch {
        // Session-scoped service unavailable: fall back to the projection alone.
      }
      return sessionId !== undefined ? { sessionId } : {};
    }

    /** Read a model directory's snapshot without letting a disposed store blank a slot entry. */
    function safeSnapshot(directory) {
      try {
        return typeof directory?.getSnapshot === "function" ? directory.getSnapshot() : null;
      } catch {
        return null;
      }
    }

    /** Resolve which provider the current conversation is pointed at, in the host's own order. */
    function resolveActiveProvider(projection, dirState) {
      const candidate = dirState?.pending?.provider
        ?? projection?.next?.provider
        ?? projection?.lastUsed?.provider
        ?? dirState?.current?.provider;
      return typeof candidate === "string" && candidate !== "" ? candidate : undefined;
    }

    function useIsNewApiSession(props) {
      const directory = props?.directory;
      const [dirState, setDirState] = useState(() => safeSnapshot(directory));

      useEffect(() => {
        if (!directory || typeof directory.subscribe !== "function") {
          setDirState(null);
          return undefined;
        }
        setDirState(safeSnapshot(directory));
        return directory.subscribe(() => setDirState(safeSnapshot(directory)));
      }, [directory]);

      // Mounted outside a session host: show the chrome rather than hiding it.
      if (directory === undefined) return true;
      return resolveActiveProvider(undefined, dirState) === PROVIDER_ID;
    }

    // -------------------------------------------------------------- format

    /**
     * A number, or NaN when the value is absent.
     *
     * `Number(null)` is `0`, and `/status` deliberately sends `quota: null` when the profile read
     * failed. Coercing that to `0` told the user their balance was empty, painted the badge red and
     * printed "余额为 0，任何模型都会被拒绝" — a scary sentence about a temporary network error.
     */
    function num(value) {
      if (value === null || value === undefined || value === "") return Number.NaN;
      const n = Number(value);
      return Number.isFinite(n) ? n : Number.NaN;
    }

    /** The list inside `value`, or an empty one. */
    function listOf(value) {
      return Array.isArray(value) ? value.filter(Boolean) : [];
    }

    /** Clock time for an event row: `HH:MM:SS`, in the reader's own locale. */
    function clockOf(at) {
      const value = Number(at);
      if (!Number.isFinite(value) || value <= 0) return "";
      try {
        return new Date(value).toLocaleTimeString(undefined, { hour12: false });
      } catch {
        return "";
      }
    }

    /** Money in the site's own currency, without inventing a symbol it did not send. */
    function money(value, symbol) {
      const amount = Number(value);
      if (!Number.isFinite(amount)) return "—";
      const text = splitMoney(amount);
      return (symbol || "") + text;
    }

    function splitMoney(amount) {
      const value = Number(amount);
      if (!Number.isFinite(value)) return "—";
      const abs = Math.abs(value);
      if (abs === 0) return "0.00";
      if (abs >= 10000) return value.toFixed(0);
      if (abs >= 0.01) return value.toFixed(2);
      if (abs >= 0.0001) return value.toFixed(4);
      return value.toExponential(1);
    }

    function asText(value) {
      if (value === undefined || value === null) return "";
      return String(value);
    }

    /** `1,000,000` → `1M`, `512,000` → `512K`: the form a model's window is quoted in. */
    function tokens(value) {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return "—";
      if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`.replace(".0M", "M");
      if (n >= 1000) return `${Math.round(n / 1000)}K`;
      return String(n);
    }

    function percent(value) {
      const n = Number(value);
      if (!Number.isFinite(n)) return "—";
      return `${Math.round(n * 100)}%`;
    }

    function relativeTime(timestamp) {
      const at = Number(timestamp);
      if (!Number.isFinite(at) || at <= 0) return "—";
      const delta = Date.now() - at;
      if (delta < 60_000) return "刚刚";
      if (delta < 3_600_000) return `${Math.round(delta / 60_000)} 分钟前`;
      if (delta < 86_400_000) return `${Math.round(delta / 3_600_000)} 小时前`;
      if (delta < 30 * 86_400_000) return `${Math.round(delta / 86_400_000)} 天前`;
      return new Date(at).toLocaleDateString("zh-CN");
    }

    function epochSeconds(value) {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? n * 1000 : 0;
    }

    /** The context-window provenance, in words rather than a bare enum. */
    function contextLabel(source) {
      switch (source) {
        case "config": return "配置强制";
        case "panel": return "手动设定";
        case "upstream": return "站点声明";
        case "site": return "站点标签";
        case "default": return "兜底值";
        default: return "";
      }
    }

    /** A model's per-million-token price, from the site's ratio and the site's quota factor. */
    function modelPrice(entry, moneyInfo) {
      const perUnit = Number(moneyInfo?.quotaPerUnit) > 0 ? Number(moneyInfo.quotaPerUnit) : 500000;
      const rate = Number(moneyInfo?.rate) > 0 ? Number(moneyInfo.rate) : 1;
      const symbol = moneyInfo?.symbol || "";
      if (Number(entry?.perCall) > 0) {
        return { kind: "call", text: `${symbol}${splitMoney(Number(entry.perCall) * rate)} / 次` };
      }
      const ratio = Number(entry?.ratio);
      if (!Number.isFinite(ratio) || ratio <= 0) return { kind: "none", text: "—" };
      const input = (1_000_000 / perUnit) * ratio * rate;
      const output = input * (Number(entry.completionRatio) > 0 ? Number(entry.completionRatio) : 1);
      return {
        kind: "tokens",
        input,
        output,
        text: `${symbol}${splitMoney(input)} / ${symbol}${splitMoney(output)}`,
      };
    }

    // -------------------------------------------------------------- styles

    const STYLE_ID = "dshapi-styles-v1";

    /**
     * Scoped stylesheet. Every surface and ink color binds to a DSH `--dsw-alias-*` token, so light
     * and dark both follow the host; literal colors appear only in artwork.
     */
    const STYLES_CSS = `
[data-dshapi] {
  --da-ink: var(--dsw-alias-label-primary, #0f1115);
  --da-ink-2: var(--dsw-alias-label-secondary, #525860);
  --da-ink-3: var(--dsw-alias-label-tertiary, #737880);
  /* Caption ink at #9aa0a8 was 2.6:1 on white — below AA, and this panel puts prices and units in
     it. #69707d is 4.98:1, still visibly quieter than secondary ink. */
  --da-ink-4: var(--dsw-alias-label-caption, #69707d);
  --da-panel: var(--dsw-alias-bg-layer-2, #ffffff);
  --da-surface: var(--dsw-alias-bg-layer-1, #ffffff);
  --da-inset: var(--dsw-alias-bg-module-platform, #f4f5f7);
  --da-card: var(--dsw-alias-card-fill, #fafafa);
  --da-tile: var(--dsw-alias-card-tile-fill, #ffffff);
  --da-border-1: var(--dsw-alias-border-l1, rgba(15, 17, 21, 0.06));
  --da-border-2: var(--dsw-alias-border-l2, rgba(15, 17, 21, 0.10));
  --da-separator: var(--dsw-alias-border-l1, rgba(15, 17, 21, 0.08));
  --da-accent: var(--dsw-alias-brand-primary, #0f1115);
  /* Data viz stays cobalt even though the primary button is near-black in light mode: a chart in
     the same ink as text reads as a rule, not as a quantity. */
  --da-chart: var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4176e6);
  /* Paired with --da-accent: the host's brand colour is near-black in light mode and near-white in
     dark mode, so the ink on it must invert with it. label-on-color is white in both modes and made
     every primary button white-on-white in dark. */
  --da-accent-ink: var(--dsw-alias-label-primary-foreground, #ffffff);
  --da-link: var(--dsw-alias-link, #4d6bfe);
  --da-focus: color-mix(in oklab, var(--da-accent) 75%, var(--da-link));
  /* Same reasoning as --da-ink-4: these are used as 10–11px badge text, so they need 4.5:1 on
     white rather than the ~3:1 that a decorative tint would. */
  --da-good: var(--dsw-alias-state-success-primary, #107c41);
  --da-warn: var(--dsw-alias-state-warn-primary, #9a5b00);
  --da-bad: var(--dsw-alias-state-error-primary, #c6281c);
  /* Separate token for a filled error surface: the tint above is meant for text, not as a
     background with white type on it. */
  --da-toast-bad-bg: var(--dsw-alias-state-error-primary, #b42318);
  --da-hover: var(--dsw-alias-interactive-bg-hover, rgba(15, 17, 21, 0.04));
  --da-hover-solid: var(--dsw-alias-interactive-bg-hover-solid, rgba(15, 17, 21, 0.06));
  --da-skeleton: var(--dsw-alias-bg-skeleton, rgba(15, 17, 21, 0.06));
  /* Nothing above 10px: a settings panel nested inside the host reads as a toy with pill corners. */
  --da-radius-lg: 10px;
  --da-radius-md: 8px;
  --da-radius-sm: 6px;
  --da-radius-xs: 4px;
  --da-btn-border: var(--dsw-alias-border-l2, rgba(15, 17, 21, 0.18));
  --da-mono: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  color: var(--da-ink);
  font-size: 13px;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}

[data-dshapi] * { box-sizing: border-box; }

/* An inline icon inside a flex row was shrinking to a sliver when the label ran long. */
[data-dshapi] svg { flex-shrink: 0; }

/* .da-input carries a fixed 32px height for single-line fields; a textarea that inherits it can only
   ever show one line, which made the feedback box unusable. */
[data-dshapi] textarea.da-input {
  height: auto;
  min-height: 96px;
  padding: 8px 10px;
  line-height: 1.5;
  resize: vertical;
  font-family: inherit;
}

[data-dshapi] .da-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

/* ---------------------------------------------------------------- hero */

[data-dshapi] .da-hero {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: var(--da-radius-lg);
  border: 1px solid var(--da-border-1);
  background: var(--da-card);
  overflow: hidden;
}

[data-dshapi] .da-hero-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

[data-dshapi] .da-hero-id {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

[data-dshapi] .da-hero-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--da-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 220px;
}

[data-dshapi] .da-hero-host {
  font-family: var(--da-mono);
  font-size: 11px;
  color: var(--da-ink-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 190px;
}

[data-dshapi] .da-amount {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}

[data-dshapi] .da-amount-value {
  font-size: 26px;
  font-weight: 650;
  letter-spacing: -0.02em;
  line-height: 1.1;
  color: var(--da-ink);
}

[data-dshapi] .da-amount-unit {
  font-size: 11px;
  color: var(--da-ink-3);
}

[data-dshapi] .da-meter {
  height: 4px;
  border-radius: 999px;
  background: var(--da-inset);
  overflow: hidden;
}

[data-dshapi] .da-meter-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--da-accent);
  transition: width 240ms ease;
}

[data-dshapi] .da-meter-fill.is-low { background: var(--da-warn); }
[data-dshapi] .da-meter-fill.is-empty { background: var(--da-bad); }

[data-dshapi] .da-hero-facts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 11.5px;
  color: var(--da-ink-3);
}

[data-dshapi] .da-hero-fact strong {
  font-weight: 600;
  color: var(--da-ink-2);
}

/* ------------------------------------------------------------- controls */

[data-dshapi] .da-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-2);
  background: var(--da-tile);
  color: var(--da-ink);
  font-family: inherit;
  font-size: inherit;
  font-variant-numeric: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 140ms ease, border-color 140ms ease, opacity 140ms ease;
}

[data-dshapi] .da-btn:hover:not(:disabled) { background: var(--da-hover-solid); }
[data-dshapi] .da-btn:disabled { opacity: 0.5; cursor: not-allowed; }

[data-dshapi] .da-btn.is-primary {
  background: var(--da-accent);
  border-color: transparent;
  color: var(--da-accent-ink);
}
/* brightness() on a near-black button in light mode and a near-white one in dark mode produced
   almost no visible change (and none at all at the top of the range). Mixing toward the ink keeps
   the hover legible in both themes, and the active state finally exists. */
[data-dshapi] .da-btn.is-primary:hover:not(:disabled) {
  background: color-mix(in oklab, var(--da-accent) 88%, var(--da-accent-ink));
}
[data-dshapi] .da-btn.is-primary:active:not(:disabled) {
  background: color-mix(in oklab, var(--da-accent) 78%, var(--da-accent-ink));
}
[data-dshapi] .da-btn:active:not(:disabled) { transform: translateY(0.5px); }
/* Secondary buttons need an edge that survives dark mode; border-l2 at 10% was invisible there. */
[data-dshapi] .da-btn:not(.is-primary):not(.is-ghost):not(.is-danger) {
  border-color: var(--da-btn-border);
  font-weight: 500;
}
[data-dshapi] .da-btn.is-primary { font-weight: 600; }

[data-dshapi] .da-btn.is-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--da-ink-2);
  padding: 0 8px;
}
[data-dshapi] .da-btn.is-ghost:hover:not(:disabled) { background: var(--da-hover); color: var(--da-ink); }

[data-dshapi] .da-btn.is-danger { color: var(--da-bad); border-color: var(--da-border-2); }
[data-dshapi] .da-btn.is-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger, rgba(217, 45, 32, 0.08)); }

[data-dshapi] .da-btn.is-sm { height: 26px; padding: 0 9px; font-size: 12px; }
[data-dshapi] .da-btn.is-block { width: 100%; }

[data-dshapi] .da-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

[data-dshapi] .da-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--da-ink-2);
}

/* A text action inside the sign-in card: "forgot password" must not look like a primary button. */
[data-dshapi] .da-link {
  align-self: flex-start;
  padding: 2px 0;
  border: none;
  background: none;
  color: var(--da-accent);
  font-family: inherit;
  font-size: 12.5px;
  line-height: 18px;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
  border-radius: 3px;
}
[data-dshapi] .da-link:hover { color: var(--da-accent-strong, var(--da-accent)); }
[data-dshapi] .da-link:focus-visible {
  outline: 2px solid var(--da-focus);
  outline-offset: 2px;
}

[data-dshapi] .da-hint {
  font-size: 11px;
  color: var(--da-ink-3);
  line-height: 1.45;
}

[data-dshapi] .da-input {
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-2);
  background: var(--da-surface);
  color: var(--da-ink);
  font-family: inherit;
  font-size: inherit;
  font-variant-numeric: inherit;
  font-size: 12.5px;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

[data-dshapi] .da-input::placeholder { color: var(--da-ink-4); }
[data-dshapi] .da-input:focus {
  border-color: var(--da-accent);
}
/* A keyboard user has to be able to see where they are. The ring used to hang on
   :focus:not(:focus-visible) — the exact opposite of what it was for — so tabbing into a field drew
   nothing, while typing into one drew a halo a mouse user never needed. */
[data-dshapi] .da-input:focus-visible {
  outline: 2px solid var(--da-focus);
  outline-offset: 1px;
  box-shadow: 0 0 0 3px color-mix(in oklab, var(--da-accent) 16%, transparent);
}
@media (forced-colors: active) {
  /* High-contrast mode drops box-shadow, so the outline has to carry the state on its own. */
  [data-dshapi] .da-input:focus-visible,
  [data-dshapi] :is(.da-btn, .da-tab, .da-filter, .da-switch, .da-sidebar, .da-pill, .da-card-toggle, .da-disclosure-summary):focus-visible {
    outline: 2px solid Highlight;
  }
}

[data-dshapi] .da-input.is-mono { font-family: var(--da-mono); font-size: 12px; }
[data-dshapi] .da-input.is-sm { height: 28px; font-size: 12px; }

[data-dshapi] .da-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

[data-dshapi] .da-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

[data-dshapi] .da-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

/* ---------------------------------------------------------------- tabs */

[data-dshapi] .da-tabs {
  display: flex;
  gap: 2px;
  padding: 4px;
  border-radius: var(--da-radius-sm);
  background: var(--da-inset);
  overflow-x: auto;
  scrollbar-width: none;
}
[data-dshapi] .da-tabs::-webkit-scrollbar { display: none; }

/* The tab panel wrapper exists for the ARIA relationship; it must not add a box of its own. */
[data-dshapi] .da-tabpanel {
  display: contents;
}

[data-dshapi] .da-tab {
  flex: 1 0 auto;
  height: 26px;
  padding: 0 10px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--da-ink-2);
  font-family: inherit;
  font-size: inherit;
  font-variant-numeric: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 140ms ease, color 140ms ease;
}

[data-dshapi] .da-tab:hover { color: var(--da-ink); }
[data-dshapi] .da-tab[aria-selected="true"] {
  background: var(--da-surface);
  color: var(--da-ink);
  box-shadow: 0 1px 2px var(--dsw-alias-bg-mask-2, rgba(15, 17, 21, 0.08));
}

[data-dshapi] .da-tab-count {
  margin-left: 5px;
  font-size: 10.5px;
  color: var(--da-ink-4);
}

/* ---------------------------------------------------------------- card */

[data-dshapi] .da-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: var(--da-radius-md);
  border: 1px solid var(--da-border-1);
  background: var(--da-surface);
  min-width: 0;
}

[data-dshapi] .da-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

[data-dshapi] .da-card-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--da-ink);
  min-width: 0;
}

[data-dshapi] .da-card-note {
  font-size: 11px;
  color: var(--da-ink-3);
  font-weight: 400;
}

[data-dshapi] .da-card-note.is-warn { color: var(--da-warn); font-weight: 500; }
[data-dshapi] .da-card-note.is-bad { color: var(--da-bad); font-weight: 500; }

[data-dshapi] .da-card-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: calc(100% + 12px);
  margin: -4px -6px;
  padding: 4px 6px;
  border: none;
  border-radius: var(--da-radius-xs);
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: inherit;
  font-variant-numeric: inherit;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  transition: background 140ms ease;
}

[data-dshapi] .da-card-toggle:hover { background: var(--da-hover); }

[data-dshapi] .da-card-chevron {
  display: inline-flex;
  align-items: center;
  color: var(--da-ink-3);
  flex: 0 0 auto;
}

/* ---------------------------------------------------------- disclosure */

[data-dshapi] .da-disclosure {
  padding-top: 8px;
  border-top: 1px solid var(--da-separator);
}

[data-dshapi] .da-disclosure-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: calc(100% + 12px);
  margin: -4px -6px;
  padding: 4px 6px;
  border-radius: var(--da-radius-xs);
  list-style: none;
  cursor: pointer;
  min-width: 0;
  transition: background 140ms ease;
}

[data-dshapi] .da-disclosure-summary::-webkit-details-marker { display: none; }
[data-dshapi] .da-disclosure-summary:hover { background: var(--da-hover); }

[data-dshapi] .da-disclosure-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--da-ink-2);
  flex: 0 0 auto;
}

[data-dshapi] .da-disclosure-chevron {
  display: inline-flex;
  align-items: center;
  color: var(--da-ink-3);
  transition: transform 140ms ease;
}

[data-dshapi] .da-disclosure[open] > .da-disclosure-summary .da-disclosure-chevron {
  transform: rotate(90deg);
}

[data-dshapi] .da-disclosure-meta {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

[data-dshapi] .da-disclosure-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: var(--da-radius-sm);
  background: var(--da-inset);
}

/* ---------------------------------------------------------------- chips */

[data-dshapi] .da-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--da-radius-xs);
  background: var(--da-inset);
  color: var(--da-ink-2);
  font-size: 10.5px;
  font-weight: 500;
  white-space: nowrap;
}

[data-dshapi] .da-chip.is-accent {
  background: color-mix(in oklab, var(--da-accent) 12%, transparent);
  color: var(--da-accent);
}
[data-dshapi] .da-chip.is-good {
  background: color-mix(in oklab, var(--da-good) 14%, transparent);
  color: var(--da-good);
}
[data-dshapi] .da-chip.is-warn {
  background: color-mix(in oklab, var(--da-warn) 14%, transparent);
  color: var(--da-warn);
}
[data-dshapi] .da-chip.is-bad {
  background: color-mix(in oklab, var(--da-bad) 12%, transparent);
  color: var(--da-bad);
}

/* ------------------------------------------------------------ model row */

[data-dshapi] .da-search {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-2);
  background: var(--da-surface);
  color: var(--da-ink-3);
}

[data-dshapi] .da-search:focus-within {
  border-color: var(--da-accent);
}

[data-dshapi] .da-search:has(input:focus-visible) {
  outline: 2px solid var(--da-focus);
  outline-offset: 2px;
}

[data-dshapi] .da-search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--da-ink);
  font-family: inherit;
  font-size: inherit;
  font-variant-numeric: inherit;
  font-size: 12.5px;
}

[data-dshapi] .da-search input:focus {
  outline: none;
}

[data-dshapi] .da-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

[data-dshapi] .da-filter {
  height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--da-border-2);
  background: transparent;
  color: var(--da-ink-2);
  font-family: inherit;
  font-size: inherit;
  font-variant-numeric: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
}

[data-dshapi] .da-filter:hover { background: var(--da-hover); }
[data-dshapi] .da-filter[aria-pressed="true"] {
  background: var(--da-accent);
  border-color: transparent;
  color: var(--da-accent-ink);
}

[data-dshapi] .da-models {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

[data-dshapi] .da-model {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border-radius: var(--da-radius-md);
  border: 1px solid var(--da-border-1);
  background: var(--da-surface);
  transition: border-color 140ms ease, background 140ms ease;
}

[data-dshapi] .da-model:hover { border-color: var(--da-border-2); }
/* A model that is switched off still has to be readable — and its switch still has to be findable.
   Whole-row opacity faded the control as well, taking the secondary text to ~2:1. */
[data-dshapi] .da-model.is-off { background: var(--da-hover); }
[data-dshapi] .da-model.is-off .da-model-id,
[data-dshapi] .da-model.is-off .da-model-desc,
[data-dshapi] .da-model.is-off .da-price { color: var(--da-ink-3); }
[data-dshapi] .da-model.is-off .da-chip { opacity: 0.85; }

[data-dshapi] .da-model-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

[data-dshapi] .da-model-id {
  font-family: var(--da-mono);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--da-ink);
  /* break-all split a model id mid-word; "anywhere" only breaks when the line cannot fit the
     whole token. */
  overflow-wrap: anywhere;
  min-width: 0;
}

[data-dshapi] .da-model-desc {
  font-size: 11px;
  color: var(--da-ink-3);
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

[data-dshapi] .da-model-facts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

[data-dshapi] .da-model-spacer { flex: 1 1 auto; min-width: 4px; }

[data-dshapi] .da-price {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
  text-align: right;
  flex: 0 0 auto;
}

[data-dshapi] .da-price-main {
  font-family: var(--da-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--da-ink);
  white-space: nowrap;
}

[data-dshapi] .da-price-sub {
  font-size: 10px;
  color: var(--da-ink-4);
  white-space: nowrap;
}

/* --------------------------------------------------------------- switch */

[data-dshapi] .da-switch {
  position: relative;
  flex: 0 0 auto;
  width: 30px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: var(--da-border-2);
  cursor: pointer;
  transition: background 160ms ease;
}

[data-dshapi] .da-switch[aria-checked="true"] { background: var(--da-accent); }

[data-dshapi] .da-switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--dsw-alias-switch-thumb, #ffffff);
  box-shadow: 0 1px 2px var(--dsw-alias-bg-mask-2, rgba(15, 17, 21, 0.24));
  transition: transform 160ms ease;
}

[data-dshapi] .da-switch[aria-checked="true"]::after { transform: translateX(12px); }

/* --------------------------------------------------------------- alerts */

[data-dshapi] .da-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 10px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-1);
  background: var(--da-inset);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--da-ink-2);
}

[data-dshapi] .da-alert.is-error {
  border-color: color-mix(in oklab, var(--da-bad) 28%, transparent);
  background: color-mix(in oklab, var(--da-bad) 8%, transparent);
  color: var(--da-bad);
}
[data-dshapi] .da-alert.is-warn {
  border-color: color-mix(in oklab, var(--da-warn) 28%, transparent);
  background: color-mix(in oklab, var(--da-warn) 8%, transparent);
  color: var(--da-warn);
}
[data-dshapi] .da-alert.is-good {
  border-color: color-mix(in oklab, var(--da-good) 26%, transparent);
  background: color-mix(in oklab, var(--da-good) 8%, transparent);
  color: var(--da-good);
}

[data-dshapi] .da-alert-body { flex: 1; min-width: 0; word-break: break-word; }

/* ------------------------------------------------------------- findings */

[data-dshapi] .da-check {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 0;
  border-bottom: 1px solid var(--da-separator);
}
[data-dshapi] .da-check:last-child { border-bottom: none; }

[data-dshapi] .da-check-mark {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  margin-top: 1px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  font-size: 10px;
  font-weight: 700;
}

[data-dshapi] .da-check-mark.is-ok { background: color-mix(in oklab, var(--da-good) 16%, transparent); color: var(--da-good); }
[data-dshapi] .da-check-mark.is-warn { background: color-mix(in oklab, var(--da-warn) 16%, transparent); color: var(--da-warn); }
[data-dshapi] .da-check-mark.is-bad { background: color-mix(in oklab, var(--da-bad) 14%, transparent); color: var(--da-bad); }

[data-dshapi] .da-check-body { flex: 1; min-width: 0; }
[data-dshapi] .da-check-label { font-size: 12px; font-weight: 500; color: var(--da-ink); }
[data-dshapi] .da-check-detail { font-size: 11px; color: var(--da-ink-3); word-break: break-word; }

/* ---------------------------------------------------------------- table */

[data-dshapi] .da-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
}

[data-dshapi] .da-table th {
  text-align: left;
  font-weight: 500;
  color: var(--da-ink-3);
  padding: 4px 6px;
  border-bottom: 1px solid var(--da-separator);
  white-space: nowrap;
}

[data-dshapi] .da-table td {
  padding: 5px 6px;
  border-bottom: 1px solid var(--da-separator);
  color: var(--da-ink-2);
  vertical-align: top;
}

[data-dshapi] .da-table tr:last-child td { border-bottom: none; }
[data-dshapi] .da-table td.is-mono { font-family: var(--da-mono); font-size: 11px; color: var(--da-ink); }
[data-dshapi] .da-table td.is-num { text-align: right; font-variant-numeric: tabular-nums; }

/* ----------------------------------------------------------------- bars */

[data-dshapi] .da-bars {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 4px;
  height: 52px;
  padding-top: 4px;
}

[data-dshapi] .da-bar {
  flex: 1;
  max-width: 26px;
  min-height: 2px;
  border-radius: 3px 3px 1px 1px;
  background: color-mix(in oklab, var(--da-chart) 48%, transparent);
  transition: background 140ms ease;
}

[data-dshapi] .da-bar:hover { background: var(--da-chart); }

[data-dshapi] .da-bar-axis {
  display: flex;
  justify-content: space-between;
  font-size: 10px;
  color: var(--da-ink-4);
  margin-top: 2px;
}

/* -------------------------------------------------------------- skeleton */

[data-dshapi] .da-skel {
  border-radius: var(--da-radius-md);
  background: var(--da-skeleton);
  animation: da-pulse 1.4s ease-in-out infinite;
}

@keyframes da-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}

@keyframes da-spin {
  to { transform: rotate(360deg); }
}

/* ------------------------------------------------------- narrow panel
 *
 * The settings pane is often 560–720px wide (the host's sidebar takes the rest). Model rows pack an
 * id, capability chips, a context badge, a price column and a switch onto one line, so below these
 * widths the row has to become two lines instead of squeezing the price out of the card.
 */
@media (max-width: 720px) {
  [data-dshapi] .da-hero-top,
  [data-dshapi] .da-card-head,
  [data-dshapi] .da-row,
  [data-dshapi] .da-alert,
  [data-dshapi] .da-check {
    flex-wrap: wrap;
  }
  [data-dshapi] .da-model-spacer { display: none; }
  [data-dshapi] .da-price {
    flex-direction: row;
    align-items: baseline;
    gap: 6px;
    text-align: left;
  }
}

@media (max-width: 560px) {
  /* The model card: id and switch on the first line, facts and price on the second. */
  [data-dshapi] .da-model-head { flex-wrap: wrap; }
  [data-dshapi] .da-model-head > :last-child { margin-left: auto; }
  [data-dshapi] .da-model-facts { gap: 4px; }
  [data-dshapi] .da-tabs { overflow-x: auto; scrollbar-width: thin; }
  [data-dshapi] .da-tab { flex: 0 0 auto; }
  /* Tables scroll inside their card instead of widening the whole pane. */
  [data-dshapi] .da-table-wrap {
    overflow-x: auto;
    margin-inline: -2px;
    padding-inline: 2px;
  }
  [data-dshapi] .da-table { min-width: 420px; }
  [data-dshapi] .da-hero-value { font-size: 24px; }
}

@media (prefers-reduced-motion: reduce) {
  [data-dshapi] .da-skel { animation: none; }
  [data-dshapi] .da-meter-fill { transition: none; }
  [data-dshapi] .da-disclosure-chevron { transition: none; }
}

/* ---------------------------------------------------------------- toasts */

[data-dshapi] .da-toasts {
  position: sticky;
  bottom: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  z-index: 4;
}

[data-dshapi] .da-toast {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: var(--da-radius-sm);
  background: var(--dsw-alias-toast-bg, #1f2328);
  color: var(--dsw-alias-toast-label, #ffffff);
  font-size: 11.5px;
  box-shadow: 0 4px 14px var(--dsw-alias-bg-mask-1, rgba(15, 17, 21, 0.18));
}

/* White type on the state-error tint fell to 2.8:1 in dark mode; the filled-surface token keeps it
   above 7:1 in both themes. */
[data-dshapi] .da-toast.is-bad { background: var(--da-toast-bad-bg); color: #ffffff; }

/* ----------------------------------------------------------- login view */

[data-dshapi] .da-login {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: var(--da-radius-lg);
  border: 1px solid var(--da-border-1);
  background: var(--da-card);
}

[data-dshapi] .da-login-title { font-size: 14px; font-weight: 600; color: var(--da-ink); }
[data-dshapi] .da-login-sub { font-size: 11.5px; color: var(--da-ink-3); line-height: 1.55; }

/* --------------------------------------------------------- sidebar card */

/* Recent plugin events (diagnostics → 最近事件). Monospace time, one line per event. */
[data-dshapi] .da-events {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 200px;
  overflow-y: auto;
}
[data-dshapi] .da-event {
  display: grid;
  grid-template-columns: 6px 62px minmax(0, 1fr);
  align-items: baseline;
  gap: 6px;
  font-size: 11px;
  line-height: 1.5;
}
[data-dshapi] .da-event-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--da-ok, #2ea043);
  align-self: center;
}
[data-dshapi] .da-event-dot.is-warn { background: var(--da-warn, #d29922); }
[data-dshapi] .da-event-time {
  color: var(--da-ink-3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
[data-dshapi] .da-event-text {
  color: var(--da-ink-2);
  overflow-wrap: anywhere;
}

/* Sign-in helper links: 忘记密码 / 去注册. Kept as a row so they read as two exits, not as prose. */
[data-dshapi] .da-signin-links {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  align-items: baseline;
  font-size: 12px;
}
[data-dshapi] .da-link {
  color: var(--da-link);
  text-decoration: none;
  border-bottom: 1px solid color-mix(in oklab, var(--da-link) 35%, transparent);
}
[data-dshapi] .da-link:hover { border-bottom-color: var(--da-link); }
[data-dshapi] .da-link:focus-visible {
  outline: 2px solid var(--da-focus);
  outline-offset: 2px;
  border-radius: 3px;
}

[data-dshapi] .da-sidebar {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-1);
  background: transparent;
  color: var(--da-ink-2);
  font-family: inherit;
  font-size: inherit;
  font-variant-numeric: inherit;
  font-size: 11.5px;
  cursor: pointer;
  text-align: left;
  transition: background 140ms ease;
}

[data-dshapi] .da-sidebar:hover { background: var(--da-hover); }
[data-dshapi] .da-sidebar-value {
  margin-left: auto;
  font-family: var(--da-mono);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--da-ink);
}
[data-dshapi] .da-sidebar-value.is-low { color: var(--da-warn); }
[data-dshapi] .da-sidebar-value.is-empty { color: var(--da-bad); }

/* --------------------------------------------------------- composer pill */

[data-dshapi] .da-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid var(--da-border-2);
  background: var(--da-tile);
  color: var(--da-ink-2);
  font-family: inherit;
  font-size: inherit;
  font-variant-numeric: inherit;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 140ms ease, color 140ms ease;
}

[data-dshapi] .da-pill:hover { background: var(--da-hover-solid); color: var(--da-ink); }
[data-dshapi] .da-pill.is-warn { color: var(--da-warn); border-color: color-mix(in oklab, var(--da-warn) 40%, transparent); }
[data-dshapi] .da-pill.is-bad { color: var(--da-bad); border-color: color-mix(in oklab, var(--da-bad) 40%, transparent); }

[data-dshapi] .da-nudge {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: var(--da-radius-sm);
  border: 1px solid color-mix(in oklab, var(--da-warn) 30%, transparent);
  background: color-mix(in oklab, var(--da-warn) 8%, transparent);
  color: var(--da-ink-2);
  font-size: 11.5px;
}

[data-dshapi] :is(
  button,
  summary,
  a[href],
  input,
  textarea,
  select,
  .da-btn,
  .da-tab,
  .da-filter,
  .da-switch,
  .da-sidebar,
  .da-pill,
  .da-card-toggle,
  .da-disclosure-summary
):focus-visible {
  outline: 2px solid var(--da-focus);
  outline-offset: 2px;
}

/* The search field is borderless inside its pill, so the ring belongs on the container — killing the
   input's own outline without replacing it left the search box as the one control with no focus. */
[data-dshapi] .da-search input:focus-visible {
  outline: none;
}
[data-dshapi] .da-search:focus-within {
  border-color: var(--da-accent);
  box-shadow: 0 0 0 2px color-mix(in oklab, var(--da-accent) 22%, transparent);
}

[data-dshapi] .da-toast button:focus-visible {
  outline-color: currentColor;
}

[data-dshapi] .da-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
`;

    function installStyles(doc) {
      if (!doc || typeof doc.getElementById !== "function") return () => {};
      const existing = doc.getElementById(STYLE_ID);
      if (existing) return () => {};
      const style = doc.createElement("style");
      style.id = STYLE_ID;
      style.textContent = STYLES_CSS;
      (doc.head || doc.documentElement).appendChild(style);
      return () => {
        try { style.remove(); } catch { /* the document is going away anyway */ }
      };
    }

    // ---------------------------------------------------------------- icons

    function Svg({ size = 15, className, style, children }) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 16 16",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.5,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          className,
          style,
          "aria-hidden": "true",
          focusable: "false",
        },
        children,
      );
    }

    function NewApiIcon({ size = 16 }) {
      return h(
        "svg",
        { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true", focusable: "false" },
        h("rect", { x: 1.5, y: 3, width: 13, height: 10, rx: 2.5, stroke: "currentColor", strokeWidth: 1.4 }),
        h("path", { d: "M4.5 7.6h2M4.5 10.2h4.5M9.2 7.6h2.3" , stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" }),
      );
    }

    function IconRefresh({ size = 14, spinning = false }) {
      return h(
        "svg",
        {
          width: size, height: size, viewBox: "0 0 16 16", fill: "none",
          stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round",
          "aria-hidden": "true", focusable: "false",
          style: spinning ? { animation: "da-spin 0.9s linear infinite" } : undefined,
        },
        h("path", { d: "M13.2 8a5.2 5.2 0 1 1-1.5-3.7" }),
        h("path", { d: "M13.4 2.6v3.2h-3.2" }),
      );
    }

    function IconSearch({ size = 14 }) {
      return h(Svg, { size }, h("circle", { cx: 7, cy: 7, r: 4.4 }), h("path", { d: "M10.4 10.4 14 14" }));
    }

    function IconCheck({ size = 12 }) {
      return h(Svg, { size }, h("path", { d: "M3 8.4 6.2 11.6 13 4.8" }));
    }

    function IconClose({ size = 12 }) {
      return h(Svg, { size }, h("path", { d: "M4 4l8 8M12 4l-8 8" }));
    }

    function IconCopy({ size = 13 }) {
      return h(
        Svg,
        { size },
        h("rect", { x: 5.5, y: 5.5, width: 8, height: 8, rx: 2 }),
        h("path", { d: "M10.5 5.5v-1a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h1" }),
      );
    }

    function IconEye({ size = 14, open = false }) {
      return open
        ? h(Svg, { size }, h("path", { d: "M1.6 8S4 3.6 8 3.6 14.4 8 14.4 8 12 12.4 8 12.4 1.6 8 1.6 8Z" }), h("circle", { cx: 8, cy: 8, r: 2 }))
        : h(Svg, { size }, h("path", { d: "M6.2 3.9A6.6 6.6 0 0 1 8 3.6c4 0 6.4 4.4 6.4 4.4a13 13 0 0 1-2 2.6" }), h("path", { d: "M4 5.2A12.6 12.6 0 0 0 1.6 8S4 12.4 8 12.4c.9 0 1.7-.2 2.4-.6" }), h("path", { d: "M2.4 2.4l11.2 11.2" }));
    }

    function IconExternal({ size = 13 }) {
      return h(Svg, { size }, h("path", { d: "M9 2.6h4.4V7" }), h("path", { d: "M13.4 2.6 7.6 8.4" }), h("path", { d: "M11.4 9.6v2.6a2 2 0 0 1-2 2H4.2a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2.6" }));
    }

    function IconKey({ size = 14 }) {
      return h(Svg, { size }, h("circle", { cx: 5.4, cy: 5.4, r: 2.9 }), h("path", { d: "M7.5 7.5 13.4 13.4" }), h("path", { d: "M10.8 10.8 12 9.6M12.4 12.4l1.2-1.2" }));
    }

    function IconAlert({ size = 14 }) {
      return h(Svg, { size }, h("path", { d: "M8 2.8 14.2 13H1.8L8 2.8Z" }), h("path", { d: "M8 6.6v3" }), h("circle", { cx: 8, cy: 11.3, r: 0.6, fill: "currentColor", stroke: "none" }));
    }

    function IconInfo({ size = 14 }) {
      return h(Svg, { size }, h("circle", { cx: 8, cy: 8, r: 6 }), h("path", { d: "M8 7.2v3.6" }), h("circle", { cx: 8, cy: 5.4, r: 0.6, fill: "currentColor", stroke: "none" }));
    }

    function IconCoins({ size = 14 }) {
      return h(
        Svg,
        { size },
        h("ellipse", { cx: 8, cy: 4.4, rx: 5, ry: 2.2 }),
        h("path", { d: "M3 4.4v3.2c0 1.2 2.2 2.2 5 2.2s5-1 5-2.2V4.4" }),
        h("path", { d: "M3 7.6v3.2c0 1.2 2.2 2.2 5 2.2s5-1 5-2.2V7.6" }),
      );
    }

    function IconChart({ size = 14 }) {
      return h(Svg, { size }, h("path", { d: "M2.6 13.4V9M6.2 13.4V4.6M9.8 13.4V7.4M13.4 13.4V2.6" }));
    }

    function IconLogout({ size = 14 }) {
      return h(Svg, { size }, h("path", { d: "M6.4 13.4H4a2 2 0 0 1-2-2V4.6a2 2 0 0 1 2-2h2.4" }), h("path", { d: "M10.4 11 13.4 8l-3-3" }), h("path", { d: "M13.4 8H6.4" }));
    }

    function IconGift({ size = 14 }) {
      return h(Svg, { size }, h("rect", { x: 2.4, y: 6.4, width: 11.2, height: 7.2, rx: 1.6 }), h("path", { d: "M1.6 6.4h12.8v-2H1.6z" }), h("path", { d: "M8 4.4v9.2" }), h("path", { d: "M8 4.4S6.8 1.6 5.2 2.2C4 2.6 4.4 4.4 8 4.4Z" }), h("path", { d: "M8 4.4s1.2-2.8 2.8-2.2C12 2.6 11.6 4.4 8 4.4Z" }));
    }

    function IconShield({ size = 14 }) {
      return h(Svg, { size }, h("path", { d: "M8 2 13 4v4.2c0 3-2.1 5-5 5.8-2.9-.8-5-2.8-5-5.8V4l5-2Z" }), h("path", { d: "M6.2 8 7.6 9.4 10.2 6.6" }));
    }

    function IconChevron({ size = 12, open = false }) {
      return h(
        Svg,
        { size, style: { transform: open ? "rotate(90deg)" : "none", transition: "transform 140ms ease" } },
        h("path", { d: "M6 3.6 10.4 8 6 12.4" }),
      );
    }
  
    // ----------------------------------------------------------- primitives

    function Button({ variant = "default", size = "md", block = false, className, children, ...rest }) {
      const classes = ["da-btn"];
      if (variant === "primary") classes.push("is-primary");
      else if (variant === "ghost") classes.push("is-ghost");
      else if (variant === "danger") classes.push("is-danger");
      if (size === "sm") classes.push("is-sm");
      if (block) classes.push("is-block");
      if (className) classes.push(className);
      return h("button", { type: "button", className: classes.join(" "), ...rest }, children);
    }

    function TextField({ label, hint, leading, trailing, mono = false, size = "md", className, ...rest }) {
      const classes = ["da-input"];
      if (mono) classes.push("is-mono");
      if (size === "sm") classes.push("is-sm");
      if (className) classes.push(className);
      return h(
        "label",
        { className: "da-field" },
        label === undefined ? null : h("span", { className: "da-label" }, label),
        h(
          "span",
          { className: "da-inline" },
          leading === undefined ? null : leading,
          h("input", { className: classes.join(" "), ...rest }),
          trailing === undefined ? null : trailing,
        ),
        hint === undefined || hint === "" ? null : h("span", { className: "da-hint" }, hint),
      );
    }

    function Alert({ tone = "info", title, children, action, onDismiss }) {
      const classes = ["da-alert"];
      if (tone === "error") classes.push("is-error");
      else if (tone === "warn") classes.push("is-warn");
      else if (tone === "good") classes.push("is-good");
      return h(
        "div",
        { className: classes.join(" "), role: tone === "error" ? "alert" : "status" },
        tone === "error" ? h(IconAlert, { size: 14 })
          : tone === "good" ? h(IconCheck, { size: 13 })
            : h(IconInfo, { size: 14 }),
        h(
          "div",
          { className: "da-alert-body" },
          title === undefined ? null : h("div", { style: { fontWeight: 600, marginBottom: 2 } }, title),
          children,
        ),
        action === undefined ? null : action,
        onDismiss === undefined ? null
          : h(Button, { variant: "ghost", size: "sm", onClick: onDismiss, "aria-label": "关闭" }, h(IconClose, { size: 11 })),
      );
    }

    function Chip({ tone = "default", children, title }) {
      const classes = ["da-chip"];
      if (tone !== "default") classes.push(`is-${tone}`);
      return h("span", { className: classes.join(" "), title }, children);
    }

    function Switch({ checked, onChange, label, disabled }) {
      return h("button", {
        type: "button",
        role: "switch",
        "aria-checked": checked ? "true" : "false",
        "aria-label": label,
        disabled,
        className: "da-switch",
        onClick: () => onChange(!checked),
      });
    }

    function Card({ title, note, noteTone, actions, collapsible = false, open = true, onToggle, children, className }) {
      const noteNode = note === undefined
        ? null
        : h("span", { className: ["da-card-note", noteTone ? `is-${noteTone}` : ""].filter(Boolean).join(" ") }, note);

      const head = collapsible
        ? h(
          "button",
          {
            type: "button",
            className: "da-card-toggle",
            "aria-expanded": open ? "true" : "false",
            onClick: onToggle,
          },
          h("span", { className: "da-card-title" }, title, noteNode),
          h("span", { className: "da-card-chevron", "aria-hidden": "true" }, h(IconChevron, { size: 12, open })),
        )
        : title === undefined && actions === undefined
          ? null
          : h(
            "div",
            { className: "da-card-head" },
            h("div", { className: "da-card-title" }, title, noteNode),
            actions === undefined ? null : h("div", { className: "da-inline" }, actions),
          );

      return h(
        "section",
        { className: ["da-card", className].filter(Boolean).join(" ") },
        head,
        collapsible && !open ? null : children,
      );
    }

    function Toasts({ items, onDismiss }) {
      if (items.length === 0) return null;
      return h(
        "div",
        { className: "da-toasts", "aria-live": "polite" },
        items.map((item) => h(
          "div",
          { key: item.id, className: item.tone === "bad" ? "da-toast is-bad" : "da-toast" },
          item.tone === "bad" ? h(IconAlert, { size: 13 }) : h(IconCheck, { size: 12 }),
          h("span", { style: { flex: 1, minWidth: 0 } }, item.text),
          h("button", {
            type: "button",
            onClick: () => onDismiss(item.id),
            "aria-label": "关闭",
            style: { background: "transparent", border: "none", borderRadius: 4, color: "inherit", cursor: "pointer", opacity: 0.7, padding: 0, display: "flex" },
          }, h(IconClose, { size: 11 })),
        )),
      );
    }

    function Skeleton() {
      return h(
        "div",
        { className: "da-root", "aria-busy": "true", "aria-label": "正在读取账户" },
        h("div", { className: "da-skel", style: { height: 96 } }),
        h("div", { className: "da-skel", style: { height: 30, borderRadius: 10 } }),
        h("div", { className: "da-skel", style: { height: 132 } }),
        h("div", { className: "da-skel", style: { height: 88 } }),
      );
    }

    /** The exact block a user has to paste; kept in one place so the panel and the docs agree. */
    const UNCONFIGURED_SNIPPET = [
      "- id: llm-dshapi",
      "  config:",
      '    apiBase: "https://你的站点"',
    ].join("\n");

    /** Failure codes that mean "the credentials are wrong", i.e. where a reset link helps. */
    const AUTH_PROBLEM_CODES = new Set([
      "login_rejected", // the gateway refused the credentials (see gateways/newapi/api.js)
      "invalid_password",
      "invalid_username",
      "wrong_password",
      "auth",
      "unauthorized",
    ]);

    // ------------------------------------------------------------- sign-in

    function SignInView({ state, error, onAuth, onSaveSite }) {
      const [inlineSite, setInlineSite] = useState("");
      const [inlineBusy, setInlineBusy] = useState(false);
      const saveInlineSite = async () => {
        const next = inlineSite.trim();
        if (next === "" || !onSaveSite) return;
        setInlineBusy(true);
        try {
          const ok = await onSaveSite(next);
          if (ok) setInlineSite("");
        } finally {
          setInlineBusy(false);
        }
      };
      const [username, setUsername] = useState("");
      const [password, setPassword] = useState("");
      const [busy, setBusy] = useState(false);
      const [problem, setProblem] = useState("");
      /** Code of the last failure, so "去重置密码" appears only when the password is the problem. */
      const [problemTone, setProblemTone] = useState("");
      const [showPassword, setShowPassword] = useState(false);
      const expired = state !== null && state !== undefined && state.expired === true;
      /**
       * Recovery, in the same card. `null` means "not in recovery", so the sign-in form is
       * untouched until asked; the site mails a token and we take it back here.
       */
      const [reset, setReset] = useState(null);

      const openReset = () => {
        setProblem("");
        setReset({ step: "email", busy: false, message: "", error: "", token: "", password: "" });
      };

      const sendReset = async () => {
        if (reset === null || reset.busy) return;
        if (username.trim() === "") {
          setReset({ ...reset, error: "先填上面的用户名或邮箱，重置链接会发到它绑定的邮箱" });
          return;
        }
        setReset({ ...reset, busy: true, error: "" });
        try {
          const result = await call("/password/forgot", { method: "POST", body: { email: username.trim() } });
          setReset((prev) => ({ ...prev, busy: false, step: "token", message: (result && result.message) || "重置链接已发出。" }));
        } catch (failure) {
          setReset((prev) => ({ ...prev, busy: false, error: failure instanceof Error ? failure.message : String(failure) }));
        }
      };

      const submitReset = async () => {
        if (reset === null || reset.busy) return;
        setReset({ ...reset, busy: true, error: "" });
        try {
          const result = await call("/password/reset", {
            method: "POST",
            body: { email: username.trim(), token: reset.token.trim(), newPassword: reset.password },
          });
          setReset(null);
          setPassword("");
          toastStore.push((result && result.message) || "重置成功，用新密码登录即可");
        } catch (failure) {
          setReset((prev) => ({ ...prev, busy: false, error: failure instanceof Error ? failure.message : String(failure) }));
        }
      };

      const submit = async () => {
        if (busy) return;
        if (username.trim() === "") { setProblem("请输入用户名或邮箱"); return; }
        if (password === "") { setProblem("请输入密码"); return; }
        setBusy(true);
        setProblem("");
        setProblemTone("");
        try {
          await onAuth({ username: username.trim(), password });
          setPassword("");
        } catch (failure) {
          setProblem(failure instanceof Error ? failure.message : String(failure));
          setProblemTone(failure && failure.code ? String(failure.code) : "");
        } finally {
          setBusy(false);
        }
      };

      const host = hostLabel(state && state.apiBase);

      return h(
        "div",
        { className: "da-root" },
        h(
          "div",
          { className: "da-login" },
          h("div", { className: "da-login-title" }, expired ? "登录已过期，重新登录一次" : "登录你的中转站"),
          h(
            "div",
            { className: "da-login-sub" },
            expired
              ? "站点撤销了这个刷新凭据（可能改过密码或在别处退出了登录）。用同一个账号再登录一次即可，已创建的令牌还能继续用。"
              : "用站点自己的账号密码登录。插件会自动建一个名为 " + ((state && state.keyName) || "dsh")
                + " 的令牌，并同步模型目录；密码只用于这一次登录，不会存下来。",
          ),
          host === "" ? null : h("div", { className: "da-hero-host" }, host),
          state && state.unconfigured === true
            ? h(Alert, {
              tone: "warn",
              title: "还没设置你的中转站地址",
              action: h(Button, {
                size: "sm",
                variant: "ghost",
                onClick: () => copyText(UNCONFIGURED_SNIPPET),
              }, "复制配置"),
            }, [
              h("div", null,
                "下面这个地址是示例占位值，登录不会成功。请在你的 profile 配置里把它换成自己的站点："),
              h("div", { className: "da-hint", style: { marginTop: "6px" } },
                "文件 ~/.dsh/profiles/<profile>/cordis.patch.yml（若内容是 []，先删掉那一行）"),
              h("pre", {
                className: "da-snippet",
                style: {
                  margin: "6px 0 0", padding: "8px 10px", borderRadius: "6px",
                  background: "rgba(127,127,127,.12)", fontSize: "11px", overflowX: "auto",
                },
              }, UNCONFIGURED_SNIPPET),
              h("div", { className: "da-hint", style: { marginTop: "6px" } },
                "改完重启 DSH，再回到这里登录。也可以直接在下面填，不用改文件："),
              h("div", { className: "da-inline", style: { marginTop: "6px" } },
                h(TextField, {
                  label: "站点地址",
                  value: inlineSite,
                  placeholder: "https://relay.example.com",
                  onChange: (event) => setInlineSite(event.target.value),
                  onKeyDown: (event) => { if (event.key === "Enter") saveInlineSite(); },
                }),
                h(Button, {
                  size: "sm",
                  variant: "primary",
                  disabled: inlineBusy || inlineSite.trim() === "",
                  onClick: saveInlineSite,
                }, inlineBusy ? "保存中…" : "保存")),
            ])
            : null,
          h(TextField, {
            label: "用户名或邮箱",
            value: username,
            autoComplete: "username",
            placeholder: "站点上的账号",
            onChange: (event) => setUsername(event.target.value),
            onKeyDown: (event) => { if (event.key === "Enter") submit(); },
          }),
          h(TextField, {
            label: "密码",
            value: password,
            type: showPassword ? "text" : "password",
            autoComplete: "current-password",
            placeholder: "站点登录密码",
            onChange: (event) => setPassword(event.target.value),
            onKeyDown: (event) => { if (event.key === "Enter") submit(); },
            trailing: h(
              "button",
              {
                type: "button",
                onClick: () => setShowPassword((value) => !value),
                "aria-label": showPassword ? "隐藏密码" : "显示密码",
                style: { background: "none", border: "none", borderRadius: 4, color: "var(--da-ink-3)", cursor: "pointer", display: "flex", padding: 0 },
              },
              h(IconEye, { size: 14, open: showPassword }),
            ),
          }),
          // A rejected sign-in gets an action, not just a sentence: the two failures people actually
          // hit here are "wrong password" (reset it) and "not registered" (register).
          reset === null
            ? (problem === "" ? null : h(Alert, {
              tone: "error",
              action: AUTH_PROBLEM_CODES.has(problemTone) && state && state.resetPasswordUrl
                ? h(Button, {
                  size: "sm",
                  variant: "ghost",
                  onClick: openReset,
                }, "去重置密码")
                : undefined,
            }, problem))
            : null,
          error === "" ? null : h(Alert, { tone: "warn" }, error),
          reset === null
            ? h(Button, { variant: "primary", block: true, disabled: busy, onClick: submit }, busy ? "登录中…" : "登录")
            : [
              h("div", { className: "da-login-title", style: { marginTop: 4 } }, "找回密码"),
              reset.step === "email"
                ? [
                  h("div", { className: "da-hint" },
                    "重置链接会发到账号绑定的邮箱。站点不会告诉插件这个地址是否存在，所以「已发出」对两种情况都一样。"),
                  h(Button, { variant: "primary", block: true, disabled: reset.busy, onClick: sendReset },
                    reset.busy ? "正在发送…" : "发送重置链接"),
                ]
                : [
                  h(Alert, { tone: "ok", title: "重置链接已发出" },
                    reset.message || "如果这个账号存在，重置链接已经发出去了。"),
                  h(TextField, {
                    label: "邮件里的重置码",
                    hint: "整条链接粘进来也行，插件会自己取 token=",
                    value: reset.token,
                    autoComplete: "one-time-code",
                    onChange: (event) => setReset({ ...reset, token: event.target.value }),
                  }),
                  h(TextField, {
                    label: "想设的新密码（可选）",
                    hint: "这个站点的重置可能只给你发一个新密码；那样就留空，用邮件里的那个登录",
                    type: "password",
                    value: reset.password,
                    autoComplete: "new-password",
                    onChange: (event) => setReset({ ...reset, password: event.target.value }),
                  }),
                  h(Button, {
                    variant: "primary",
                    block: true,
                    disabled: reset.busy || reset.token.trim() === "",
                    onClick: submitReset,
                  }, reset.busy ? "正在提交…" : "提交重置码"),
                ],
              reset.error === "" ? null : h(Alert, { tone: "error" }, reset.error),
              h(Button, { variant: "ghost", block: true, onClick: () => { setReset(null); setProblem(""); } }, "返回登录"),
            ],
          reset === null
            ? h(
              "div",
              { className: "da-signin-links" },
              // The in-panel flow first: it is the same two steps, without a tab switch.
              h("button", { type: "button", className: "da-link", onClick: openReset }, "忘记密码？"),
              // The site's own page stays reachable: an operator may have enabled recovery there but
              // put a captcha in front of it, which this flow cannot pass.
              state && state.resetPasswordUrl
                ? h("a", {
                  className: "da-link",
                  href: state.resetPasswordUrl,
                  target: "_blank",
                  rel: "noopener noreferrer",
                }, "去站点重置")
                : null,
              state && state.site && state.site.registerEnabled === true
                ? h("a", {
                  className: "da-link",
                  href: `${String((state && state.apiBase) || "").replace(/\/+$/, "")}/register`,
                  target: "_blank",
                  rel: "noopener noreferrer",
                }, "还没有账号？去注册")
                : h("span", { className: "da-hint" }, "没有账号？这个站点关着自助注册，找站点管理员开一个。"),
            )
            : null,
          reset === null
            ? h(
              "div",
              { className: "da-hint", style: { marginTop: "6px" } },
              "插件不代改密码、也不代注册。改完密码回来用新密码登录，已建的令牌照旧可用。",
            )
            : null,
        ),
      );
    }

    // ---------------------------------------------------------------- hero

    /** What the hero, the pill and the sidebar all need from one status payload. */
    function balanceOf(state) {
      const moneyInfo = (state && state.money) || {};
      const perUnit = num(moneyInfo.quotaPerUnit) > 0 ? num(moneyInfo.quotaPerUnit) : 500000;
      const rate = num(moneyInfo.rate) > 0 ? num(moneyInfo.rate) : 1;
      const quota = num(state && state.quota);
      const used = num(state && state.usedQuota);
      const credit = Number.isFinite(quota) ? (quota / perUnit) * rate : Number.NaN;
      const spent = Number.isFinite(used) ? (used / perUnit) * rate : Number.NaN;
      const total = Number.isFinite(credit) && Number.isFinite(spent) ? credit + spent : Number.NaN;
      return {
        symbol: typeof moneyInfo.symbol === "string" ? moneyInfo.symbol : "",
        credit,
        spent,
        known: Number.isFinite(credit),
        // Only a *known* balance can be low or empty; an unknown one is unknown.
        share: Number.isFinite(total) && total > 0 ? Math.min(1, credit / total) : Number.NaN,
        low: Number.isFinite(credit) && credit > 0 && credit < 1,
        empty: Number.isFinite(credit) && credit <= 0,
      };
    }

    function HeroSummary({ state, busy, onRefresh, onOpenSettings }) {
      const safeState = state || {};
      const moneyInfo = safeState.money || {};
      const symbol = moneyInfo.symbol || "";
      const { credit, spent, known: hasQuota, share, low, empty } = balanceOf(safeState);
      const siteName = safeState.site && safeState.site.name ? safeState.site.name : "New API";
      const requestCount = num(safeState.requestCount);
      const models = listOf(safeState.models && safeState.models.models);

      return h(
        "section",
        { className: "da-hero" },
        h(
          "div",
          { className: "da-hero-top" },
          h(
            "div",
            { className: "da-hero-id" },
            h(NewApiIcon, { size: 16 }),
            h(
              "div",
              { style: { minWidth: 0 } },
              h("div", { className: "da-hero-name" }, siteName),
              h("div", { className: "da-hero-host", title: safeState.apiBase }, hostLabel(safeState.apiBase)),
            ),
          ),
          h(
            "div",
            { className: "da-inline" },
            h(Button, {
              variant: "ghost", size: "sm", onClick: onRefresh, disabled: busy,
              title: "刷新账户与模型", "aria-label": "刷新账户与模型",
            }, h(IconRefresh, { spinning: busy })),
            onOpenSettings === undefined ? null
              : h(Button, {
                variant: "ghost", size: "sm", onClick: onOpenSettings,
                title: "打开站点控制台", "aria-label": "打开站点控制台",
              }, h(IconExternal, { size: 12 })),
          ),
        ),
        h(
          "div",
          { className: "da-amount" },
          h("span", { className: "da-amount-value" }, hasQuota ? `${symbol}${splitMoney(credit)}` : "—"),
          h("span", { className: "da-amount-unit" },
            hasQuota
              ? `剩余额度 · 已用 ${symbol}${splitMoney(spent)}`
              : "额度读取失败"),
        ),
        Number.isFinite(share)
          ? h("div", { className: "da-meter", role: "presentation" },
            h("div", {
              className: `da-meter-fill${empty ? " is-empty" : low ? " is-low" : ""}`,
              style: { width: `${Math.max(3, Math.round(share * 100))}%` },
            }))
          : null,
        h(
          "div",
          { className: "da-hero-facts" },
          h("span", { className: "da-hero-fact" }, "账号 ", h("strong", null, safeState.username || "—")),
          h("span", { className: "da-hero-fact" }, "分组 ", h("strong", null, safeState.group || "—")),
          h("span", { className: "da-hero-fact" }, "请求 ", h("strong", null, Number.isFinite(requestCount) ? String(requestCount) : "—")),
          h("span", { className: "da-hero-fact" }, "模型 ", h("strong", null, String(models.length))),
        ),
        empty
          ? h(Alert, { tone: "warn", title: "余额为 0" },
            "站点的额度已经用完，任何模型都会拒绝调用。到站点充值后这里会自动恢复，不需要重新登录。")
          : null,
      );
    }

    // ---------------------------------------------------------- models tab

    /** How many model rows the panel shows before the "show all" control appears. */
    const MODEL_PAGE = 12;

    const MODEL_FILTERS = [
      { id: "all", label: "全部" },
      { id: "shown", label: "已显示" },
      { id: "vision", label: "识图" },
      { id: "reasoning", label: "思考" },
      { id: "cheap", label: "低成本" },
    ];

    function ModelRow({ model, shown, pinned, contextOverride, moneyInfo, onToggle, onPin, onSaveContext }) {
      const [editing, setEditing] = useState(false);
      const [draft, setDraft] = useState("");
      if (model === null || model === undefined || typeof model.id !== "string") return null;
      const price = modelPrice(model, moneyInfo);

      const startEdit = () => {
        setDraft(String(contextOverride ?? model.contextWindow ?? ""));
        setEditing(true);
      };

      const commit = async () => {
        const value = Number(draft);
        if (draft.trim() === "") {
          await onSaveContext(model.id, undefined);
          setEditing(false);
          return;
        }
        if (!Number.isFinite(value) || value < 1024) {
          toastStore.push("上下文窗口要大于 1024", "bad");
          return;
        }
        await onSaveContext(model.id, Math.trunc(value));
        setEditing(false);
      };

      return h(
        "div",
        { className: `da-model${shown ? "" : " is-off"}` },
        h(
          "div",
          { className: "da-model-head" },
          h(
            "div",
            { style: { minWidth: 0, flex: 1 } },
            h("div", { className: "da-model-id" }, model.id),
            h(
              "div",
              { className: "da-model-facts", style: { marginTop: 5 } },
              h(Chip, { tone: contextOverride === undefined ? "default" : "accent" },
                Number(model.contextWindow) > 0
                  ? `${tokens(model.contextWindow)} 上下文${contextOverride === undefined ? "" : " · 已改"}`
                  : "上下文未知"),
              model.vision === true ? h(Chip, null, "识图") : null,
              model.reasoning === true ? h(Chip, null, "思考") : null,
              model.tools === true ? h(Chip, null, "工具") : null,
              model.imageOut === true ? h(Chip, null, "出图") : null,
              model.unavailable === true ? h(Chip, { tone: "bad" }, "探测不通") : null,
              h("span", { className: "da-model-spacer" }),
              Number(model.contextWindow) > 0
                ? h("span", { className: "da-hint", title: "这个窗口数字是怎么来的" },
                  contextLabel(model.contextSource) || "未知来源")
                : null,
              h(Button, {
                size: "sm",
                variant: "ghost",
                onClick: () => onPin(model.id, !pinned),
                title: pinned ? "取消置顶" : "置顶",
                "aria-label": pinned ? `取消置顶 ${model.id}` : `置顶 ${model.id}`,
                "aria-pressed": pinned ? "true" : "false",
              }, pinned ? "★" : "☆"),
              h(Button, { size: "sm", variant: "ghost", onClick: startEdit }, "改窗口"),
            ),
          ),
          h(
            "div",
            { className: "da-inline", style: { flex: "0 0 auto", alignItems: "flex-start" } },
            h(
              "div",
              { className: "da-price" },
              h("span", { className: "da-price-main" },
                price.kind === "none" ? "—" : price.kind === "call" ? price.text : `${(moneyInfo && moneyInfo.symbol) || ""}${splitMoney(price.input)}`),
              h("span", { className: "da-price-sub" },
                price.kind === "none" ? "站点未标价"
                  : price.kind === "call" ? "按次计费"
                    : `输出 ${(moneyInfo && moneyInfo.symbol) || ""}${splitMoney(price.output)} / 1M`),
            ),
            h(Switch, { checked: shown, onChange: () => onToggle(model.id, !shown), label: `显示 ${model.id}` }),
          ),
        ),
        model.description === undefined || model.description === ""
          ? null
          : h("div", { className: "da-model-desc", title: model.description }, model.description),
        editing
          ? h(
            "div",
            { className: "da-inline" },
            h("input", {
              className: "da-input is-sm is-mono",
              value: draft,
              inputMode: "numeric",
              "aria-label": `${model.id} 的上下文窗口`,
              onChange: (event) => setDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.key === "Enter") commit();
                if (event.key === "Escape") setEditing(false);
              },
              autoFocus: true,
            }),
            h(Button, { size: "sm", variant: "primary", onClick: commit }, "保存"),
            h(Button, { size: "sm", variant: "ghost", onClick: () => setEditing(false) }, "取消"),
            h("span", { className: "da-hint", style: { flex: 1 } }, "站点给的窗口不准时在这里改；超过真实值会让长会话被上游拒"),
          )
          : null,
      );
    }

    function ModelsTab({ state, pending, onRefreshModels, onSaveVisible, onSavePinned, onSaveContext, onGoRecharge }) {
      const safeState = state || {};
      const snapshot = safeState.models || {};
      // A model without a string `id` cannot be toggled, priced or looked up; dropping it here keeps
      // one malformed row from throwing inside `.sort()` and blanking the whole tab.
      const all = listOf(snapshot.all).filter((model) => typeof model.id === "string");
      const panel = safeState.panel || {};
      const allowlist = listOf(panel.visible).filter((id) => typeof id === "string");
      const pinned = listOf(panel.pinned).filter((id) => typeof id === "string");
      const overrides = panel.contextOverrides !== null && typeof panel.contextOverrides === "object"
        ? panel.contextOverrides
        : {};
      const moneyInfo = safeState.money || {};

      const [query, setQuery] = useState("");
      const [filter, setFilter] = useState(readFilter);
      // A site with 40 models produced a 4500px panel; the first screen should be the cheap ones,
      // not a scroll to the bottom of a dialog.
      const [showAll, setShowAll] = useState(false);

      useEffect(() => {
        try { window.localStorage.setItem(FILTER_KEY, filter); } catch { /* ignore */ }
      }, [filter]);

      // A new query or filter is a new question: start from the short list again.
      useEffect(() => { setShowAll(false); }, [query, filter]);

      const shownIds = useMemo(
        () => new Set(allowlist.length === 0 ? all.map((model) => model.id) : allowlist),
        [allowlist, all],
      );

      const rows = useMemo(() => {
        const pinnedRank = new Map(pinned.map((id, index) => [id, index]));
        const needle = query.trim().toLowerCase();

        const matches = (model) => {
          if (needle !== "") {
            // Search the things a user can actually see and type: the id, the display name, the
            // description and the tags. Matching only id+tags meant typing 克劳德/混元/sonnet style
            // words found nothing even though the row on screen said exactly that.
            const haystack = [
              model.id,
              model.name,
              model.description,
              Array.isArray(model.tags) ? model.tags.join(" ") : "",
            ].filter((part) => typeof part === "string").join(" ").toLowerCase();
            if (!haystack.includes(needle)) return false;
          }
          switch (filter) {
            case "shown": return shownIds.has(model.id);
            case "vision": return model.vision === true;
            case "reasoning": return model.reasoning === true;
            case "cheap": return Number(model.ratio) > 0 && Number(model.ratio) <= 1.2;
            default: return true;
          }
        };

        return all
          .filter(matches)
          .sort((left, right) => {
            const leftPin = pinnedRank.get(left.id);
            const rightPin = pinnedRank.get(right.id);
            if (leftPin !== undefined || rightPin !== undefined) return (leftPin ?? 9999) - (rightPin ?? 9999);
            const leftRatio = Number.isFinite(Number(left.ratio)) ? Number(left.ratio) : Number.MAX_SAFE_INTEGER;
            const rightRatio = Number.isFinite(Number(right.ratio)) ? Number(right.ratio) : Number.MAX_SAFE_INTEGER;
            if (leftRatio !== rightRatio) return leftRatio - rightRatio;
            return String(left.id).localeCompare(String(right.id));
          });
      }, [all, filter, pinned, query, shownIds]);

      const toggle = (id, next) => {
        const current = new Set(allowlist.length === 0 ? all.map((model) => model.id) : allowlist);
        if (next) current.add(id);
        else current.delete(id);
        const ids = [...current];
        // Every model selected is the same as no allowlist; storing the empty list keeps the file
        // small and makes "a new model appeared" behave as expected.
        onSaveVisible(ids.length === all.length ? [] : ids);
      };

      const selectEvery = () => onSaveVisible([]);
      const hideEvery = () => onSaveVisible(all.length === 0 ? [] : [all[0].id]);

      const visibleCount = allowlist.length === 0 ? all.length : allowlist.filter((id) => all.some((model) => model.id === id)).length;

      return h(
        "div",
        { className: "da-stack" },
        snapshot.error
          ? h(Alert, { tone: "warn", title: "模型目录没同步成功" }, String(snapshot.error.message || snapshot.error))
          : null,
        snapshot.needsRecharge === true
          ? h(Alert, {
            tone: "warn",
            title: "余额不足，列不到模型",
            action: h(Button, { size: "sm", onClick: onGoRecharge }, "去充值"),
          }, "站点用一条余额不足的错误回应了模型列表。充值后点右上角的刷新即可。")
          : null,
        h(
          "div",
          { className: "da-search" },
          h(IconSearch, { size: 14 }),
          h("input", {
            value: query,
            placeholder: "搜索模型 id 或标签，例如 claude / 识图",
            "aria-label": "搜索模型",
            onChange: (event) => setQuery(event.target.value),
          }),
          query === ""
            ? null
            : h("button", {
              type: "button",
              onClick: () => setQuery(""),
              "aria-label": "清空搜索",
              style: { background: "none", border: "none", borderRadius: 4, color: "var(--da-ink-3)", cursor: "pointer", display: "flex", padding: 0 },
            }, h(IconClose, { size: 11 })),
        ),
        h(
          "div",
          { className: "da-filters", role: "group", "aria-label": "筛选模型" },
          MODEL_FILTERS.map((option) => h(
            "button",
            {
              key: option.id,
              type: "button",
              className: "da-filter",
              "aria-pressed": filter === option.id ? "true" : "false",
              onClick: () => setFilter(option.id),
            },
            option.label,
          )),
        ),
        h(
          "div",
          { className: "da-row" },
          h("span", { className: "da-hint" },
            `${rows.length} 个模型 · 选择器里显示 ${visibleCount} 个`
            + (rows.length > MODEL_PAGE
              ? ` · 列表${showAll ? "已展开全部" : `只显示前 ${MODEL_PAGE} 个`}`
              : "")),
          h(
            "span",
            { className: "da-inline" },
            rows.length > MODEL_PAGE
              ? h(Button, { size: "sm", variant: "ghost", onClick: () => setShowAll(!showAll) },
                showAll ? "收起" : `显示全部 ${rows.length} 个`)
              : null,
            h(Button, { size: "sm", variant: "ghost", onClick: selectEvery, disabled: pending }, "全选"),
            h(Button, { size: "sm", variant: "ghost", onClick: hideEvery, disabled: pending }, "只留第一个"),
            h(Button, { size: "sm", variant: "ghost", onClick: onRefreshModels, disabled: pending, title: "重新从站点同步模型与价格" },
              h(IconRefresh, { size: 12, spinning: pending }), "刷新"),
          ),
        ),
        rows.length === 0
          ? h("div", { className: "da-hint", style: { padding: "14px 0", textAlign: "center" } },
            all.length === 0 ? "还没有同步到模型。确认已登录且令牌可用，然后点刷新。" : "没有符合筛选的模型。")
          : h("div", { className: "da-models" }, (showAll ? rows : rows.slice(0, MODEL_PAGE)).map((model) => h(ModelRow, {
            key: model.id,
            model,
            shown: shownIds.has(model.id),
            pinned: pinned.includes(model.id),
            contextOverride: overrides[model.id],
            moneyInfo,
            onToggle: toggle,
            onPin: (id, next) => {
              const set = new Set(pinned);
              if (next) set.add(id); else set.delete(id);
              onSavePinned([...set]);
            },
            onSaveContext,
          }))),
        h(
          "div",
          { className: "da-hint" },
          "价格按站点 /api/pricing 的比率换算（每 1M token 的输入/输出）。上下文标签取自站点自己的 tags，"
          + "带 M/K 的那个；站点没标的走兜底值，可以在每行「改窗口」里修正。",
        ),
      );
    }

    // --------------------------------------------------------- account tab

    function ProvisionReport({ steps }) {
      const items = listOf(steps).filter((step) => step && typeof step.label === "string");
      if (items.length === 0) return null;
      return h(
        "div",
        { className: "da-stack", style: { gap: 2 } },
        items.map((step) => h(
          "div",
          { key: step.id, className: "da-check" },
          h("span", {
            className: `da-check-mark ${step.ok ? "is-ok" : step.tone === "warn" ? "is-warn" : "is-bad"}`,
            "aria-hidden": "true",
          }, step.ok ? "✓" : "!"),
          h(
            "div",
            { className: "da-check-body" },
            h("div", { className: "da-check-label" }, step.label),
            step.detail === undefined ? null : h("div", { className: "da-check-detail" }, String(step.detail)),
          ),
        )),
      );
    }

    function AccountTab({
      state,
      pending,
      steps,
      freshSteps = false,
      onDismissFreshSteps,
      onReveal,
      onRebuild,
      onDeleteKey,
      onLogout,
      onOpenConsole,
      onSaveSite,
    }) {
      const safeState = state || {};
      const [revealed, setRevealed] = useState("");
      const [revealing, setRevealing] = useState(false);
      const [editingSite, setEditingSite] = useState(false);
      const [siteDraft, setSiteDraft] = useState("");
      // Destructive actions ask once before running so a stray click never replaces or drops a key.
      const [confirming, setConfirming] = useState("");
      const [stepsOpen, setStepsOpen] = useState(() => Boolean(freshSteps));
      const keyMasked = safeState.keyMasked || "";

      useEffect(() => {
        if (freshSteps) setStepsOpen(true);
      }, [freshSteps]);

      const runSaveSite = async () => {
        const next = siteDraft.trim();
        if (next === "" || !onSaveSite) return;
        const ok = await onSaveSite(next);
        if (ok) { setEditingSite(false); setSiteDraft(""); }
      };

      const reveal = async () => {
        setRevealing(true);
        try {
          const value = await onReveal();
          setRevealed(typeof value === "string" ? value : "");
        } catch (error) {
          toastStore.push(error instanceof Error ? error.message : String(error), "bad");
        } finally {
          setRevealing(false);
        }
      };

      const copy = async (value) => {
        try {
          await navigator.clipboard.writeText(value);
          toastStore.push("已复制到剪贴板");
        } catch {
          toastStore.push("浏览器不允许访问剪贴板，请手动选中复制", "bad");
        }
      };

      const accessAt = num(safeState.accessExpiresAt);
      const refreshAt = num(safeState.refreshExpiresAt);
      const accessLeft = accessAt > 0 ? Math.max(0, Math.round((accessAt - Date.now()) / 60000)) : null;
      const refreshLeft = refreshAt > 0 ? Math.max(0, Math.round((refreshAt - Date.now()) / 86400000)) : null;

      const stepItems = listOf(steps).filter((step) => step && typeof step.label === "string");
      const failedSteps = stepItems.filter((step) => !step.ok);
      const okStepCount = stepItems.length - failedSteps.length;
      const hasBadStep = failedSteps.some((step) => step.tone !== "warn");
      const stepsSummary = failedSteps.length === 0
        ? `${stepItems.length} 步全部完成`
        : `${okStepCount} 步完成，${failedSteps.length} 步失败`;
      const stepsNoteTone = failedSteps.length === 0 ? undefined : hasBadStep ? "bad" : "warn";

      const toggleSteps = () => {
        const next = !stepsOpen;
        setStepsOpen(next);
        if (!next && freshSteps && typeof onDismissFreshSteps === "function") {
          onDismissFreshSteps();
        }
      };

      return h(
        "div",
        { className: "da-stack" },
        stepItems.length === 0
          ? null
          : h(
            Card,
            {
              title: "上次登录的过程",
              note: stepsSummary,
              noteTone: stepsNoteTone,
              collapsible: true,
              open: stepsOpen,
              onToggle: toggleSteps,
            },
            h(ProvisionReport, { steps: stepItems }),
          ),

        h(
          Card,
          { title: "账号", note: safeState.site && safeState.site.version ? `站点 ${safeState.site.version}` : undefined },
          h("div", { className: "da-row" },
            h("span", { className: "da-label" }, "用户名"),
            h("span", { style: { fontWeight: 500 } }, safeState.username || "—")),
          h("div", { className: "da-row" },
            h("span", { className: "da-label" }, "邮箱"),
            h("span", null, safeState.email || "未绑定")),
          h("div", { className: "da-row" },
            h("span", { className: "da-label" }, "用户组"),
            h("span", { className: "da-inline" },
              h(Chip, { tone: "accent" }, safeState.group || "default"),
              h("span", { className: "da-hint" }, "分组决定计费倍率"))),
          h("div", { className: "da-row" },
            h("span", { className: "da-label" }, "站点"),
            h("span", { className: "da-hero-host", title: safeState.apiBase }, hostLabel(safeState.apiBase)),
            // Until now this was read-only text: pointing the plugin at your own relay meant editing
            // cordis.patch.yml and restarting DSH. It saves into the plugin's own sidecar now, and
            // applies on the next request.
            h(Button, {
              size: "sm",
              variant: "ghost",
              onClick: () => { setEditingSite(true); setSiteDraft(safeState.apiBase || ""); },
              disabled: pending === "site",
            }, "修改")),
          editingSite
            ? h("div", { className: "da-site-editor" },
              h("div", { className: "da-hint", style: { marginBottom: "6px" } },
                "填中转站的根地址，例如 https://relay.example.com；末尾的 /v1 会自动去掉。"
                + "换站点会清掉旧站点的登录态与模型设置——它们属于那个站点。"),
              h(TextField, {
                label: "站点地址",
                value: siteDraft,
                placeholder: "https://relay.example.com",
                onChange: (event) => setSiteDraft(event.target.value),
                onKeyDown: (event) => { if (event.key === "Enter") runSaveSite(); },
              }),
              h("div", { className: "da-inline", style: { marginTop: "8px" } },
                h(Button, {
                  size: "sm",
                  variant: "primary",
                  disabled: pending === "site" || siteDraft.trim() === "",
                  onClick: runSaveSite,
                }, pending === "site" ? "保存中…" : "保存"),
                h(Button, {
                  size: "sm",
                  variant: "ghost",
                  onClick: () => { setEditingSite(false); setSiteDraft(""); },
                }, "取消")))
            : null,
          accessLeft === null ? null : h(
            "details",
            { className: "da-disclosure" },
            h(
              "summary",
              { className: "da-disclosure-summary" },
              h("span", { className: "da-disclosure-label" },
                h("span", { className: "da-disclosure-chevron", "aria-hidden": "true" }, h(IconChevron, { size: 12 })),
                "高级"),
              h("span", { className: "da-hint da-disclosure-meta" }, `访问令牌 ${accessLeft} 分钟后到期（自动续期）`),
            ),
            h(
              "div",
              { className: "da-disclosure-body" },
              h("div", { className: "da-row" },
                h("span", { className: "da-label" }, "会话凭据"),
                h("span", { className: "da-hint" }, `访问令牌 ${accessLeft} 分钟后到期（自动续期）`)),
              refreshLeft === null ? null : h("div", { className: "da-row" },
                h("span", { className: "da-label" }, "刷新凭据"),
                // No fixed "30 天": the lifetime is the site's, and printing our assumption next to
                // the real remaining days made two numbers that disagreed.
                h("span", { className: "da-hint" }, `刷新凭据还能用 ${refreshLeft} 天`)),
            ),
          ),
        ),

        h(
          Card,
          {
            title: "API 令牌",
            note: safeState.keyName ? `名称 ${safeState.keyName}` : undefined,
            actions: safeState.hasKey
              ? (confirming === "rebuild"
                ? h("span", { className: "da-inline" },
                  h(Button, {
                    size: "sm",
                    variant: "danger",
                    disabled: pending,
                    onClick: () => { setConfirming(""); onRebuild(); },
                  }, "确认重建"),
                  h(Button, { size: "sm", variant: "ghost", onClick: () => setConfirming("") }, "取消"))
                : h(Button, {
                  size: "sm",
                  variant: "ghost",
                  disabled: pending,
                  onClick: () => setConfirming("rebuild"),
                }, "重建令牌"))
              : h(Button, { size: "sm", variant: "primary", disabled: pending, onClick: onRebuild }, "创建令牌"),
          },
          safeState.hasKey
            ? h(
              "div",
              { className: "da-stack", style: { gap: 6 } },
              h(
                "div",
                { className: "da-inline" },
                h("code", {
                  className: "da-input is-mono",
                  style: {
                    display: "flex",
                    alignItems: "center",
                    height: 30,
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  },
                  title: revealed || keyMasked,
                }, revealed === "" ? keyMasked : revealed),
                h(Button, {
                  size: "sm",
                  variant: "ghost",
                  onClick: revealed === "" ? reveal : () => setRevealed(""),
                  disabled: revealing,
                  "aria-label": revealed === "" ? "显示 API 令牌" : "隐藏 API 令牌",
                  title: revealed === "" ? "显示 API 令牌" : "隐藏 API 令牌",
                }, h(IconEye, { size: 13, open: revealed !== "" })),
                h(Button, {
                  size: "sm",
                  variant: "primary",
                  disabled: revealed === "",
                  onClick: () => copy(revealed),
                  "aria-label": "复制 API 令牌",
                  title: revealed === "" ? "先显示 API 令牌后再复制" : "复制 API 令牌",
                }, h(IconCopy, { size: 13 }), "复制"),
              ),
              h("div", { className: "da-hint" },
                "这个令牌只用于调用模型，不能登录站点。插件把它存在 DSH 的凭据库里，按 profile 隔离。"),
            )
            : h(Alert, { tone: "warn" }, "还没有令牌。点「创建令牌」生成一个，插件会自动同步模型目录。"),

          h("div", { className: "da-row", style: { marginTop: 2 } },
            h(Button, { size: "sm", variant: "ghost", onClick: onOpenConsole }, h(IconExternal, { size: 12 }), "站点控制台"),
            confirming === "key"
              ? h("span", { className: "da-inline" },
                h(Button, { size: "sm", variant: "danger", disabled: pending, onClick: () => { setConfirming(""); onDeleteKey(); } }, "确认删除"),
                h(Button, { size: "sm", variant: "ghost", onClick: () => setConfirming("") }, "取消"))
              : h(Button, {
                size: "sm",
                variant: "danger",
                disabled: pending || !safeState.hasKey,
                onClick: () => setConfirming("key"),
                title: "只删插件自己创建的那个令牌",
              }, "删掉插件建的令牌"),
          ),
        ),

        h(
          Card,
          { title: "退出" },
          h("div", { className: "da-hint" }, "退出只清掉本机的会话与令牌引用，站点上的令牌不会被删。"),
          confirming === "logout"
            ? h("div", { className: "da-inline" },
              h(Button, { size: "sm", variant: "danger", disabled: pending, onClick: () => { setConfirming(""); onLogout(); } }, "确认退出"),
              h(Button, { size: "sm", variant: "ghost", onClick: () => setConfirming("") }, "取消"))
            : h(Button, { size: "sm", variant: "danger", disabled: pending, onClick: () => setConfirming("logout") },
              h(IconLogout, { size: 13 }), "退出登录"),
        ),
      );
    }

    // ----------------------------------------------------------- usage tab

    /**
     * The site's own log types, as a chip.
     *
     * `type` is `model.LogType*`: 1 top-up, 2 consume, 5 error, 6 refund. Anything else is a
     * management record that a user normally does not have.
     */
    function logChip(entry) {
      const type = Number(entry && entry.type);
      if (type === 5) return h(Chip, { tone: "bad" }, "失败");
      if (type === 6) return h(Chip, { tone: "warn" }, "退款");
      if (type === 1) return h(Chip, { tone: "accent" }, "充值");
      if (type === 2) {
        const content = String((entry && entry.content) || "").toLowerCase();
        if (content.includes("error") || content.includes("失败")) return h(Chip, { tone: "bad" }, "失败");
        return h(Chip, { tone: "good" }, "正常");
      }
      return h(Chip, null, "记录");
    }

    function UsageTab({ state, usage, loading, onLoad, moneyInfo }) {
      useEffect(() => {
        if (typeof onLoad === "function") onLoad();
      }, []);

      const logs = usage && usage.logs ? usage.logs : {};
      const items = listOf(logs.items);
      const daily = listOf(usage && usage.daily);
      const perUnit = Number(moneyInfo && moneyInfo.quotaPerUnit) > 0 ? Number(moneyInfo.quotaPerUnit) : 500000;
      const rate = Number(moneyInfo && moneyInfo.rate) > 0 ? Number(moneyInfo.rate) : 1;
      const symbol = (moneyInfo && moneyInfo.symbol) || "";

      const days = useMemo(() => {
        // `/api/data/self` answers one row per *bucket*, and the bucket size follows the site's
        // `data_export_default_time` (this deployment uses hours). Summing by local date here is
        // what makes the strip a day chart rather than a 14-hour chart.
        const buckets = new Map();
        for (const row of daily) {
          if (row === null || typeof row !== "object") continue;
          const at = epochSeconds(row.created_at ?? row.day ?? row.date ?? row.timestamp);
          if (at <= 0) continue;
          const day = new Date(at);
          day.setHours(0, 0, 0, 0);
          const key = day.getTime();
          buckets.set(key, (buckets.get(key) || 0) + Number(row.quota ?? row.used_quota ?? 0));
        }
        const rows = [...buckets.entries()]
          .map(([at, quota]) => ({ at, quota: Number.isFinite(quota) ? quota : 0 }))
          .sort((left, right) => left.at - right.at);
        return rows.slice(-14);
      }, [daily]);

      const peak = Math.max(1, ...days.map((day) => (Number.isFinite(day.quota) ? day.quota : 0)));

      return h(
        "div",
        { className: "da-stack" },
        h(
          Card,
          {
            title: "近 14 天消耗",
            note: loading ? "读取中…" : undefined,
            actions: h(Button, {
              size: "sm", variant: "ghost", onClick: onLoad, disabled: loading,
              "aria-label": "刷新用量", title: "刷新用量",
            }, h(IconRefresh, { size: 12, spinning: loading })),
          },
          days.length === 0
            ? h("div", { className: "da-hint" }, "站点还没有按天汇总的数据。发生过调用之后这里会出现柱状条。")
            : h(
              "div",
              null,
              h(
                "div",
                { className: "da-bars" },
                days.map((day) => h("div", {
                  key: day.at,
                  className: "da-bar",
                  style: { height: `${Math.max(3, Math.round((day.quota / peak) * 100))}%` },
                  title: `${new Date(day.at).toLocaleDateString("zh-CN")} · ${symbol}${splitMoney((day.quota / perUnit) * rate)}`,
                })),
              ),
              h(
                "div",
                { className: "da-bar-axis" },
                h("span", null, days.length > 0 ? new Date(days[0].at).toLocaleDateString("zh-CN") : ""),
                h("span", null, days.length > 0 ? new Date(days[days.length - 1].at).toLocaleDateString("zh-CN") : ""),
              ),
            ),
        ),

        h(
          Card,
          { title: "最近请求", note: num(logs.total) > 0 ? `共 ${logs.total} 条` : undefined },
          items.length === 0
            ? h("div", { className: "da-hint" }, "还没有调用记录。")
            : h(
              "div",
              { className: "da-table-wrap" },
              h(
                "table",
                { className: "da-table" },
                h("thead", null, h(
                  "tr",
                  null,
                  h("th", null, "时间"),
                  h("th", null, "模型"),
                  h("th", { style: { textAlign: "right" } }, "token"),
                  h("th", { style: { textAlign: "right" } }, "费用"),
                  h("th", null, "结果"),
                )),
                h(
                  "tbody",
                  null,
                  items.slice(0, 30).map((entry, index) => {
                    const row = entry || {};
                    const tokensIn = num(row.prompt_tokens) || 0;
                    const tokensOut = num(row.completion_tokens) || 0;
                    const quota = num(row.quota) || 0;
                    return h(
                      "tr",
                      { key: row.id ?? index },
                      h("td", { style: { whiteSpace: "nowrap" } }, relativeTime(epochSeconds(row.created_at))),
                      h("td", { className: "is-mono" }, String(row.model_name ?? "—")),
                      h("td", { className: "is-num" }, `${tokensIn + tokensOut}`),
                      h("td", { className: "is-num" }, `${symbol}${splitMoney((quota / perUnit) * rate)}`),
                      h("td", null, logChip(row)),
                    );
                  }),
                ),
              ),
            ),
        ),
      );
    }

    // -------------------------------------------------------- recharge tab

    function RechargeTab({ state, topup, loading, onLoad, onRedeem, moneyInfo }) {
      useEffect(() => {
        if (typeof onLoad === "function") onLoad();
      }, []);

      const [code, setCode] = useState("");
      const [busy, setBusy] = useState(false);
      const safeState = state || {};
      const info = topup && topup.info ? topup.info : null;
      const aff = topup ? topup.aff : null;
      const topupUrl = topup && typeof topup.topupUrl === "string"
        ? topup.topupUrl
        : `${safeState.apiBase || ""}/console/topup`;
      const symbol = (moneyInfo && moneyInfo.symbol) || "";
      const options = info && Array.isArray(info.amount_options) ? info.amount_options.filter((n) => Number.isFinite(Number(n))) : [];
      const payMethods = info && Array.isArray(info.pay_methods)
        ? info.pay_methods.map((method) => (typeof method === "string" ? method : method && method.name)).filter(Boolean)
        : [];

      const redeem = async () => {
        if (code.trim() === "" || busy) return;
        setBusy(true);
        try {
          const redeemed = await onRedeem(code.trim());
          setCode("");
          // Use what the site actually granted. A code worth 0 (already used, wrong group) used to
          // read "额度已到账" too, which is the one thing a user cannot verify by looking at the toast.
          const added = num(redeemed && redeemed.added);
          // `added` is in site quota units; the same per-unit factor and rate the rest of the panel
          // uses turns it into the figure the user sees on the hero card.
          const perUnit = num(moneyInfo && moneyInfo.quotaPerUnit) > 0 ? num(moneyInfo.quotaPerUnit) : 500000;
          const rate = num(moneyInfo && moneyInfo.rate) > 0 ? num(moneyInfo.rate) : 1;
          if (Number.isFinite(added) && added > 0) {
            toastStore.push(`兑换成功，额度 +${money((added / perUnit) * rate, moneyInfo && moneyInfo.symbol)}`);
          } else if (Number.isFinite(added)) {
            toastStore.push("兑换码被接受了，但这次没有增加额度（可能已用过或额度为 0）", "bad");
          } else {
            toastStore.push("兑换成功");
          }
        } catch (error) {
          toastStore.push(error instanceof Error ? error.message : String(error), "bad");
        } finally {
          setBusy(false);
        }
      };

      return h(
        "div",
        { className: "da-stack" },
        h(
          Card,
          {
            title: "充值",
            note: loading ? "读取中…" : undefined,
            actions: h(Button, {
              size: "sm", variant: "ghost", onClick: onLoad, disabled: loading,
              "aria-label": "刷新充值信息", title: "刷新充值信息",
            }, h(IconRefresh, { size: 12, spinning: loading })),
          },
          h("div", { className: "da-hint" },
            "充值走站点自己的收银台：微信、支付宝或卡密由站点决定，插件不碰支付信息。"),
          options.length === 0
            ? null
            : h("div", { className: "da-model-facts" },
              options.slice(0, 8).map((amount) => h(Chip, { key: amount }, `${symbol}${amount}`))),
          payMethods.length > 0
            ? h("div", { className: "da-hint" }, `支持的支付方式：${payMethods.join("、")}`)
            : null,
          num(info && info.min_topup) > 0
            ? h("div", { className: "da-hint" }, `最低充值 ${symbol}${info.min_topup}`)
            : null,
          h(Button, { variant: "primary", block: true, onClick: () => window.open(topupUrl, "_blank", "noopener") },
            h(IconCoins, { size: 14 }), `去站点充值${safeState.site && safeState.site.name ? `（${safeState.site.name}）` : ""}`),
          h("div", { className: "da-hero-host" }, topupUrl),
        ),

        h(
          Card,
          { title: "兑换码" },
          info !== null && info.enable_redemption === false
            ? h(Alert, { tone: "warn" }, "站点关闭了兑换码功能，只能在线充值。")
            : h(
              "div",
              { className: "da-stack", style: { gap: 8 } },
              h("div", { className: "da-inline" },
                h("input", {
                  className: "da-input is-mono",
                  value: code,
                  placeholder: "粘贴兑换码",
                  "aria-label": "兑换码",
                  onChange: (event) => setCode(event.target.value),
                  onKeyDown: (event) => { if (event.key === "Enter") redeem(); },
                }),
                h(Button, { variant: "primary", size: "sm", disabled: busy, onClick: redeem }, busy ? "兑换中…" : "兑换"),
              ),
              h("div", { className: "da-hint" }, "兑换码由站点发放，一个码只能用一次。"),
            ),
        ),

        aff === null || aff === undefined
          ? null
          : h(
            Card,
            { title: "邀请码" },
            h("div", { className: "da-inline" },
              h("code", { className: "da-input is-mono", style: { display: "flex", alignItems: "center", height: 30, flex: 1 } }, String(aff)),
              // An invite code exists to be handed to someone else; selecting it by hand was the only
              // way to get it out of a read-only box.
              h(Button, {
                size: "sm",
                variant: "ghost",
                onClick: () => copyText(String(aff)),
                "aria-label": "复制邀请码",
                title: "复制邀请码",
              }, h(IconCopy, { size: 13 }), "复制"),
            ),
            h("div", { className: "da-hint" }, "站点按邀请码返利时，返利进入账户额度。"),
          ),
      );
    }

    // -------------------------------------------------------- diagnose tab

    /**
     * How a recorded stream ended, in words.
     *
     * The adapter records `ok | retried | interrupted | failed | aborted`; those are routing keys,
     * not something to show a person, and "interrupted" next to "ok" in a Chinese panel reads like a
     * bug report rather than an explanation.
     */
    const OUTCOME_LABEL = {
      ok: "正常结束",
      retried: "重试后成功",
      interrupted: "中途断开",
      failed: "失败",
      aborted: "用户取消",
    };

    function DiagnoseTab({ state, diagnose, loading, onRun, onProbe, probing, streams }) {
      const safeState = state || {};
      const checks = listOf(diagnose && diagnose.checks).filter((check) => check && typeof check.label === "string");
      const probed = listOf(diagnose && diagnose.probed).filter((entry) => entry && typeof entry.id === "string");
      const recent = listOf(streams).filter((entry) => entry && typeof entry === "object");
      const events = listOf(diagnose && diagnose.events).filter((entry) => entry && typeof entry.text === "string");

      return h(
        "div",
        { className: "da-stack" },
        h(
          Card,
          {
            title: "自检",
            note: diagnose ? diagnose.summary : undefined,
            actions: h(Button, { size: "sm", variant: "primary", onClick: onRun, disabled: loading },
              h(IconRefresh, { size: 12, spinning: loading }), "重新检查"),
          },
          checks.length === 0
            ? h("div", { className: "da-hint" }, "还没有检查结果。点「重新检查」。")
            : h(
              "div",
              null,
              checks.map((check) => h(
                "div",
                { key: check.id, className: "da-check" },
                h("span", {
                  className: `da-check-mark ${check.ok ? "is-ok" : check.tone === "warn" ? "is-warn" : "is-bad"}`,
                  "aria-hidden": "true",
                }, check.ok ? "✓" : "!"),
                h(
                  "div",
                  { className: "da-check-body" },
                  h("div", { className: "da-check-label" }, check.label),
                  check.detail === undefined || check.detail === null || check.detail === ""
                    ? null
                    : h("div", { className: "da-check-detail" }, String(check.detail)),
                ),
              )),
            ),
        ),

        h(
          Card,
          {
            title: "模型连通性",
            note: "真发一个 max_tokens=1 的请求，会消耗极少量额度",
            actions: h(Button, { size: "sm", onClick: onProbe, disabled: probing },
              probing ? "探测中…" : "探测一批"),
          },
          probed.length === 0
            ? h("div", { className: "da-hint" },
              "站点会在 /v1/models 里列出所有模型，即使某个模型的上游渠道已经挂了。探测是唯一能确认的方式；"
              + "默认挑最便宜的 8 个和置顶的模型，不会扫全表。")
            : h(
              "div",
              { className: "da-table-wrap" },
              h(
                "table",
                { className: "da-table" },
                h("thead", null, h("tr", null, h("th", null, "模型"), h("th", null, "结果"), h("th", { style: { textAlign: "right" } }, "耗时"))),
                h(
                  "tbody",
                  null,
                  probed.map((entry) => h(
                    "tr",
                    { key: entry.id },
                    h("td", { className: "is-mono" }, entry.id),
                    h("td", null, entry.ok
                      ? h(Chip, { tone: "good" }, "可以调用")
                      : h(Chip, { tone: "bad" }, entry.reason || "失败")),
                    h("td", { className: "is-num" }, `${entry.ms ?? "—"} ms`),
                  )),
                ),
              ),
            ),
        ),

        h(
          Card,
          { title: "最近的流式请求" },
          recent.length === 0
            ? h("div", { className: "da-hint" }, "这个进程还没有记录到流式请求。「回复突然断了」这类问题，看这里的最后一行比看日志快。")
            : h(
              "div",
              { className: "da-table-wrap" },
              h(
                "table",
                { className: "da-table" },
                h("thead", null, h(
                  "tr",
                  null,
                  h("th", null, "时间"),
                  h("th", null, "模型"),
                  h("th", null, "结果"),
                  h("th", { style: { textAlign: "right" } }, "分片"),
                  h("th", { style: { textAlign: "right" } }, "耗时"),
                )),
                h(
                  "tbody",
                  null,
                  [...recent].reverse().map((entry, index) => h(
                    "tr",
                    { key: index },
                    h("td", { style: { whiteSpace: "nowrap" } }, relativeTime(entry.at)),
                    h("td", { className: "is-mono" }, String(entry.model ?? "—")),
                    h("td", null,
                      h(Chip, {
                        tone: entry.outcome === "ok" ? "good" : entry.outcome === "aborted" ? "warn" : "bad",
                      }, OUTCOME_LABEL[entry.outcome] ?? String(entry.outcome ?? "—")),
                      entry.code ? h("span", { className: "da-hint" }, ` ${entry.code}`) : null),
                    h("td", { className: "is-num" }, String(entry.chunks ?? 0)),
                    h("td", { className: "is-num" }, `${Math.round(Number(entry.ms) || 0)} ms`),
                  )),
                ),
              ),
            ),
        ),

        // The plugin's own recent log lines. Renewals, retries and rejected refreshes used to exist
        // only in a host log the user cannot read, so "为什么没续上" had nothing to point at.
        h(
          Card,
          { title: "最近事件", note: events.length === 0 ? undefined : `共 ${events.length} 条` },
          events.length === 0
            ? h("div", { className: "da-hint" }, "还没有记录。登录、续期、失败重试会记在这里。")
            : h("div", { className: "da-events" }, events.map((entry, index) => h(
              "div",
              { className: "da-event", key: `event-${index}` },
              h("span", { className: `da-event-dot${entry.level === "warn" ? " is-warn" : ""}` }),
              h("span", { className: "da-event-time" }, clockOf(entry.at)),
              h("span", { className: "da-event-text" }, entry.text),
            ))),
        ),

        h(
          Card,
          { title: "配置在生效的值" },
          h("div", { className: "da-row" }, h("span", { className: "da-label" }, "站点地址"), h("span", { className: "da-hero-host" }, safeState.apiBase || "—")),
          h("div", { className: "da-row" }, h("span", { className: "da-label" }, "令牌名"), h("span", null, safeState.keyName || "—")),
          h("div", { className: "da-row" }, h("span", { className: "da-label" }, "额度换算"), h("span", null, `1 单位 = ${num(safeState.money && safeState.money.quotaPerUnit) || 500000} 额度`)),
          h("div", { className: "da-row" }, h("span", { className: "da-label" }, "显示货币"), h("span", null, `${(safeState.money && safeState.money.symbol) || ""} ${(safeState.money && safeState.money.displayType) || "TOKENS"}`)),
          h("div", { className: "da-row" }, h("span", { className: "da-label" }, "插件版本"), h("span", { className: "da-hero-host" }, safeState.version || "—")),
        ),
      );
    }

    // -------------------------------------------------------- feedback tab

    function FeedbackTab({ state }) {
      const [copied, setCopied] = useState(false);
      const safeState = state || {};
      const email = safeState.feedbackEmail || "";
      const body = [
        "",
        "---",
        `插件版本：${safeState.version || "unknown"}`,
        `站点：${safeState.apiBase || "unknown"}`,
        `站点版本：${(safeState.site && safeState.site.version) || "unknown"}`,
        `模型数：${listOf(safeState.models && safeState.models.models).length}`,
        `浏览器：${typeof navigator !== "undefined" ? navigator.userAgent : "unknown"}`,
      ].join("\n");
      const mailto = `mailto:${email}?subject=${encodeURIComponent("dsh-api 反馈")}&body=${encodeURIComponent(body)}`;

      const copyDiagnostics = async () => {
        try {
          await navigator.clipboard.writeText(body);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 2000);
        } catch {
          toastStore.push("浏览器不允许访问剪贴板", "bad");
        }
      };

      return h(
        "div",
        { className: "da-stack" },
        h(
          Card,
          { title: "反馈" },
          h("div", { className: "da-hint" },
            "遇到问题时，附上下面这段环境信息，能省掉一轮来回问。"),
          h("pre", {
            style: {
              margin: 0,
              padding: 10,
              borderRadius: 10,
              background: "var(--da-inset)",
              fontFamily: "var(--da-mono)",
              fontSize: 11,
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
              color: "var(--da-ink-2)",
            },
          }, body.trim()),
          h("div", { className: "da-inline" },
            h(Button, { variant: "primary", size: "sm", onClick: () => window.open(mailto, "_blank", "noopener") },
              h(IconExternal, { size: 12 }), "写邮件"),
            h(Button, { size: "sm", variant: "ghost", onClick: copyDiagnostics }, copied ? "已复制" : "复制环境信息"),
          ),
          email === "" ? null : h("div", { className: "da-hero-host" }, email),
        ),
        h(
          Card,
          { title: "安全边界" },
          h("div", { className: "da-hint" },
            "密码只在登录那一次请求里使用，不落盘、不进日志。站点不是 HTTPS 时插件拒绝发送密码（本机地址除外）。"
            + "令牌存在 DSH 的凭据库里（$DSH_HOME/.credentials.yaml，权限 0600），按 profile 隔离。"
            + "面板接口只接受本机或同源请求，跨站写入会被拒绝。"),
        ),
      );
    }

    // ------------------------------------------------------------- section

    const TABS = [
      { id: "models", label: "模型", icon: null },
      { id: "account", label: "账号", icon: IconKey },
      { id: "usage", label: "用量", icon: IconChart },
      { id: "recharge", label: "充值", icon: IconCoins },
      { id: "diagnose", label: "诊断", icon: IconShield },
      { id: "feedback", label: "反馈", icon: IconInfo },
    ];

    /**
     * @param {{fixtures?: {usage?: any, topup?: any, diagnose?: any}}} [props]
     *
     * `fixtures` is a test seam: the screenshot harness and `test/client-render.mjs` mount the panel
     * server-side, where effects never run, so the tabs that fetch on mount have nothing to show.
     * Seeding them here keeps that seam out of every component and out of the shipped behaviour —
     * the app never passes it.
     */
    function SectionInner(props) {
      const fixtures = props && props.fixtures ? props.fixtures : undefined;
      const { state, error } = useStatus();
      const toasts = useToasts();

      const [tab, setTab] = useState(readActiveTab);
      const [pending, setPending] = useState("");
      const [steps, setSteps] = useState(null);
      const [freshSteps, setFreshSteps] = useState(false);
      const [diagnose, setDiagnose] = useState(fixtures && fixtures.diagnose ? fixtures.diagnose : null);
      const [diagnoseLoading, setDiagnoseLoading] = useState(false);
      const [probing, setProbing] = useState(false);
      const [usage, setUsage] = useState(fixtures && fixtures.usage ? fixtures.usage : null);
      const [usageLoading, setUsageLoading] = useState(false);
      const [topup, setTopup] = useState(fixtures && fixtures.topup ? fixtures.topup : null);
      const [topupLoading, setTopupLoading] = useState(false);

      // The nudge and the sidebar card can ask for a specific tab before the panel is mounted.
      useEffect(() => tabIntent.subscribe((next) => {
        if (VALID_TABS.includes(next)) setTab(next);
      }), []);

      useEffect(() => {
        const pendingTab = tabIntent.consume();
        if (pendingTab !== null && VALID_TABS.includes(pendingTab)) setTab(pendingTab);
      }, []);

      const selectTab = (next) => {
        setTab(next);
        writeActiveTab(next);
      };

      /** Run one action, keeping the busy flag and surfacing the error as a toast. */
      const run = async (name, action, options) => {
        setPending(name);
        try {
          const result = await action();
          if (options && options.onResult) options.onResult(result);
          return result;
        } catch (failure) {
          toastStore.push(failure instanceof Error ? failure.message : String(failure), "bad");
          return undefined;
        } finally {
          setPending("");
        }
      };

      const accept = (result) => {
        if (result && result.state) statusStore.accept(result.state);
      };

      /** Save the site address; shared by the sign-in screen and the account tab. */
      const onSaveSite = async (apiBase) => {
        const result = await run("site", async () => {
          const saved = await call("/site/base", { method: "POST", body: { apiBase }, timeoutMs: 30000 });
          accept(saved);
          setSteps(null);
          if (saved && saved.changed) {
            toastStore.push("站点已改。旧站点的登录态与模型设置已清掉，重新登录一次");
          } else {
            toastStore.push("站点地址已保存");
          }
          return saved;
        });
        return result !== undefined;
      };

      const login = async (input) => {
        let result;
        try {
          result = await call("/auth", { method: "POST", body: input, timeoutMs: 90000 });
        } catch (failure) {
          // Failures carry the same per-step report: show which step broke before re-throwing, so
          // the toast and the step list agree instead of the user guessing.
          const failedSteps = listOf(failure && failure.steps);
          if (failedSteps.length > 0) {
            setSteps(failedSteps);
            setFreshSteps(true);
            selectTab("account");
          }
          throw failure;
        }
        const steps_ = listOf(result && result.steps);
        setSteps(steps_.length === 0 ? null : steps_);
        setFreshSteps(steps_.length > 0);
        statusStore.accept(result && result.state);
        const failed = steps_.filter((step) => !step.ok);
        if (failed.length === 0) toastStore.push("登录成功，令牌与模型目录已就绪");
        else toastStore.push(`登录成功，但有 ${failed.length} 项需要看：${failed[0].label}`, "bad");
        selectTab("account");
      };

      const loadDiagnose = async () => {
        setDiagnoseLoading(true);
        try {
          const result = await call("/diagnose");
          setDiagnose({ ...result, probed: diagnose && diagnose.probed ? diagnose.probed : [] });
        } catch (failure) {
          // Record the failure instead of leaving `diagnose` null. Null means "not loaded yet", so a
          // failed load made the effect below ask again on every status tick — one toast per 45s
          // for as long as the network was down.
          setDiagnose({ checks: [], error: failure instanceof Error ? failure.message : String(failure), failed: true });
          toastStore.push(failure instanceof Error ? failure.message : String(failure), "bad");
        } finally {
          setDiagnoseLoading(false);
        }
      };

      const loadUsage = async () => {
        if (usageLoading) return;
        setUsageLoading(true);
        try {
          setUsage(await call("/usage"));
        } catch (failure) {
          toastStore.push(failure instanceof Error ? failure.message : String(failure), "bad");
        } finally {
          setUsageLoading(false);
        }
      };

      const loadTopup = async () => {
        if (topupLoading) return;
        setTopupLoading(true);
        try {
          setTopup(await call("/topup"));
        } catch (failure) {
          toastStore.push(failure instanceof Error ? failure.message : String(failure), "bad");
        } finally {
          setTopupLoading(false);
        }
      };

      useEffect(() => {
        if (fixtures !== undefined) return;
        if (state === null || state === undefined) return;
        if (state.loggedIn !== true) return;
        // Only the first visit auto-loads; a failed attempt stays failed until the user asks again
        // (there is a button on the page), so a broken link cannot turn into a toast loop.
        if (tab === "diagnose" && diagnose === null) loadDiagnose();
      }, [tab, state, diagnose]);

      if (state === null && error === "") return h(Skeleton);

      if (state === null || state === undefined) {
        return h(
          "div",
          { className: "da-root", "data-dshapi": "" },
          h(Alert, { tone: "error", title: "读不到插件后端" }, error),
          h(Button, { variant: "primary", onClick: () => statusStore.refresh() }, "重试"),
        );
      }

      if (state.loggedIn !== true) {
        return h(
          "div",
          { className: "da-root", "data-dshapi": "" },
          h(SignInView, { state, error, onAuth: login, onSaveSite }),
          h(Toasts, { items: toasts, onDismiss: (id) => toastStore.dismiss(id) }),
        );
      }

      const counts = {
        models: state.models && state.models.models ? state.models.models.length : 0,
      };

      return h(
        "div",
        { className: "da-root", "data-dshapi": "", "data-plugin": "dsh-api" },
        h(HeroSummary, {
          state,
          busy: pending !== "",
          onRefresh: () => run("refresh", async () => {
            const result = await call("/models/refresh", { method: "POST", timeoutMs: 60000 });
            accept(result);
            await statusStore.refresh();
            toastStore.push(`已同步 ${num(result && result.count) || 0} 个模型`);
          }),
          onOpenSettings: () => window.open(`${String(state.apiBase || "").replace(/\/+$/, "")}/console`, "_blank", "noopener"),
        }),

        h(
          "div",
          { className: "da-tabs", role: "tablist", "aria-label": "dsh-api 面板" },
          TABS.map((entry, index) => h(
            "button",
            {
              key: entry.id,
              type: "button",
              role: "tab",
              id: `dshapi-tab-${entry.id}`,
              // Without these three, a screen reader announces six tabs that control nothing and
              // Tab stops on all six; the arrow keys are what a tablist is supposed to use.
              "aria-controls": `dshapi-panel-${entry.id}`,
              tabIndex: tab === entry.id ? 0 : -1,
              className: "da-tab",
              "aria-selected": tab === entry.id ? "true" : "false",
              onClick: () => selectTab(entry.id),
              onKeyDown: (event) => {
                if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
                event.preventDefault();
                const step = event.key === "ArrowRight" ? 1 : -1;
                const next = TABS[(index + step + TABS.length) % TABS.length];
                selectTab(next.id);
                // Focus follows selection, which is the "automatic activation" model.
                const node = event.currentTarget?.parentElement?.querySelector?.(`#dshapi-tab-${next.id}`);
                node?.focus?.();
              },
            },
            entry.label,
            entry.id === "models" ? h("span", { className: "da-tab-count" }, String(counts.models)) : null,
          )),
        ),

        h("div",
          {
            className: "da-tabpanel",
            role: "tabpanel",
            id: `dshapi-panel-${tab}`,
            "aria-labelledby": `dshapi-tab-${tab}`,
          },
          tab === "models"
            ? h(ModelsTab, {
              state,
              pending: pending !== "",
              onRefreshModels: () => run("models", async () => {
                const result = await call("/models/refresh", { method: "POST", timeoutMs: 60000 });
                accept(result);
                toastStore.push(`已同步 ${num(result && result.count) || 0} 个模型`);
              }),
              onSaveVisible: (ids) => run("visible", async () => {
                const result = await call("/models/visible", { method: "POST", body: { ids } });
                accept(result);
              }),
              onSavePinned: (ids) => run("pinned", async () => {
                const result = await call("/models/pinned", { method: "POST", body: { ids } });
                accept(result);
              }),
              onSaveContext: (id, value) => run("context", async () => {
                const result = await call("/models/context", { method: "POST", body: { id, contextWindow: value } });
                accept(result);
                toastStore.push(value === undefined ? "已恢复站点给的窗口" : "窗口已保存");
              }),
              onGoRecharge: () => selectTab("recharge"),
            })
            : null,

          tab === "account"
            ? h(AccountTab, {
              state,
              pending: pending !== "",
              steps,
              freshSteps,
              onDismissFreshSteps: () => setFreshSteps(false),
              onReveal: () => call("/key/reveal", { method: "POST" }).then((result) => (result && typeof result.key === "string" ? result.key : "")),
              onRebuild: () => run("key", async () => {
                const result = await call("/key", { method: "POST", body: {}, timeoutMs: 60000 });
                accept(result);
                toastStore.push(result && result.reused ? "已复用站点上同名的令牌" : "已创建新令牌");
              }),
              onDeleteKey: () => run("delete", async () => {
                const result = await call("/key/delete", { method: "POST", body: {} });
                accept(result);
                // Say what happened next. Without the second half the account's remaining token would
                // be picked up silently and the selector would look untouched.
                if (result && result.adopted && result.adopted.name) {
                  toastStore.push(`已删除令牌；账号里还有可用的「${result.adopted.name}」，已改用它继续`);
                } else if (result && result.rebuilt === false) {
                  toastStore.push("已删除令牌。账号里没有其它可用令牌，去站点控制台新建一个再回来刷新", "bad");
                } else {
                  toastStore.push("已删除插件创建的令牌");
                }
              }),
              onSaveSite: async (apiBase) => {
                const result = await run("site", async () => {
                  const saved = await call("/site/base", { method: "POST", body: { apiBase }, timeoutMs: 30000 });
                  accept(saved);
                  setSteps(null);
                  if (saved && saved.changed) {
                    toastStore.push("站点已改。旧站点的登录态与模型设置已清掉，重新登录一次", "ok");
                  } else {
                    toastStore.push("站点地址已保存");
                  }
                  return saved;
                });
                return result !== undefined;
              },
              onLogout: () => run("logout", async () => {
                const result = await call("/logout", { method: "POST" });
                accept(result);
                setSteps(null);
                setFreshSteps(false);
                toastStore.push("已退出登录");
              }),
              onOpenConsole: () => window.open(`${String(state.apiBase || "").replace(/\/+$/, "")}/console/token`, "_blank", "noopener"),
            })
            : null,

          tab === "usage" ? h(UsageTab, { state, usage, loading: usageLoading, onLoad: loadUsage, moneyInfo: state.money }) : null,

          tab === "recharge"
            ? h(RechargeTab, {
              state,
              topup,
              loading: topupLoading,
              onLoad: loadTopup,
              onRedeem: (code) => run("redeem", async () => {
                const result = await call("/topup/redeem", { method: "POST", body: { code } });
                accept(result);
                statusStore.refresh();
              }),
              moneyInfo: state.money,
            })
            : null,

          tab === "diagnose"
            ? h(DiagnoseTab, {
              state,
              diagnose,
              loading: diagnoseLoading,
              streams: diagnose && Array.isArray(diagnose.streams) ? diagnose.streams : [],
              onRun: loadDiagnose,
              probing,
              onProbe: async () => {
                setProbing(true);
                try {
                  const result = await call("/diagnose/probe", { method: "POST", timeoutMs: 120000 });
                  accept(result);
                  const probed = listOf(result && result.probed);
                  const failing = num(result && result.failing) || 0;
                  setDiagnose((current) => ({ ...(current || {}), probed }));
                  toastStore.push(failing > 0 ? `${failing} 个模型探测不通` : "探测的模型都能调用",
                    failing > 0 ? "bad" : "ok");
                } catch (failure) {
                  toastStore.push(failure instanceof Error ? failure.message : String(failure), "bad");
                } finally {
                  setProbing(false);
                }
              },
            })
            : null,

          tab === "feedback" ? h(FeedbackTab, { state }) : null,
        ),

        h(Toasts, { items: toasts, onDismiss: (id) => toastStore.dismiss(id) }),
      );
    }

    function Section(props) {
      // The section only owns the scope attribute; `SectionInner` renders its own toasts so a
      // stack of cards never sits under a second, empty toast container.
      return h("div", { "data-dshapi": "" }, h(SectionInner, props));
    }

    // ---------------------------------------------------------- sidebar card

    function SidebarCardInner() {
      const { state } = useStatus();
      if (state === null || state === undefined || state.loggedIn !== true) return null;
      const moneyInfo = state.money || {};
      const { credit, known, empty, low } = balanceOf(state);
      if (!known) return null;
      const tone = empty ? " is-empty" : low ? " is-low" : "";

      return h(
        "button",
        { type: "button", className: "da-sidebar", onClick: () => openPluginSettings("models"), title: "打开 dsh-api 面板" },
        h(NewApiIcon, { size: 14 }),
        h("span", null, "额度"),
        h("span", { className: `da-sidebar-value${tone}` }, `${moneyInfo.symbol || ""}${splitMoney(credit)}`),
      );
    }

    /** The sidebar badge, honouring the `showSidebarQuota` switch from the plugin config. */
    function SidebarCard() {
      const { state } = useStatus();
      if (state !== null && state !== undefined && state.showSidebarQuota === false) return null;
      return h("div", { "data-dshapi": "" }, h(SidebarCardInner));
    }

    // ------------------------------------------------------- composer badge

    function BalanceBadgeInner(props) {
      const active = useIsNewApiSession(props);
      const { state } = useStatus();
      if (!active) return null;
      if (state === null || state === undefined) return null;

      if (state.loggedIn !== true) {
        return h(
          "button",
          { type: "button", className: "da-pill is-warn", onClick: () => openPluginSettings("account") },
          "登录 dsh-api",
        );
      }

      const moneyInfo = state.money || {};
      const { credit, known, empty, low } = balanceOf(state);
      const tone = !known ? "" : empty ? " is-bad" : low ? " is-warn" : "";

      return h(
        "button",
        {
          type: "button",
          className: `da-pill${tone}`,
          onClick: () => openPluginSettings("recharge"),
          title: "打开 dsh-api 面板查看额度与充值",
        },
        h(IconCoins, { size: 12 }),
        known ? `${moneyInfo.symbol || ""}${splitMoney(credit)}` : "额度 —",
      );
    }

    function BalanceBadge(props) {
      return h("div", { "data-dshapi": "" }, h(BalanceBadgeInner, props));
    }

    // ------------------------------------------------------------ login nudge

    function LoginNudgeInner(props) {
      const active = useIsNewApiSession(props);
      const { state } = useStatus();
      if (!active || state === null || state === undefined) return null;

      if (state.loggedIn !== true) {
        return h(
          "div",
          { className: "da-nudge", "data-dshapi": "" },
          h(IconAlert, { size: 14 }),
          h("span", { style: { flex: 1 } }, "还没有登录 New API 站点，模型列表是空的。"),
          h("button", { type: "button", className: "da-pill", onClick: () => openPluginSettings("account") }, "去登录"),
        );
      }

      const { credit, known, empty } = balanceOf(state);
      // An unknown balance is not a zero balance: do not nag about a temporary read failure.
      if (!known || !empty) return null;

      return h(
        "div",
        { className: "da-nudge", "data-dshapi": "" },
        h(IconAlert, { size: 14 }),
        h("span", { style: { flex: 1 } }, "账户余额为 0，任何模型都会被拒绝。"),
        h("button", { type: "button", className: "da-pill is-warn", onClick: () => openPluginSettings("recharge") }, "去充值"),
      );
    }

    function LoginNudge(props) {
      return h("div", { "data-dshapi": "" }, h(LoginNudgeInner, props));
    }

    // ------------------------------------------------------------- register

    const inject = ["slots"];

    function apply(ctx) {
      if (ctx === null || ctx === undefined) return;
      hostCtx = ctx;
      hostSlots = ctx.slots ?? null;

      // Everything module-level that a mounted surface relies on is owned here, so disposing the
      // plugin also stops the poller and clears the timers it started.
      ctx.effect(() => () => {
        statusStore.stopPolling();
        toastStore.clear();
        hostCtx = null;
        hostSlots = null;
      }, "dshapi: runtime state");

      // `document` exists in every browser this runs in; guarding it keeps the module loadable in a
      // headless harness (the screenshot renderer and the client test both do exactly that).
      ctx.effect(
        () => (typeof document === "undefined" ? () => {} : installStyles(document)),
        "dshapi: styles",
      );

      try {
        ctx.slots.inject("settings.section", () => ctx.slots.register(
          { name: "settings.section", id: SECTION_ID, order: 300, label: () => SECTION_LABEL },
          Section,
        ));
      } catch (error) {
        console.warn("[dsh-api] 设置页注册失败：", error);
      }

      try {
        ctx.slots.inject("settings.section.icon", () => ctx.slots.register(
          { name: "settings.section.icon", id: SECTION_ID },
          NewApiIcon,
        ));
      } catch {
        // Older hosts without per-section icons fall back to the default glyph.
      }

      try {
        ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register(
          { name: "sidebar.footer.action", id: "dshapi-quota" },
          SidebarCard,
        ));
      } catch {
        // The sidebar slot is optional.
      }

      try {
        ctx.slots.inject("conversation.hero.options", () => ctx.slots.register(
          { name: "conversation.hero.options", id: "dshapi-login", inject: injectModelDirectory },
          LoginNudge,
        ));
      } catch {
        // Older hosts simply do not show the reminder.
      }

      try {
        ctx.slots.inject("conversation.input.right", () => ctx.slots.register(
          { name: "conversation.input.right", id: "dshapi-balance", inject: injectModelDirectory },
          BalanceBadge,
        ));
      } catch {
        // Older hosts without the composer slot keep the panel only.
      }
    }

    const exports_ = {
      apply,
      inject,
      Section,
      ModelsTab,
      AccountTab,
      UsageTab,
      RechargeTab,
      DiagnoseTab,
      FeedbackTab,
      HeroSummary,
      SignInView,
      statusStore,
      toastStore,
      // The slot components are exported so each can be rendered on its own: the settings page
      // never mounts the composer pill or the sidebar card, so a fault in them is invisible from
      // the panel and only shows up as "slot entry crashed" in a live browser.
      BalanceBadge,
      BalanceBadgeInner,
      LoginNudge,
      LoginNudgeInner,
      SidebarCard,
      SidebarCardInner,
      NewApiIcon,
      __sections: { readActiveTab, writeActiveTab, VALID_TABS, readFilter, resolveActiveProvider },
    };
    return exports_;
  },
});
