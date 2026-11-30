import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolCall } from "../shared/model.ts";
import { editedSymbols, editsOf } from "../web/src/lenses/map/edits.ts";

const edit = (
  input: Record<string, unknown>,
  files = ["src/a.ts"],
  status: ToolCall["status"] = "ok",
): ToolCall => ({ id: "c1", category: "edit", status, files, input }) as ToolCall;

test("successful replacement produces evidence for its admitted file", () => {
  assert.deepEqual(editsOf(edit({ new_string: "const x = 1;" })), [
    {
      file: "src/a.ts",
      added: ["const x = 1;"],
      whole: false,
    },
  ]);
  assert.deepEqual(editsOf(edit({ new_string: "x" }, ["src/a.ts"], "failed")), []);
});

test("snake_case and camelCase replacement fields are captured", () => {
  assert.deepEqual(editsOf(edit({ new_string: "a" }))[0]?.added, ["a"]);
  assert.deepEqual(editsOf(edit({ newString: "b" }))[0]?.added, ["b"]);
  assert.deepEqual(
    editsOf(edit({ edits: [{ new_string: "a" }, { newString: "b" }, { old_string: "x" }] }))[0]
      ?.added,
    ["a", "b"],
  );
});

test("whole-file writes retain file-level evidence without symbol text", () => {
  assert.deepEqual(editsOf(edit({ content: "export const a = 1;\n" })), [
    { file: "src/a.ts", added: [], whole: true },
  ]);
});

test("non-ok, non-edit, malformed or unadmitted input cannot invent seeds", () => {
  assert.deepEqual(editsOf(edit({ new_string: "x" }, ["src/a.ts"], "running")), []);
  assert.deepEqual(editsOf(edit({ new_string: "x" }, ["src/a.ts"], "failed")), []);
  assert.deepEqual(editsOf({ ...edit({ new_string: "x" }), category: "run" } as ToolCall), []);
  assert.deepEqual(editsOf(edit({ new_string: "x" }, [])), []);
  assert.deepEqual(editsOf({ ...edit({}), input: null } as ToolCall), [
    { file: "src/a.ts", added: [], whole: false },
  ]);
  assert.deepEqual(editsOf({ ...edit({}), input: "bad" } as ToolCall), [
    { file: "src/a.ts", added: [], whole: false },
  ]);
});

test("codex apply_patch captures added text per file across hunks and sections", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "@@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    " export { a, b };",
    "@@",
    "-const c = 4;",
    "+const c = 5;",
    "+const d = 6;",
    "*** Add File: src/new.ts",
    "+export const created = true;",
    "*** Delete File: src/old.ts",
    "*** End Patch",
  ].join("\n");
  assert.deepEqual(editsOf(edit({ patch }, ["src/a.ts", "src/new.ts", "src/old.ts"])), [
    { file: "src/a.ts", added: ["const b = 3;", "const c = 5;\nconst d = 6;"], whole: false },
    { file: "src/new.ts", added: [], whole: true },
    { file: "src/old.ts", added: [], whole: true },
  ]);
});

test("patch parsing ignores hunk headers, removed lines and End of File markers", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "@@ class A",
    "@@ def m():",
    " context",
    "-old",
    "+new",
    " tail",
    "*** End of File",
    "*** End Patch",
  ].join("\n");
  assert.deepEqual(editsOf(edit({ input: patch }))[0], {
    file: "src/a.ts",
    added: ["new"],
    whole: false,
  });
});

test("patch files must be admitted and paths are matched unambiguously", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "@@",
    "-old",
    "+new",
    "*** Update File: src/secret.ts",
    "@@",
    "-old",
    "+leak",
    "*** End Patch",
  ].join("\n");
  assert.deepEqual(editsOf(edit({ patch }, ["src/a.ts"])), [
    { file: "src/a.ts", added: ["new"], whole: false },
  ]);

  const ambiguous = [
    "*** Begin Patch",
    "*** Update File: index.ts",
    "@@",
    "-old",
    "+new",
    "*** End Patch",
  ].join("\n");
  assert.deepEqual(editsOf(edit({ patch: ambiguous }, ["a/index.ts", "b/index.ts"])), []);
});

test("move/rename uses final path only when unambiguously recorded", () => {
  const moved = [
    "*** Begin Patch",
    "*** Update File: src/old.ts",
    "*** Move to: src/new.ts",
    "@@",
    "-old",
    "+new",
    "*** End Patch",
  ].join("\n");
  assert.deepEqual(editsOf(edit({ patch: moved }, ["src/new.ts"])), [
    { file: "src/new.ts", added: ["new"], whole: false },
  ]);
  assert.deepEqual(editsOf(edit({ patch: moved }, ["src/old.ts"])), [
    { file: "src/old.ts", added: [], whole: true },
  ]);
  assert.deepEqual(editsOf(edit({ patch: moved }, ["src/other.ts"])), []);
});

test("CRLF patches are parsed", () => {
  const patch =
    "*** Begin Patch\r\n*** Update File: src/a.ts\r\n@@\r\n-old\r\n+new\r\n*** End Patch\r\n";
  assert.deepEqual(editsOf(edit({ patch }))[0]?.added, ["new"]);
});

test("ambiguous or missing current-source matches do not seed symbols", () => {
  const text = "function a() { return 1; }\nfunction b() { return 1; }";
  const syms = [
    {
      id: "a#a",
      file: "a.ts",
      name: "a",
      qualifiedName: "a",
      kind: "function",
      startLine: 1,
      endLine: 1,
      exported: true,
    },
    {
      id: "a#b",
      file: "a.ts",
      name: "b",
      qualifiedName: "b",
      kind: "function",
      startLine: 2,
      endLine: 2,
      exported: true,
    },
  ] as const;
  assert.equal(editedSymbols(text, [...syms], ["return 1;"]).size, 0);
  assert.equal(editedSymbols(text, [...syms], ["missing"]).size, 0);
});

test("patch content after End Patch cannot invent seeds", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "@@",
    "-old",
    "+ok",
    "*** End Patch",
    "+unrelatedText",
    "*** Update File: src/a.ts",
    "@@",
    "-ok",
    "+leak",
  ].join("\n");
  assert.deepEqual(editsOf(edit({ patch }))[0], { file: "src/a.ts", added: ["ok"], whole: false });
});

test("missing End Patch is treated as malformed with no seeds", () => {
  const patch = ["*** Begin Patch", "*** Update File: src/a.ts", "@@", "-old", "+new"].join("\n");
  assert.deepEqual(editsOf(edit({ patch })), []);
});

test("update additions without a hunk do not seed symbols", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "+new",
    "-old",
    "*** End Patch",
  ].join("\n");
  assert.deepEqual(editsOf(edit({ patch })), [{ file: "src/a.ts", added: [], whole: false }]);
});
