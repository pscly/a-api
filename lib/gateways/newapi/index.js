/**
 * The `newapi` gateway: the one module that knows this product by name.
 *
 * Everything above it talks to {@link ./interface.md} — login, tokens, models, money — and this
 * file maps those verbs onto New API's routes. Swapping the gateway means replacing this
 * directory; no caller changes.
 * @module dsh-api/gateways/newapi
 */
import { NewApiApi } from "./api.js";

export { NewApiApi, encryptPassword, REFRESH_COOKIE } from "./api.js";

/**
 * A gateway bound to one site.
 *
 * Every method takes the caller's `signal` last so a cancelled panel action stops the HTTP
 * request; none of them retries, because retry policy belongs to the layer that knows whether a
 * second attempt is safe.
 */
export class NewApiGateway {
  /**
   * @param {{apiBase: () => string, timeoutMs: () => number, fetchImpl?: any, logger?: any}} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.api = new NewApiApi(deps);
  }

  /** @param {AbortSignal} [signal] */
  siteStatus(signal) {
    return this.api.siteStatus(signal);
  }

  /** @param {AbortSignal} [signal] */
  pricing(signal) {
    return this.api.pricing(signal);
  }

  /** @param {string} username @param {string} password @param {AbortSignal} [signal] */
  login(username, password, signal) {
    return this.api.login(username, password, signal);
  }

  /**
   * Ask the site to mail a reset link.
   *
   * The wrapper has to forward these explicitly — the panel routes call the gateway, not the API
   * object underneath it, so a method that exists only on `api` throws "is not a function" at the
   * worst possible moment: right after someone has forgotten their password.
   * @param {string} email @param {AbortSignal} [signal]
   */
  forgotPassword(email, signal) {
    return this.api.forgotPassword(email, signal);
  }

  /** @param {{email: string, token: string, password?: string}} input @param {AbortSignal} [signal] */
  resetPassword(input, signal) {
    return this.api.resetPassword(input, signal);
  }

  /** @param {any} session @param {AbortSignal} [signal] */
  refresh(session, signal) {
    return this.api.refresh(session, signal);
  }

  /** @param {any} session @param {AbortSignal} [signal] */
  logout(session, signal) {
    return this.api.logout(session, signal);
  }

  /** @param {any} session @param {AbortSignal} [signal] */
  profile(session, signal) {
    return this.api.profile(session, signal);
  }

  /** @param {any} session @param {AbortSignal} [signal] */
  groups(session, signal) {
    return this.api.groups(session, signal);
  }

  /** @param {any} session @param {AbortSignal} [signal] */
  userModels(session, signal) {
    return this.api.userModels(session, signal);
  }

  /** @param {any} session @param {AbortSignal} [signal] */
  listKeys(session, signal) {
    return this.api.listKeys(session, signal);
  }

  /** @param {any} session @param {number} id @param {AbortSignal} [signal] */
  revealKey(session, id, signal) {
    return this.api.revealKey(session, id, signal);
  }

  /** @param {any} session @param {any} options @param {AbortSignal} [signal] */
  createKey(session, options, signal) {
    return this.api.createKey(session, options, signal);
  }

  /** @param {any} session @param {number} id @param {AbortSignal} [signal] */
  deleteKey(session, id, signal) {
    return this.api.deleteKey(session, id, signal);
  }

  /** @param {any} session @param {AbortSignal} [signal] */
  topupInfo(session, signal) {
    return this.api.topupInfo(session, signal);
  }

  /** @param {any} session @param {string} code @param {AbortSignal} [signal] */
  redeem(session, code, signal) {
    return this.api.redeem(session, code, signal);
  }

  /** @param {any} session @param {any} options @param {AbortSignal} [signal] */
  logs(session, options, signal) {
    return this.api.logs(session, options, signal);
  }

  /** @param {any} session @param {any} options @param {AbortSignal} [signal] */
  quotaDates(session, options, signal) {
    return this.api.quotaDates(session, options, signal);
  }

  /** @param {any} session @param {AbortSignal} [signal] */
  affCode(session, signal) {
    return this.api.affCode(session, signal);
  }

  /** @param {string} apiKey @param {AbortSignal} [signal] */
  gatewayModels(apiKey, signal) {
    return this.api.gatewayModels(apiKey, signal);
  }
}
