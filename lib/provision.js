/**
 * Sign in and make the account usable.
 *
 * "Usable" means: a session stored, a token whose plaintext actually works, and the catalogue
 * fetched. Each step reports its own outcome so the panel can show what worked instead of one
 * opaque failure — and so a provisioning bug names the step it broke instead of hiding behind
 * "登录失败".
 * @module dsh-api/provision
 */
import { GatewayError, isMaskedKey } from "./util.js";

/** @param {string} id @param {string} label @param {boolean} ok @param {string} [detail] @param {string} [tone] */
function step(id, label, ok, detail, tone) {
  return { id, label, ok, detail, ...(tone === undefined ? {} : { tone }) };
}

/** Run one optional read, returning `{ok, value}` instead of throwing. */
async function attempt(run) {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

/** @param {unknown} error */
function describe(error) {
  if (error instanceof GatewayError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Pick the token to use.
 *
 * `preferredName` wins when the account already has one by that name and it is usable; `keyGroup`
 * optionally names a group the token should live in. A token whose group does not match is
 * replaced rather than reused, because a token in the wrong group either cannot call the models
 * the user expects or is billed at the wrong rate.
 * @param {{keys: any[], name: string, group?: string | number}} input
 */
export function pickToken({ keys, name, group }) {
  const wantsGroup = group !== undefined && group !== null && String(group) !== "";
  const candidates = (Array.isArray(keys) ? keys : [])
    .filter((entry) => entry !== null && typeof entry === "object")
    .filter((entry) => Number.isSafeInteger(entry.id) && entry.id > 0)
    // A disabled, expired or exhausted token would be reused and then fail on the first call.
    .filter((entry) => entry.status === undefined || entry.status === 1
      || entry.status === "active" || entry.status === "enabled")
    .filter((entry) => entry.name === name)
    // The group is part of the identity: a same-named token in the wrong group bills at the wrong
    // rate. Testing it after `.find()` meant a wrong-group first match made the whole lookup fail,
    // so the plugin minted a fresh duplicate on every login.
    .filter((entry) => !wantsGroup || String(entry.groupId ?? "") === String(group));
  // Newest first: the site lists by descending id, and the newest same-named token is the one a
  // previous provision created.
  return [...candidates].sort((left, right) => right.id - left.id)[0];
}

/**
 * Fail early with a sentence that names the problem, instead of storing a masked key.
 * @param {string} key
 */
export function assertUsableKey(key) {
  if (typeof key !== "string" || key === "") {
    throw new GatewayError("站点没有返回令牌明文。到站点控制台复制一个令牌，粘贴到插件设置里。", {
      code: "key_not_returned",
    });
  }
  if (isMaskedKey(key)) {
    throw new GatewayError(
      "站点返回的是掩码令牌（带 *），不能用来调用。这个版本的 New API 需要单独请求明文；如果反复失败，到站点控制台复制令牌手动粘贴。",
      { code: "masked_key" },
    );
  }
}

/**
 * @param {object} deps
 * @param {any} deps.gateway the bound gateway
 * @param {string} [deps.username] omitted when a session already exists and only a key is missing
 * @param {string} [deps.password]
 * @param {string} [deps.keyName]
 * @param {string | number} [deps.group]
 * @param {any} [deps.existingSession] a stored session to reuse instead of logging in
 * @param {(session: any) => Promise<void>} deps.saveSession
 * @param {(key: string) => Promise<void>} deps.saveApiKey
 * @param {(key: string) => Promise<number>} deps.refreshCatalog
 * @param {(id: number) => Promise<void>} [deps.recordManagedKey]
 * @param {any} [deps.logger]
 */
export async function provisionAccount(deps) {
  const { gateway, keyName } = deps;
  const steps = [];

  let auth = deps.existingSession;
  if (auth === undefined) {
    auth = await gateway.login(deps.username, deps.password);
    steps.push(step("account", "账号", true, auth.username || deps.username));
  } else {
    steps.push(step("account", "账号", true, auth.username ?? "已登录"));
  }
  await deps.saveSession(auth);

  const profile = await attempt(() => gateway.profile(auth));
  steps.push(
    profile.ok
      ? step("profile", "账号资料", true, quotaLine(profile.value))
      : step("profile", "账号资料", false, describe(profile.error), "warn"),
  );

  const listed = await attempt(() => gateway.listKeys(auth));
  const keys = listed.ok ? listed.value : [];
  steps.push(
    listed.ok
      ? step("tokens", "已有令牌", true, `${keys.length} 个`)
      : step("tokens", "已有令牌", false, describe(listed.error), "warn"),
  );

  // Creating a token because the *listing* failed would leave a duplicate behind on every
  // transient error. If the account's tokens cannot be read, stop and say so.
  if (!listed.ok) {
    throw withSteps(
      new GatewayError(`读不到账号已有的令牌，先不新建以免重复：${describe(listed.error)}`, { code: "keys_unreadable" }),
      steps,
    );
  }

  const existing = pickToken({ keys, name: keyName, group: deps.group });
  let token;
  let key;
  /**
   * Whether this run created the token. Reused tokens belong to the account, not to this plugin:
   * recording their id made «删掉插件建的令牌» delete a token the user made by hand (same name is not
   * ownership), and a deleted secret cannot be recovered from the panel.
   */
  let createdHere = false;

  if (existing !== undefined) {
    const revealed = await attempt(() => gateway.revealKey(auth, existing.id));
    if (revealed.ok) {
      key = revealed.value;
      token = { id: existing.id, name: existing.name };
      steps.push(step("key-reuse", "复用令牌", true, existing.name));
    } else {
      steps.push(step("key-reuse", "复用令牌", false, describe(revealed.error), "warn"));
    }
  }

  if (key === undefined) {
    createdHere = true;
    const created = await attempt(() => gateway.createKey(auth, { name: keyName, groupId: deps.group }));
    if (!created.ok) {
      steps.push(step("key-create", "创建令牌", false, describe(created.error)));
      throw withSteps(
        new GatewayError(describe(created.error), { code: created.error?.code ?? "key_create_failed" }),
        steps,
      );
    }
    token = created.value;
    key = created.value.key;
    steps.push(step("key-create", "创建令牌", true, `已创建 ${keyName}`));
  }

  const usable = await attempt(async () => assertUsableKey(key));
  if (!usable.ok) throw withSteps(new GatewayError(describe(usable.error), { code: "masked_key" }), steps);

  // Recorded only after the key is proven usable and stored: an id recorded for a key that never
  // worked is an id 删除插件建的令牌 would happily delete.
  await deps.saveApiKey(key);
  if (createdHere) {
    await deps.recordManagedKey?.(token.id);
  } else {
    // A reused token is not ours to delete; drop any id recorded by an earlier run so the delete
    // button cannot reach it later.
    await deps.clearManagedKeyId?.();
  }
  steps.push(step("save", "保存凭据", true));

  const count = await attempt(() => deps.refreshCatalog(key));
  steps.push(
    count.ok
      ? step("catalog", "同步模型", true, `${count.value} 个模型`)
      : step("catalog", "同步模型", false, describe(count.error), "warn"),
  );

  return {
    auth,
    token,
    profile: profile.ok ? profile.value : undefined,
    steps,
    // "ready" means the pieces a chat needs are in place; a failed catalogue is a warning,
    // because the panel can still show the account and let the user retry.
    ready: true,
  };
}

/**
 * Attach the provisioning steps to a failure.
 *
 * The panel shows the step list to explain what worked. Throwing that away turned "the token step
 * failed" into "登录失败", which is the one sentence a user cannot act on.
 * @param {GatewayError} error @param {any[]} steps
 */
function withSteps(error, steps) {
  error.steps = steps;
  return error;
}

/** @param {any} profile */
function quotaLine(profile) {
  const quota = Number(profile?.quota);
  if (!Number.isFinite(quota)) return undefined;
  return `剩余额度 ${quota}`;
}
