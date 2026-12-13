/**
 * Panel-owned state: which models to show, per-model corrections, and the two "already did this
 * once" flags.
 *
 * None of it belongs in the settings document. A list of upstream ids is not a schema, and a
 * per-model number the operator never set is noise in a YAML file. Both live in one small sidecar
 * next to the catalog cache instead.
 * @module dsh-api/panel-store
 */

import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "./util.js";

/**
 * @typedef {object} PanelState
 * @property {string[]} visible allowlist; empty means "show every model"
 * @property {Record<string, number>} contextOverrides
 * @property {boolean} defaultModelApplied
 * @property {number} [managedKeyId]
 * @property {string[]} [pinned] ids the user pinned to the top of the picker
 */

/** Longest model id worth keeping; anything longer is a corrupt line, not a model. */
const MAX_ID_LENGTH = 200;
/** Most ids to keep, so a runaway file cannot make the picker enormous. */
const MAX_IDS = 2000;

export class PanelStore {
  /**
   * @param {object} deps
   * @param {() => string} deps.path where the sidecar lives
   * @param {() => string} [deps.sharedPath] older location, read once on upgrade
   * @param {() => string} [deps.legacyPath] allowlist-only file written by 0.1.x
   * @param {{warn: Function}} [deps.logger]
   */
  constructor(deps) {
    this.deps = deps;
    this.logger = deps.logger ?? { warn() {} };
    /** @type {PanelState} */
    this.state = { visible: [], contextOverrides: {}, defaultModelApplied: false };
    this.loaded = false;
    this.loading = undefined;
  }

  /**
   * Read the sidecar once.
   *
   * Every mutator awaits this first: a route that wrote before the file was read would persist the
   * empty defaults over a user's allowlist, which is exactly what happened when only `/status`
   * loaded it.
   */
  async load() {
    if (this.loaded) return this.state;
    if (this.loading !== undefined) return this.loading;
    this.loading = (async () => {
      const fromJson = async (path) => {
        try {
          return JSON.parse(await readFile(path, "utf8"));
        } catch {
          return undefined;
        }
      };

      const parsed = await fromJson(this.deps.path());
      if (parsed !== undefined) {
        this.state = normalizeState(parsed);
        this.loaded = true;
        this.loading = undefined;
        return this.state;
      }

      // A file from before per-profile scoping: read it once so an upgrade keeps the allowlist
      // and the "default model already applied" flag, then write the scoped one.
      const sharedPath = this.deps.sharedPath?.();
      if (sharedPath) {
        const shared = await fromJson(sharedPath);
        if (shared !== undefined) {
          this.state = normalizeState(shared);
          await this.#persist().catch(() => {});
          this.loaded = true;
          this.loading = undefined;
          return this.state;
        }
      }

      const legacyPath = this.deps.legacyPath?.();
      if (legacyPath) {
        const legacy = await fromJson(legacyPath);
        if (Array.isArray(legacy?.ids)) {
          this.state = normalizeState({ visible: legacy.ids });
          await this.#persist().catch(() => {});
        }
      }
      this.loaded = true;
      this.loading = undefined;
      return this.state;
    })();
    return this.loading;
  }

  /**
   * Forget everything that was learned about *a* site: its model allowlist, per-model window
   * overrides and pins.
   *
   * Model ids belong to one relay. Keeping them after the site address changes means the next site's
   * picker is filtered by a list of names it has never heard of — and "全部模型都消失了" is a much
   * worse symptom than "重新选一次".
   * @returns {Promise<void>}
   */
  async clearOverrides() {
    await this.load();
    this.state = {
      ...this.state,
      visible: [],
      contextOverrides: {},
      pinned: [],
    };
    await this.#persist();
  }

  /**
   * Whether this install already pointed DSH's default model here.
   *
   * Once only: if the user later picks another provider on purpose, the plugin must not fight
   * them for it on every start.
   */
  defaultModelApplied() {
    return this.state.defaultModelApplied === true;
  }

  async markDefaultModelApplied() {
    await this.load();
    if (this.state.defaultModelApplied === true) return;
    this.state.defaultModelApplied = true;
    await this.#persist();
  }

  /**
   * The id of the API key this plugin created, when it knows one.
   *
   * Matching by name is not ownership: `dsh` is a plausible name for a key someone made by hand,
   * and provisioning deletes an ungrouped key before creating a replacement. A deleted secret
   * cannot be recovered, so the deletion is limited to keys whose id was recorded here.
   */
  managedKeyId() {
    const id = this.state.managedKeyId;
    return typeof id === "number" && Number.isFinite(id) ? id : undefined;
  }

  /** @param {number | undefined} id */
  async setManagedKeyId(id) {
    await this.load();
    if (typeof id !== "number" || !Number.isFinite(id)) return;
    this.state.managedKeyId = id;
    await this.#persist();
  }

