/**
 * Run every test file in this directory, in order, and report one combined result.
 *
 * Order matters slightly: the checks that read the source (unused imports, dead exports) run first
 * because a broken import makes every later failure a symptom instead of a cause. The client test
 * runs last because it is the only one that needs `react` installed.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const FILES = [
  "smoke.mjs",
  "edges.mjs",
  "client-load.mjs",
];

const started = Date.now();
let failed = 0;

for (const file of FILES) {
  const at = Date.now();
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL(file, import.meta.url))], { stdio: "inherit" });
    child.on("exit", (value) => resolve(value ?? 1));
  });
  const ms = Date.now() - at;
  if (code !== 0) {
    failed += 1;
    console.error(`\n✗ ${file} 失败（${ms} ms）`);
  } else {
    console.log(`\n✓ ${file}（${ms} ms）`);
  }
}

const total = Date.now() - started;
if (failed > 0) {
  console.error(`\n${failed}/${FILES.length} 个测试文件失败，共 ${total} ms`);
  process.exit(1);
}
console.log(`\n${FILES.length} 个测试文件全部通过，共 ${total} ms`);
