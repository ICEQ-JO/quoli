// Real synthetic browser acceptance for the shared hosted board (#221).
// Each existing matrix supplies auth/RPC fixtures and asserts behavior; no live services.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

for (const suite of ["projects", "sessions", "code-graph", "infra"]) {
  const script = `scripts/check-hosted-${suite}.mjs`;
  const env = { ...process.env };
  if (env.QUOLI_SCREENSHOT_DIR) env.QUOLI_SCREENSHOT_DIR = join(env.QUOLI_SCREENSHOT_DIR, suite);
  const result = spawnSync(process.execPath, [script], { env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log("ok: shared hosted board acceptance (onboarding, sessions, graph, infrastructure)");
