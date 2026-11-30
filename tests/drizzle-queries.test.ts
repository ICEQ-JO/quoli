import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { type BuildOptions, buildCodeGraph } from "../server/codegraph/build.ts";
import type { CodeGraph } from "../shared/model.ts";

/**
 * Drizzle contract (official docs, checked 2026-11):
 * - Select: db.select().from(table)  https://orm.drizzle.team/docs/select
 * - Insert: db.insert(table).values(...)  https://orm.drizzle.team/docs/insert
 * - Update: db.update(table).set(...).where(...)  https://orm.drizzle.team/docs/update
 * - Delete: db.delete(table).where(...)  https://orm.drizzle.team/docs/delete
 * This test covers only that direct subset on recognized drizzle() clients.
 */

const modules = join(import.meta.dirname, "..", "node_modules");
const wasm = {
  grammarDir: join(modules, "@vscode", "tree-sitter-wasm", "wasm"),
  runtimeWasm: join(modules, "web-tree-sitter", "web-tree-sitter.wasm"),
};

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function repo(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "quoli-drizzle-"));
  execFileSync("git", ["init", "-q", dir]);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: dir, env });
  return dir;
}

function options(root: string, cacheDir: string): BuildOptions {
  return { root, projectId: "p1", cacheDir, ...wasm };
}

async function graphOf(files: Record<string, string>): Promise<CodeGraph> {
  const dir = repo(files);
  const cache = mkdtempSync(join(tmpdir(), "quoli-drizzle-cache-"));
  try {
    return await buildCodeGraph(options(dir, cache));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
}

const queryEdges = (g: CodeGraph) =>
  g.edges
    .filter((e) => e.kind === "query")
    .map((e) => `${e.from} -> ${e.to} ${e.access}`)
    .sort();

test("Hono route -> handler -> Drizzle table read/write edges", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial, text } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey(), name: text("name") });
`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
export const db = drizzle({});
`,
    "app.ts": `import { Hono } from "hono";
import { db } from "./db";
import { users } from "./schema";
const app = new Hono();
app.get("/users", async (c) => {
  const rows = await db.select().from(users);
  return c.json(rows);
});
app.post("/users", async (c) => {
  await db.insert(users).values({ name: "x" });
  await db.update(users).set({ name: "y" });
  await db.delete(users).where({} as never);
  return c.text("ok");
});
`,
  });
  const table = g.tables?.find((t) => t.name === "users" && t.source === "Drizzle");
  assert.ok(table);
  const route = g.routes?.find((r) => r.method === "GET" && r.path === "/users");
  assert.ok(route?.handler);
  assert.ok(
    g.edges.some((e) => e.from === route?.id && e.to === route?.handler && e.kind === "route"),
  );
  const reads = g.edges.filter(
    (e) => e.kind === "query" && e.to === table.id && e.access === "read",
  );
  const writes = g.edges.filter(
    (e) => e.kind === "query" && e.to === table.id && e.access === "write",
  );
  assert.ok(reads.some((e) => e.from === route.handler));
  assert.equal(writes.length >= 3, true);
  assert.ok(writes.every((e) => e.file === "app.ts" && typeof e.line === "number"));
  // Every write belongs to the POST handler.
  const post = g.routes?.find((r) => r.method === "POST" && r.path === "/users");
  assert.ok(post?.handler);
  assert.ok(writes.every((e) => e.from === post.handler));
});

test("Express handler gets explicit Drizzle table edges", async () => {
  const g = await graphOf({
    "schema.ts": `import { mysqlTable, int, varchar } from "drizzle-orm/mysql-core";
export const items = mysqlTable("items", { id: int("id").primaryKey(), label: varchar("label", { length: 20 }) });
`,
    "db.ts": `import { drizzle } from "drizzle-orm/mysql2";
export const db = drizzle({} as never);
`,
    "server.ts": `import express from "express";
import { db } from "./db";
import { items } from "./schema";
const app = express();
function list(_req: unknown, res: { json: (v: unknown) => void }) {
  return db.select().from(items).then((rows) => res.json(rows));
}
app.get("/items", list);
`,
  });
  const table = g.tables?.find((t) => t.name === "items");
  const route = g.routes?.find((r) => r.path === "/items");
  assert.ok(table && route);
  assert.ok(
    g.edges.some(
      (e) =>
        e.kind === "query" &&
        e.from === "server.ts#list" &&
        e.to === table.id &&
        e.access === "read",
    ),
  );
});

