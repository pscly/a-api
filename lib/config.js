/**
 * Configuration, read fresh on every use.
 *
 * Every field is looked up on access rather than captured at boot, which is what lets the settings
 * page change the gateway address or the token name and have the next request use it without a
 * restart.
 *
 * Two things are worth knowing before editing:
 *
 * 1. a `.volatile()` schema field arrives as a **getter object**, not a value, so it must be
 *    unwrapped with `.get()`; reading it raw turns every path in the plugin into `[object Object]`;
 * 2. `DSH_HOME` is shared by every profile, so every state file carries the profile in its name.
 *    An unscoped file lets one profile's allowlist decide for another.
 * @module dsh-api/config
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  API_KEY_REF,
  DEFAULT_FEEDBACK_EMAIL,
  DEFAULT_QUOTA_PER_UNIT,
  KEY_NAME,
  MODELS_CACHE_FILE,
  PANEL_FILE,
  SELECTION_FILE,
  SITE_FILE,
} from "./constants.js";

/**
 * Read one configuration field, unwrapping a volatile reference when present.
 * @template T
 * @param {any} config @param {string} key @param {T} fallback
 * @returns {T}
 */
export function field(config, key, fallback) {
  let value = config?.[key];
  if (value !== null && typeof value === "object" && typeof value.get === "function") {
    value = value.get();
  }
  if (value === undefined || value === null || value === "") return fallback;
  return value;
}

/** @param {unknown} value @returns {number | undefined} */
function toPositiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined;
}

/**
 * The running profile, sanitized for use in a file name.
 * @param {string} [profile]
 * @returns {string}
 */
export function profileScope(profile) {
  const raw = profile ?? process.env.DSH_PROFILE ?? "";
  const safe = String(raw).toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  return safe === "" ? "" : `-${safe}`;
}

/** @param {string} home @param {string} file @param {string} [profile] */
export function statePath(home, file, profile) {
  const suffix = profileScope(profile);
  if (suffix === "") return join(home, file);
  const dot = file.lastIndexOf(".");
  return join(home, `${file.slice(0, dot)}${suffix}${file.slice(dot)}`);
}

/** Strip trailing slashes and an accidental `/v1`. */
export function normalizeBaseUrl(value) {
  const trimmed = String(value ?? "").trim().replace(/\/+$/, "");
  return trimmed.replace(/\/v1$/, "");
}

/**
 * The credential reference one profile's API key lives under.
 *
 * Lives here, not in `index.js`, because it is a naming rule about configuration and because the
 * tests must be able to import it without pulling in the host's LLM packages — `index.js` imports
 * the adapter, and the adapter imports `@deepseek-ai/dsh-llm`, which a fresh clone does not have
 * until `scripts/link-host.mjs` runs.
 *
 * The encoding is a sanitised upper-case profile plus a short hash of the original. Folding alone
 * maps distinct profiles onto one name (`测试` and `工作` both become empty), and a folded name that
 * starts with a digit would be indistinguishable from the unscoped reference — both silently share
 * a secret between profiles.
 * @param {string} configured the reference from configuration
 * @param {string} [profile]
 * @returns {string}
 */
export function apiKeyRefFor(configured, profile) {
  if (profile === undefined || profile === "" || configured !== API_KEY_REF) return configured;
  const safe = profile.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  let hash = 0;
  for (let index = 0; index < profile.length; index += 1) {
    hash = (hash * 31 + profile.charCodeAt(index)) | 0;
  }
  const suffix = (hash >>> 0).toString(36).toUpperCase().slice(-4).padStart(4, "0");
  return `${API_KEY_REF}_${safe === "" ? "P" : `P_${safe}`}_${suffix}`;
}

/**
 * @param {any} config
 * @param {string} [profile] the host's `profileContext.name`
 */
/**
 * The site address a fresh install carries. Kept as a named constant so "not configured yet" can be
 * detected by comparison rather than by matching a literal in three places.
 */
export const PLACEHOLDER_API_BASE = "https://api.example.com";

export function resolveConfig(config, profile) {
  const dshHome = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  const configuredKeyName = String(field(config, "keyName", "")).trim();
  const quotaPerUnit = Number(field(config, "quotaPerUnit", DEFAULT_QUOTA_PER_UNIT));

  const apiBase = normalizeBaseUrl(field(config, "apiBase", PLACEHOLDER_API_BASE));
  return {
    apiBase,
    /**
     * True when the site address is still the shipped placeholder, i.e. the user has not pointed the
     * plugin at their own relay yet. The panel turns this into first-run guidance instead of showing
     * `api.example.com` as if it were a real site and letting every sign-in fail with "network".
     */
    unconfigured: apiBase === normalizeBaseUrl(PLACEHOLDER_API_BASE),
    apiKeyEnv: String(field(config, "apiKeyEnv", API_KEY_REF)),
    keyName: configuredKeyName === "" ? KEY_NAME : configuredKeyName,
    keyGroup: String(field(config, "keyGroup", "")).trim(),
    requestTimeoutMs: toPositiveInt(field(config, "requestTimeoutMs", 300000)),
    streamIdleTimeoutMs: toPositiveInt(field(config, "streamIdleTimeoutMs", 300000)),
    retries: Math.min(5, toPositiveInt(field(config, "retries", 2)) ?? 2),
    // 0 means "follow the site": /api/status carries the real factor, and a wrong guess turns
    // every money figure in the panel into fiction.
    quotaPerUnit: Number.isFinite(quotaPerUnit) && quotaPerUnit > 0 ? Math.trunc(quotaPerUnit) : DEFAULT_QUOTA_PER_UNIT,
    quotaPerUnitOverride: toPositiveInt(field(config, "quotaPerUnit", undefined)),
    currencySymbol: String(field(config, "currencySymbol", "")).trim(),
    modelsCachePath: String(field(config, "modelsCachePath", statePath(dshHome, MODELS_CACHE_FILE, profile))),
    selectionPath: String(field(config, "selectionPath", statePath(dshHome, SELECTION_FILE, profile))),
    panelPath: String(field(config, "panelPath", statePath(dshHome, PANEL_FILE, profile))),
    sitePath: String(field(config, "sitePath", statePath(dshHome, SITE_FILE, profile))),
    // Where the same files lived before per-profile scoping, for upgrades.
    sharedPanelPath: join(dshHome, PANEL_FILE),
    visibleModels: Array.isArray(config?.visibleModels) ? config.visibleModels.map(String) : [],
    contextWindow: toPositiveInt(field(config, "contextWindow", undefined)),
    defaultContextWindow: toPositiveInt(field(config, "defaultContextWindow", 128000)),
    resetPasswordUrl: String(field(config, "resetPasswordUrl", "")).trim(),
    feedbackEmail: String(field(config, "feedbackEmail", DEFAULT_FEEDBACK_EMAIL)).trim(),
    showSidebarQuota: field(config, "showSidebarQuota", true) !== false,
    autoDefaultModel: field(config, "autoDefaultModel", false) === true,
    healthProbe: field(config, "healthProbe", false) === true,
    probeModel: String(field(config, "probeModel", "")).trim(),
  };
}
