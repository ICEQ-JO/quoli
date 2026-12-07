import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("project CLI installs, diagnoses and removes hooks without starting legacy setup", () => {
  const temp = mkdtempSync(join(tmpdir(), "quoli-project-cli-"));
  const root = join(temp, "repo");
  const home = join(temp, "home");
  execFileSync("git", ["init", "-q", root]);
  const cli = fileURLToPath(new URL("../server/cli.ts", import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), cli, "project", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, HOME: home, QUOLI_HOME: home, QUOLI_NO_UPDATE_CHECK: "1" },
    });
  try {
    assert.equal(run("doctor", root).status, 1);
    const installed = run("setup", root);
    assert.equal(installed.status, 0, installed.stderr);
    const result = run("doctor", root);
    assert.equal(result.status, 0, result.stderr);
    const doctor = JSON.parse(result.stdout);
    assert.equal(doctor.installed, true);
    assert.equal(doctor.mode, "local");
    assert.deepEqual(doctor.errors, []);
    assert.match(doctor.eventEvidence.note, /does not prove/);
    assert.equal(existsSync(join(home, ".claude", "settings.json")), false);
    assert.equal(existsSync(join(home, "sync.json")), false);
    assert.match(
      readFileSync(join(root, ".claude", "settings.local.json"), "utf8"),
      /--quoli-project-capture-v1/,
    );
    assert.equal(run("link", "not-an-id", "not-a-code", "--accept-project-storage").status, 1);
    assert.equal(run("remove", root).status, 0);
    assert.equal(run("doctor", root).status, 1);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