  /** Forget the recorded key id, after the plugin deletes the token it created. */
  async clearManagedKeyId() {
    await this.load();
    if (this.state.managedKeyId === undefined) return;
    delete this.state.managedKeyId;
    await this.#persist();
  }

  /** @returns {string[]} allowlist; empty means "show every model" */
  visible() {
    return this.state.visible;
  }

  /** @returns {string[]} */
  pinned() {
    return this.state.pinned ?? [];
  }

  /** @param {string} id @returns {number | undefined} */
  contextOverride(id) {
    const value = this.state.contextOverrides[id];
    return typeof value === "number" && value > 0 ? value : undefined;
  }

  /** @returns {Record<string, number>} */
  contextOverrides() {
    return { ...this.state.contextOverrides };
  }

  /**
   * @param {string[]} ids an empty list restores "show all"
   * @returns {Promise<string[]>}
   */
  async setVisible(ids) {
    await this.load();
    this.state.visible = cleanIds(ids);
    await this.#persist();
    return this.state.visible;
  }

  /**
   * @param {string[]} ids
   * @returns {Promise<string[]>}
   */
  async setPinned(ids) {
    await this.load();
    this.state.pinned = cleanIds(ids, 24);
    await this.#persist();
    return this.state.pinned;
  }

  /**
   * @param {string} id model id
   * @param {number | null | undefined} value positive tokens, or null/undefined to clear
   * @returns {Promise<Record<string, number>>}
   */
  async setContextOverride(id, value) {
    await this.load();
    const modelId = String(id ?? "").trim();
    if (modelId === "") return this.contextOverrides();

    if (value === null || value === undefined || value === "") {
      delete this.state.contextOverrides[modelId];
    } else {
      const clamped = clampContext(value);
      if (clamped === undefined) {
        // A non-numeric value used to surface as "收到 NaN", which reads like a crash rather than a
        // validation message.
        const shown = typeof value === "number" && !Number.isFinite(value) ? "无效数字" : String(value);
        throw new TypeError(`上下文窗口要填数字，范围 1024 到 1000 万；这次收到「${shown}」`);
      }
      this.state.contextOverrides[modelId] = clamped;
    }
    await this.#persist();
    return this.contextOverrides();
  }

  snapshot() {
    return {
      visible: [...this.state.visible],
      pinned: [...(this.state.pinned ?? [])],
      contextOverrides: { ...this.state.contextOverrides },
      defaultModelApplied: this.state.defaultModelApplied === true,
      managedKeyId: this.state.managedKeyId,
    };
  }

  async #persist() {
    try {
      await mkdir(dirname(this.deps.path()), { recursive: true });
      await writeFileAtomic(this.deps.path(), JSON.stringify(this.state, null, 0), { mode: 0o600 });
    } catch (error) {
      this.logger.warn?.(
        `[dshapi] 面板状态保存失败：${error instanceof Error ? error.message : error}`,
      );
    }
  }
}

/** @returns {PanelState} */
export function normalizeState(raw) {
  /** @type {PanelState} */
  const state = { visible: [], contextOverrides: {}, defaultModelApplied: raw?.defaultModelApplied === true };
  if (typeof raw?.managedKeyId === "number" && Number.isFinite(raw.managedKeyId)) {
    state.managedKeyId = raw.managedKeyId;
  }

  const list = Array.isArray(raw?.visible) ? raw.visible : Array.isArray(raw?.ids) ? raw.ids : [];
  state.visible = cleanIds(list);
  if (Array.isArray(raw?.pinned)) state.pinned = cleanIds(raw.pinned, 24);

  const overrides = raw?.contextOverrides;
  if (overrides !== null && typeof overrides === "object") {
    for (const [id, value] of Object.entries(overrides)) {
      const clamped = clampContext(value);
      if (typeof id === "string" && id !== "" && clamped !== undefined) {
        state.contextOverrides[id] = clamped;
      }
    }
  }
  return state;
}

/**
 * @param {unknown} ids
 * @param {number} [limit]
 * @returns {string[]}
 */
export function cleanIds(ids, limit = MAX_IDS) {
  if (!Array.isArray(ids)) return [];
  // Only strings: `String(id)` turned `1` into "1" and `{}` into "[object Object]", putting junk
  // into the allowlist that can never match a model. A hand-edited file is the realistic arrival.
  return [...new Set(
    ids
      .filter((id) => typeof id === "string")
      .map((id) => id.trim())
      .filter((id) => id !== "" && id.length <= MAX_ID_LENGTH),
  )].slice(0, limit);
}

/**
 * Clamp a per-model capacity to something a real model could have.
 *
 * The file is editable by hand and a typo should not become a promise the host acts on: a
 * capacity of `1e300` makes compaction never fire, and over-claiming is the direction that breaks
 * a long session with a 400 from upstream. 10M is far above the largest window in use; below 1k
 * no model is usable.
 */
export function clampContext(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  const whole = Math.trunc(n);
  if (whole < 1024) return undefined;
  return Math.min(whole, 10_000_000);
}