test("direct import aliases and physical-name mappings resolve", async () => {
  const g = await graphOf({
    "schema.ts": `import { sqliteTable, integer, text } from "drizzle-orm/sqlite-core";
export const users = sqliteTable("people", { id: integer("id").primaryKey(), name: text("full_name") });
`,
    "db.ts": `import { drizzle } from "drizzle-orm/better-sqlite3";
export const db = drizzle({} as never);
`,
    "app.ts": `import { db } from "./db";
import { users as people } from "./schema";
export function run() {
  return db.select().from(people);
}
`,
  });
  const table = g.tables?.find((t) => t.name === "people" && t.source === "Drizzle");
  assert.ok(table);
  assert.equal(table.model, "users");
  assert.deepEqual(queryEdges(g), [`app.ts#run -> ${table.id} read`]);
});

test("unrelated db-like objects and .from calls do not acquire edges", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "app.ts": `import { users } from "./schema";
const db = { select: () => ({ from: (_t: unknown) => [] }) };
export function local() { return db.select().from(users); }
export function arrayFrom() { return Array.from(users as never); }
export function chain() { return [1].flatMap(() => []).from; }
`,
  });
  assert.equal(g.edges.filter((e) => e.kind === "query").length, 0);
});

test("shadowed, duplicate, and unknown table bindings are never guessed", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "dup.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users_a", { id: serial("id").primaryKey() });
{
  const users = pgTable("users_b", { id: serial("id").primaryKey() });
}
`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
export const db = drizzle({});
`,
    "app.ts": `import { db } from "./db";
import { users } from "./schema";
export function ok() { return db.select().from(users); }
export function unknown() { return db.insert(missing).values({}); }
`,
    "dup-use.ts": `import { db } from "./db";
import { users } from "./dup";
export function dup() { return db.select().from(users); }
`,
  });
  // Normal import resolves uniquely.
  const ok = g.edges.filter((e) => e.kind === "query" && e.from === "app.ts#ok");
  assert.equal(ok.length, 1);

  // Unknown identifier is never linked.
  const unknown = g.edges.filter((e) => e.kind === "query" && e.from === "app.ts#unknown");
  assert.equal(unknown.length, 0);

  // Duplicate model declarations in the same file are ambiguous.
  const dup = g.edges.filter((e) => e.kind === "query" && e.from === "dup-use.ts#dup");
  assert.equal(dup.length, 0);
});

test("imported table binding shadowed by local symbol is not guessed", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
export const db = drizzle({});
`,
    "app.ts": `import { db } from "./db";
import { users } from "./schema";
function users() { return null; }
export function run() { return db.select().from(users); }
`,
  });
  const edges = g.edges.filter((e) => e.kind === "query");
  assert.equal(edges.length, 0);
});

test("duplicate physical table declarations across files do not create ambiguous SQL links for ORM facts", async () => {
  const g = await graphOf({
    "a/schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "b/schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
export const db = drizzle({});
`,
    "app.ts": `import { db } from "./db";
import { users } from "./a/schema";
export function run() { return db.select().from(users); }
`,
  });
  const edges = g.edges.filter((e) => e.kind === "query" && e.from === "app.ts#run");
  assert.equal(edges.length, 1);
  assert.ok(edges[0].to.includes("a/schema.ts#table:users:"));
});

test("Drizzle query facts keep no query values in cache", async () => {
  const dir = repo({
    "schema.ts": `import { pgTable, serial, text } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey(), secret: text("secret") });
`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
export const db = drizzle({});
`,
    "app.ts": `import { db } from "./db";
import { users } from "./schema";
export function run() { return db.insert(users).values({ secret: "SYNTHETIC_PRIVATE_VALUE" }); }
`,
  });
  const cache = mkdtempSync(join(tmpdir(), "quoli-drizzle-cache-"));
  try {
    await buildCodeGraph(options(dir, cache));
    const cached = readdirSync(cache)
      .map((f) => readFileSync(join(cache, f), "utf8"))
      .join("");
    assert.ok(!cached.includes("SYNTHETIC_PRIVATE_VALUE"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
});

test("dynamic table expressions and custom wrappers remain unresolved", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
export const db = drizzle({});
`,
    "app.ts": `import { db } from "./db";
import { users } from "./schema";
export function dyn(t: unknown) { return db.select().from(t as never); }
export function wrapped() { return wrap(db).select().from(users); }
function wrap<T>(x: T) { return x; }
`,
  });
  assert.equal(g.edges.filter((e) => e.kind === "query").length, 0);
});

