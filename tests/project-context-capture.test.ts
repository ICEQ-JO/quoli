import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureProjectContext } from "../server/project-context-capture.ts";

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function repo() {
  const temp = mkdtempSync(join(tmpdir(), "quoli-cap-"));
  const root = join(temp, "repo");
  execFileSync("git", ["init", "-q", root]);
  git(root, ["config", "user.email", "t@example.test"]);
  git(root, ["config", "user.name", "T"]);
  writeFileSync(join(root, "a.txt"), "hello\n");
  git(root, ["add", "a.txt"]);
  git(root, ["commit", "-qm", "init"]);
  return {
    temp,
    root,
    cleanup() {
      rmSync(temp, { recursive: true, force: true });
    },
  };
}

test("capture omits symlinks/nested repos and does not read symlink target bytes", () => {
  const f = repo();
  try {
    const outside = join(f.temp, "outside.txt");
    writeFileSync(outside, "SECRET_OUTSIDE\n");
    symlinkSync(outside, join(f.root, "leak.txt"));

    const nested = join(f.root, "nested");
    mkdirSync(nested);
    execFileSync("git", ["init", "-q", nested]);
    git(nested, ["config", "user.email", "t@example.test"]);
    git(nested, ["config", "user.name", "T"]);
    writeFileSync(join(nested, "x.txt"), "nested\n");
    git(nested, ["add", "x.txt"]);
    git(nested, ["commit", "-qm", "init"]);

    const c = captureProjectContext(f.root);
    const omissions = new Map(c.manifest.omissions.map((o) => [o.path, o.reason]));
    assert.equal(omissions.get("leak.txt"), "symlink");
    assert.equal(omissions.get("nested"), "outside_root");
    const text = JSON.stringify(c.manifest);
    assert.equal(text.includes("SECRET_OUTSIDE"), false);
    assert.equal(text.includes("nested"), true); // path only as omission metadata
    // admitted files do not include nested contents
    assert.equal(
      c.manifest.files.some((x) => x.path.startsWith("nested/")),
      false,
    );
  } finally {
    f.cleanup();
  }
});

test("capture rejects a dirty file changed after probing even when size, mtime and Git status stay equal", () => {
  const f = repo();
  try {
    const file = join(f.root, "a.txt");
    writeFileSync(file, "dirty-one\n");
    const before = statSync(file);
    let probed = false;
    assert.throws(
      () =>
        captureProjectContext(f.root, {
          afterProbe(path) {
            if (path === "a.txt") {
              probed = true;
              writeFileSync(file, "dirty-two\n");
              utimesSync(file, before.atime, before.mtime);
            }
          },
        }),
      /Checkout changed during capture/,
    );
    assert.equal(probed, true);
  } finally {
    f.cleanup();
  }
});

test("capture rejects index mutation after probing", () => {
  const f = repo();
  try {
    assert.throws(
      () =>
        captureProjectContext(f.root, {
          afterProbe() {
            git(f.root, ["update-index", "--chmod=+x", "a.txt"]);
          },
        }),
      /Checkout changed during capture/,
    );
  } finally {
    f.cleanup();
  }
});

test("capture rejects invalid UTF8 names and omits invalid UTF8 content", () => {
  const f = repo();
  try {
    writeFileSync(join(f.root, "binary.txt"), Buffer.from([0xc3, 0x28]));
    assert.equal(
      captureProjectContext(f.root).manifest.omissions.find((o) => o.path === "binary.txt")?.reason,
      "binary",
    );
    const invalid = Buffer.concat([Buffer.from(`${f.root}/invalid-`), Buffer.from([0xff])]);
    writeFileSync(invalid, "synthetic");
    assert.throws(() => captureProjectContext(f.root), /cannot be represented safely/);
  } finally {
    f.cleanup();
  }
});

test("capture counts Unicode codepoints through the 512-character nested path boundary", () => {
  const f = repo();
  try {
    const segments = Array(12).fill("😀".repeat(40));
    const dir = join(f.root, ...segments);
    mkdirSync(dir, { recursive: true });
    const relative = [...segments, "x".repeat(20)].join("/");
    assert.equal([...relative].length, 512);
    writeFileSync(join(f.root, relative), "x");
    assert.ok(captureProjectContext(f.root).manifest.files.some((file) => file.path === relative));
    writeFileSync(join(dir, "x".repeat(21)), "x");
    assert.throws(() => captureProjectContext(f.root), /cannot be represented safely/);
  } finally {
    f.cleanup();
  }
});

