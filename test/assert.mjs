/**
 * Minimal assertion helpers, so the suite needs no test framework.
 *
 * The package ships no devDependencies on purpose: `npm test` must work on a fresh clone with
 * nothing but Node.
 * @module dsh-api/test/assert
 */

let passed = 0;
let failed = 0;
/** @type {string[]} */
const failures = [];

/**
 * @param {string} label
 * @param {boolean} condition
 * @param {string} [detail]
 */
export function ok(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${label}`);
    return;
  }
  failed += 1;
  const message = detail === undefined ? label : `${label} — ${detail}`;
  failures.push(message);
  console.error(`  ✗ ${message}`);
}

/**
 * @param {string} label
 * @param {unknown} actual
 * @param {unknown} expected
 */
export function equal(label, actual, expected) {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  ok(label, same, same ? undefined : `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

/**
 * @param {string} label
 * @param {RegExp} pattern
 * @param {unknown} value
 */
export function matches(label, pattern, value) {
  const text = String(value ?? "");
  ok(label, pattern.test(text), `「${text.slice(0, 160)}」不匹配 ${pattern}`);
}

/**
 * Run an async body and capture the thrown value, so a test can assert on the failure instead of
 * turning a red suite into an unhandled rejection.
 * @param {() => Promise<any>} run
 * @returns {Promise<{ok: boolean, value?: any, error?: any}>}
 */
export async function attempt(run) {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

/** @param {string} title */
export function group(title) {
  console.log(`\n${title}`);
}

/** Finish the file: exit non-zero when anything failed. */
export function report() {
  const total = passed + failed;
  if (failed === 0) {
    console.log(`\n全部 ${total} 项通过`);
    process.exit(0);
  }
  console.error(`\n${failed}/${total} 项失败：`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