test("unrelated imported db client object does not create query edges", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "custom.ts": `export const db = { select: () => ({ from: (_t: unknown) => [] }) };
`,
    "app.ts": `import { db } from "./custom";
import { users } from "./schema";
export function run() { return db.select().from(users); }
`,
  });
  assert.equal(g.edges.filter((e) => e.kind === "query").length, 0);
});

test("function parameter shadowing blocks client and table bindings", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
export const db = drizzle({});
`,
    "app.ts": `import { db } from "./db";
import { users } from "./schema";
export function shadowTable(users: unknown) { return db.select().from(users); }
export function shadowDb(db: { select: () => { from: (t: unknown) => unknown } }) {
  return db.select().from(users);
}
`,
  });
  assert.equal(g.edges.filter((e) => e.kind === "query").length, 0);
});

test("local block const shadowing blocks table and client bindings", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
export const db = drizzle({});
`,
    "app.ts": `import { db } from "./db";
import { users } from "./schema";
export function shadowTable() {
  const users = { not: "a table" };
  return db.select().from(users);
}
export function shadowDb() {
  const db = { select: () => ({ from: (_t: unknown) => [] }) };
  return db.select().from(users);
}
`,
  });
  assert.equal(g.edges.filter((e) => e.kind === "query").length, 0);
});

test("shadowed drizzle constructor import does not create client provenance", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "app.ts": `import { drizzle } from "drizzle-orm/node-postgres";
import { users } from "./schema";
export function run(drizzle: (x: unknown) => any) {
  const db = drizzle({});
  return db.select().from(users);
}
`,
  });
  assert.equal(g.edges.filter((e) => e.kind === "query").length, 0);
});

test("imported tables must resolve through actual exported binding", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
const users = pgTable("users_private", { id: serial("id").primaryKey() });
export const other = pgTable("other", { id: serial("id").primaryKey() });
`,
    "renamed.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
const users = pgTable("users_renamed", { id: serial("id").primaryKey() });
export { users as people };
`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
export const db = drizzle({});
`,
    "app.ts": `import { db } from "./db";
import { users } from "./schema";
import { users as renamedUsers } from "./renamed";
export function nonExported() { return db.select().from(users); }
export function renamedWrongName() { return db.select().from(renamedUsers); }
`,
    "ok.ts": `import { db } from "./db";
import { people } from "./renamed";
export function renamedOk() { return db.select().from(people); }
`,
  });
  assert.equal(g.edges.filter((e) => e.from === "app.ts#nonExported").length, 0);
  assert.equal(g.edges.filter((e) => e.from === "app.ts#renamedWrongName").length, 0);
  const ok = g.edges.filter((e) => e.from === "ok.ts#renamedOk" && e.kind === "query");
  assert.equal(ok.length, 1);
  assert.ok(String(ok[0].to).includes("users_renamed"));
});

test("imported client must resolve to exported proven drizzle client", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
const db = drizzle({});
export { db as database };
`,
    "app.ts": `import { db } from "./db";
import { users } from "./schema";
export function wrongName() { return db.select().from(users); }
`,
    "ok.ts": `import { database } from "./db";
import { users } from "./schema";
export function ok() { return database.select().from(users); }
`,
  });
  assert.equal(g.edges.filter((e) => e.from === "app.ts#wrongName").length, 0);
  const ok = g.edges.filter((e) => e.from === "ok.ts#ok" && e.kind === "query");
  assert.equal(ok.length, 1);
});

test("top-level block shadowing does not create query edges", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "db.ts": `import { drizzle } from "drizzle-orm/node-postgres";
export const db = drizzle({});
`,
    "table-shadow.ts": `import { db } from "./db";
import { users } from "./schema";
{
  const users = { not: "table" };
  db.select().from(users);
}
`,
    "client-shadow.ts": `import { db } from "./db";
import { users } from "./schema";
{
  const db = { select: () => ({ from: (_t: unknown) => [] }) };
  db.select().from(users);
}
`,
  });
  assert.equal(g.edges.filter((e) => e.kind === "query").length, 0);
});

test("shadowed namespace drizzle constructor does not prove client", async () => {
  const g = await graphOf({
    "schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";
export const users = pgTable("users", { id: serial("id").primaryKey() });
`,
    "app.ts": `import * as orm from "drizzle-orm/node-postgres";
import { users } from "./schema";
export function make(orm: { drizzle: (x: unknown) => any }) {
  const db = orm.drizzle({});
  return db.select().from(users);
}
`,
  });
  assert.equal(g.edges.filter((e) => e.kind === "query").length, 0);
});
