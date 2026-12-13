/**
 * The site address the user typed into the panel.
 *
 * Until now the only way to point this plugin at a relay was editing the profile's
 * `cordis.patch.yml`: the panel rendered `apiBase` as read-only text, a fresh install pointed at
 * `https://api.example.com`, and the first thing a new user saw was a sign-in form that could not
 * work. Editing YAML is a fine escape hatch, but it cannot be the *only* path — a GUI user cannot get
 * past it, and the file ships with an empty-array marker that breaks parsing if appended to naively.
 *
 * The plugin cannot safely rewrite the profile's patch (it is hand-edited, commented, and owned by
 * the host), so the value lives in the plugin's own sidecar instead. Precedence:
 *
 *   1. `apiBase` in the profile patch, when it is not the shipped placeholder — an explicit config
 *      value outranks anything the panel wrote.
 *   2. This sidecar.
 *   3. The placeholder, which `resolveConfig` reports as `unconfigured`.
 *
 * Storing it here also means a change applies on the next request: no restart, no YAML.
 * @module dsh-api/site-store
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { normalizeBaseUrl } from "./util.js";

/** @typedef {{ apiBase: string }} SiteState */

export class SiteStore {
  /**
   * @param {object} deps
   * @param {() => string} deps.path where the sidecar lives
   * @param {{info?: Function, warn?: Function}} [deps.logger]
   */
  constructor(deps) {
    this.deps = deps;
    this.logger = deps.logger ?? {};
    /** @type {SiteState} */
    this.state = { apiBase: "" };
    this.loaded = false;
    this.loading = undefined;
  }

  /** @returns {Promise<SiteState>} */
  async load() {
    if (this.loaded) return this.state;
    if (this.loading !== undefined) return this.loading;
    this.loading = (async () => {
      try {
        const parsed = JSON.parse(await readFile(this.deps.path(), "utf8"));
        if (parsed !== null && typeof parsed === "object" && typeof parsed.apiBase === "string") {
          this.state = { apiBase: parsed.apiBase };
        }
      } catch {
        // Absent or unreadable: fall back to "not set", which is exactly what it means.
      }
      this.loaded = true;
      this.loading = undefined;
      return this.state;
    })();
    return this.loading;
  }

  /** The stored address, or "" when the user has not set one. @returns {string} */
  apiBase() {
    return this.state.apiBase;
  }

  /**
   * Replace the stored address.
   *
   * An empty string clears it, which puts the plugin back on the profile's config (or the
   * placeholder). Validation lives at the route; this only persists.
   * @param {string} apiBase
   * @returns {Promise<void>}
   */
  async setApiBase(apiBase) {
    await this.load();
    const next = apiBase === "" ? "" : normalizeBaseUrl(apiBase);
    this.state = { apiBase: next };
    const path = this.deps.path();
    await mkdir(dirname(path), { recursive: true });
    // Write-then-rename so a crash mid-write cannot leave a truncated file that reads as "unset".
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    await rename(temp, path);
    this.logger.info?.(`[dshapi] 站点地址已保存：${next === "" ? "（清空）" : next}`);
  }
}