test("capture enforces admitted file size and 5000-entry boundaries", () => {
  const f = repo();
  try {
    writeFileSync(join(f.root, "at-limit.txt"), Buffer.alloc(512 * 1024, 97));
    writeFileSync(join(f.root, "too-large.txt"), Buffer.alloc(512 * 1024 + 1, 97));
    const c = captureProjectContext(f.root).manifest;
    assert.equal(c.files.find((file) => file.path === "at-limit.txt")?.size_bytes, 512 * 1024);
    assert.equal(c.omissions.find((file) => file.path === "too-large.txt")?.reason, "oversized");
    rmSync(join(f.root, "at-limit.txt"));
    rmSync(join(f.root, "too-large.txt"));
    for (let i = 0; i < 4999; i++)
      writeFileSync(join(f.root, `f${i.toString().padStart(4, "0")}`), "");
    assert.equal(captureProjectContext(f.root).manifest.files.length, 5000);
    writeFileSync(join(f.root, "one-too-many"), "");
    assert.throws(() => captureProjectContext(f.root), /exceeds the supported limit/);
  } finally {
    f.cleanup();
  }
});

test("capture rejects a manifest above its encoded byte budget", () => {
  const f = repo();
  try {
    for (let i = 0; i < 3500; i++)
      writeFileSync(join(f.root, `${i.toString().padStart(4, "0")}${"x".repeat(235)}`), "");
    assert.throws(() => captureProjectContext(f.root), /exceeds the supported limit/);
  } finally {
    f.cleanup();
  }
});

test("capture sorts by UTF-8 byte order and keeps unicode codepoint length valid", () => {
  const f = repo();
  try {
    // 'a' (U+0061) < 'é' (U+00E9, UTF-8 C3 A9) < '☺' (U+263A, UTF-8 E2 98 BA)
    writeFileSync(join(f.root, "é.txt"), "e\n");
    writeFileSync(join(f.root, "b.txt"), "b\n");
    const quoted = "space ' $(touch canary).txt";
    writeFileSync(join(f.root, quoted), "synthetic\n");
    git(f.root, ["add", "."]);
    const c = captureProjectContext(f.root);
    const names = c.manifest.files.map((x) => x.path);
    const b = names.indexOf("b.txt");
    const e = names.indexOf("é.txt");
    assert.ok(b >= 0 && e >= 0);
    assert.ok(b < e); // 'b' (62) < C3
    assert.ok(names.includes(quoted));
    assert.equal(existsSync(join(f.root, "canary")), false);
  } finally {
    f.cleanup();
  }
});

test("capture reports clean tracked blob sha and omits binary", () => {
  const f = repo();
  try {
    writeFileSync(join(f.root, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    const c = captureProjectContext(f.root);
    const a = c.manifest.files.find((x) => x.path === "a.txt");
    assert.ok(a);
    assert.equal(a?.kind, "tracked");
    assert.match(a?.blob_sha ?? "", /^[0-9a-f]{40,64}$/);
    assert.equal(
      c.manifest.omissions.some((o) => o.path === "bin.dat" && o.reason === "binary"),
      true,
    );
  } finally {
    f.cleanup();
  }
});

test("tracked nested-repo descendants are omitted before probing (review probe)", () => {
  const temp = mkdtempSync(join(tmpdir(), "quoli-cap-probe-"));
  const root = join(temp, "repo");
  try {
    execFileSync("git", ["init", "-q", root]);
    git(root, ["config", "user.email", "t@example.test"]);
    git(root, ["config", "user.name", "T"]);
    mkdirSync(join(root, "nested"), { recursive: true });
    writeFileSync(join(root, "nested", "file.txt"), "inner\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "init"]);
    // now make nested an independent repo after it was tracked
    execFileSync("git", ["init", "-q", join(root, "nested")]);

    const c = captureProjectContext(root);
    assert.equal(
      c.manifest.files.some((x) => x.path.startsWith("nested/")),
      false,
    );
    assert.equal(
      c.manifest.omissions.some((o) => o.path.startsWith("nested/") && o.reason === "outside_root"),
      true,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("symlinked parent directory is not followed", () => {
  const temp = mkdtempSync(join(tmpdir(), "quoli-cap-symp-"));
  const root = join(temp, "repo");
  const outside = join(temp, "outside");
  try {
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "SECRET\n");
    execFileSync("git", ["init", "-q", root]);
    git(root, ["config", "user.email", "t@example.test"]);
    git(root, ["config", "user.name", "T"]);
    writeFileSync(join(root, "ok.txt"), "ok\n");
    symlinkSync(outside, join(root, "linked"));
    git(root, ["add", "ok.txt"]);
    git(root, ["commit", "-qm", "init"]);
    // linked/secret.txt would be visible via symlink; must not be admitted/read
    const c = captureProjectContext(root);
    const text = JSON.stringify(c.manifest);
    assert.equal(text.includes("SECRET"), false);
    assert.equal(
      c.manifest.files.some((x) => x.path.includes("secret")),
      false,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
