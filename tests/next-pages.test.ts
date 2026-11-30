import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { type BuildOptions, buildCodeGraph } from "../server/codegraph/build.ts";
import type { CodeGraph } from "../shared/model.ts";
import { indexGraph } from "../web/src/lenses/map/graph.ts";
import { sessionReach } from "../web/src/lenses/map/reach.ts";
import { searchGraph } from "../web/src/lenses/map/search.ts";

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "quoli-next-pages-")));
  execFileSync("git", ["init", "-q", dir]);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: dir, env });
  return dir;
}

async function graphOf(files: Record<string, string>): Promise<CodeGraph> {
  const dir = repo(files);
  const cache = mkdtempSync(join(tmpdir(), "quoli-next-pages-cache-"));
  try {
    const opts: BuildOptions = { root: dir, projectId: "p1", cacheDir: cache, ...wasm };
    return await buildCodeGraph(opts);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
}

test("Next app-router pages are discovered as inferred page entries with resolvable handlers", async () => {
  // Official Next.js App Router page contract: https://nextjs.org/docs/app/api-reference/file-conventions/page
  const g = await graphOf({
    "app/page.tsx": `export default function Home() { return <main>home</main>; }`,
    "src/app/dashboard/page.jsx": `export default function Dashboard() { return <div />; }`,
    "app/(marketing)/about/page.tsx": `export default function About() { return <div />; }`,
    "app/blog/[slug]/page.tsx": `export default function Post() { return <div />; }`,
    "app/anon-fn/page.tsx": `export default function() { return <div />; }`,
    "app/anon-arrow/page.tsx": `export default () => <div />;`,
  });
  const pages = (g.routes ?? []).filter((r) => r.surface === "page");
  assert.deepEqual(
    pages.map((r) => [r.framework, r.surface, r.method, r.path, r.basis, !!r.handler]).sort(),
    [
      ["nextjs", "page", "PAGE", "/", "inferred", true],
      ["nextjs", "page", "PAGE", "/about", "inferred", true],
      ["nextjs", "page", "PAGE", "/anon-arrow", "inferred", true],
      ["nextjs", "page", "PAGE", "/anon-fn", "inferred", true],
      ["nextjs", "page", "PAGE", "/blog/[slug]", "inferred", true],
      ["nextjs", "page", "PAGE", "/dashboard", "inferred", true],
    ],
  );
});

test("local identifier default exports link to page handlers; dynamic defaults stay unresolved", async () => {
  const g = await graphOf({
    "app/local/page.tsx": `function Local() { return <div />; }\nexport default Local;`,
    "app/reexport/page.tsx": `import { View } from "../view";\nexport { View as default };`,
    "app/view.tsx": `export function View() { return <div />; }`,
    "app/dynamic/page.tsx": `const make = () => () => <div />;\nexport default make();`,
    "app/reexport-source/page.tsx": `export { View as default } from "../view";`,
  });
  const byPath = new Map((g.routes ?? []).map((r) => [r.path, r]));
  assert.equal(byPath.get("/local")?.surface, "page");
  assert.ok(byPath.get("/local")?.handler);
  assert.equal(byPath.get("/reexport")?.surface, "page");
  assert.ok(byPath.get("/reexport")?.handler);
  assert.equal(byPath.get("/dynamic")?.surface, "page");
  assert.equal(byPath.get("/dynamic")?.handler, null);
  assert.equal(byPath.get("/reexport-source")?.surface, "page");
  assert.equal(byPath.get("/reexport-source")?.handler, null);
});

test("private, parallel and intercepting app routes are skipped; ordinary components do not invent screens", async () => {
  const g = await graphOf({
    "app/_private/page.tsx": `export default function Hidden() { return <div />; }`,
    "app/@slot/page.tsx": `export default function Slot() { return <div />; }`,
    "app/feed/(.)photo/page.tsx": `export default function Intercept() { return <div />; }`,
    "app/feed/(..)photo/page.tsx": `export default function InterceptUp() { return <div />; }`,
    "components/Card.tsx": `export default function Card() { return <div />; }`,
  });
  const pages = (g.routes ?? []).filter((r) => r.surface === "page");
  assert.deepEqual(pages, []);
});

test("reverse reach follows route-handler edges to a Next page", async () => {
  const g = await graphOf({
    "lib/data.ts": `export function loadData() { return 1; }`,
    "components/Widget.tsx": `import { loadData } from "../lib/data";\nexport function Widget() { return <div>{loadData()}</div>; }`,
    "app/page.tsx": `import { Widget } from "../components/Widget";\nexport default function Home() { return <Widget />; }`,
  });
  const idx = indexGraph(g);
  const changed = new Set(["lib/data.ts#loadData"]);
  const reach = sessionReach(idx, changed, 3);
  const page = (g.routes ?? []).find((r) => r.surface === "page" && r.path === "/");
  assert.ok(page);
  assert.ok(reach.nodes.has(page.id));
  assert.ok(reach.routes >= 1);
});

test("existing Next route handlers remain correct alongside pages", async () => {
  const g = await graphOf({
    "app/api/items/route.ts": `export async function GET() { return Response.json([]); }`,
    "app/api/items/[id]/route.ts": `export async function DELETE() { return new Response(null, { status: 204 }); }`,
    "app/items/page.tsx": `export default function Items() { return <div />; }`,
  });
  const routes = (g.routes ?? []).map((r) => [r.surface ?? "http", r.method, r.path]).sort();
  assert.deepEqual(routes, [
    ["http", "DELETE", "/api/items/[id]"],
    ["http", "GET", "/api/items"],
    ["page", "PAGE", "/items"],
  ]);
  assert.ok((g.routes ?? []).every((r) => r.framework === "nextjs" && r.basis === "inferred"));
});

test("page routes appear in search as Page /path, not raw PAGE method", async () => {
  const g = await graphOf({
    "app/orders/page.tsx": `export default function Orders() { return <div />; }`,
    "app/api/orders/route.ts": `export async function GET() { return Response.json([]); }`,
  });
  const pageHits = searchGraph(g, "orders").filter((h) => h.kind === "route");
  assert.ok(pageHits.some((h) => h.label === "Page /orders"));
  assert.ok(pageHits.some((h) => h.label === "GET /api/orders"));
  assert.ok(pageHits.every((h) => !h.label.startsWith("PAGE ")));
});
