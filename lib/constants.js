/**
 * Fixed names for this plugin.
 *
 * Everything here is about the DSH side — the provider id the host sees, the credential
 * references, the file names — and stays the same whatever gateway sits behind it. A
 * gateway-specific value belongs in `lib/gateways/<name>/`.
 * @module dsh-api/constants
 */

/** Provider id registered with the host. Changing this renames the model picker entry. */
export const PROVIDER = "newapi";

/** Human-facing plugin name, used in settings and messages. */
export const PLUGIN_NAME = "dsh-api";

/** Settings namespace: the host keys the panel's configuration by this. */
export const SETTINGS_NS = "dsh-api";

/** Credential reference holding the gateway API key (an `sk-…` token). */
export const API_KEY_REF = "DSHAPI_KEY";

/** Credential record scope/id holding the login session. */
export const SESSION_SCOPE = "llm-dshapi";
export const SESSION_ID = "session";

/** Default name given to the API token this plugin creates. */
export const KEY_NAME = "dsh";

/**
 * Refresh the access token this long before it expires.
 *
 * New API issues a 15-minute access token beside a 30-day refresh cookie (`AccessTokenTTL` in
 * `service/auth_token.go`). Two minutes of lead means a request never starts with a token that
 * expires while it is in flight, and a panel action never pays for a needless refresh.
 */
export const ACCESS_TOKEN_LEAD_MS = 2 * 60_000;

/** Local state file names, scoped per profile by `config.js`. */
export const PANEL_FILE = "dshapi-panel.json";
/** Where the panel stores the site address the user typed in (see site-store.js). */
export const SITE_FILE = "dshapi-site.json";
export const SELECTION_FILE = "dshapi-selection.json";
export const MODELS_CACHE_FILE = "dshapi-models.json";

/** The `$1 = N quota` factor New API uses by default (`QuotaPerUnit`). */
export const DEFAULT_QUOTA_PER_UNIT = 500000;

/** Where the panel's 反馈 button sends by default. */
export const DEFAULT_FEEDBACK_EMAIL = "pscly@outlook.com";

/** How long a fetched catalogue or price table stays warm. */
export const CATALOG_TTL_MS = 10 * 60_000;
export const PRICING_TTL_MS = 30 * 60_000;

/**
 * The reasoning efforts an OpenAI-compatible endpoint accepts, least to greatest.
 *
 * `body` is merged into the request when a level is selected; the transport forwards it
 * verbatim, so the field names have to be OpenAI's own.
 */
export const ALL_EFFORTS = [
  { id: "minimal", name: "极低", body: { reasoning_effort: "minimal" } },
  { id: "low", name: "低", body: { reasoning_effort: "low" } },
  { id: "medium", name: "中", body: { reasoning_effort: "medium" } },
  { id: "high", name: "高", body: { reasoning_effort: "high" } },
  { id: "xhigh", name: "很高", body: { reasoning_effort: "xhigh" } },
  { id: "max", name: "最高", body: { reasoning_effort: "max" } },
];

/** The subset a family accepts when it does not take all six. */
export const STANDARD_EFFORTS = ALL_EFFORTS.slice(0, 4);

/**
 * Model id fragments whose upstream accepts `reasoning_effort`.
 *
 * Only a fallback for a sites whose `/api/pricing` is unavailable: the price table carries a
 * `思考` tag per model, which is a fact about *this* deployment and beats a name pattern.
 */
export const REASONING_HINTS = ["deepseek-v4", "deepseek-reasoner", "deepseek-r1", "gpt-5", "gpt-6", "o3", "o4"];

/**
 * Families that reject `minimal`, with the levels they do accept.
 *
 * Offering a level the upstream rejects is worse than offering fewer: the failure only shows up
 * when the user sends a message, and the model then refuses to answer at all.
 */
export const EFFORT_OVERRIDES = [
  { match: "gpt-6.2", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { match: "gpt-6.1", efforts: ["low", "medium", "high", "xhigh", "max"] },
];

/**
 * The effort levels one model accepts.
 * @param {string} id
 * @returns {Array<{id: string, name: string, body: Record<string, string>}>}
 */
export function effortsFor(id) {
  const lower = String(id ?? "").toLowerCase();
  const override = EFFORT_OVERRIDES.find((entry) => lower.includes(entry.match));
  if (override === undefined) return STANDARD_EFFORTS;
  const allowed = new Set(override.efforts);
  return ALL_EFFORTS.filter((effort) => allowed.has(effort.id));
}
