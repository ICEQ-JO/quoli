// Builds the publishable npm package `quoli` into ./release (`pnpm pack:release`):
//   release/package.json   name, version, `quoli` command, Node engine; no dependencies
//   release/server/        the server bundled by esbuild (cli.mjs, codegraph-worker.mjs + chunks, grammars/*.wasm), plus the hook,
//                          OpenCode plugin and Pi extension that `quoli setup` installs
//   release/dist/          the built web app (app, class page; the landing page is left out)
//   release/README.md
// Source files, tests, docs, the Supabase schema and anything private stay out. Run
// `npm pack --dry-run ./release` to see exactly what would be published.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "release");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "server"), { recursive: true });

// 1. The web app (app + class page + landing), built fresh.
execFileSync("pnpm", ["build"], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
});
cpSync(join(root, "dist"), join(out, "dist"), {
  recursive: true,
  // The landing page stays out, except its two fonts, which the app's first run uses.
  filter: (src) => {
    const landing = join(root, "dist", "landing");
    return !src.startsWith(landing) || src === landing || src.endsWith(".ttf");
  },
});

// 2. The server, one ESM bundle with chunks so `quoli setup` does not load the web server.
await build({
  // The code graph parses in a worker thread, which needs its own file beside the bundle.
  entryPoints: {
    cli: join(root, "server", "cli.ts"),
    "codegraph-worker": join(root, "server", "codegraph", "worker.ts"),
  },
  outdir: join(out, "server"),
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  outExtension: { ".js": ".mjs" },
  // vite is only imported in development, never when NODE_ENV is production (cli.ts sets it).
  external: ["vite"],
  define: {
    "process.env.QUOLI_BUNDLED": '"1"',
    "process.env.QUOLI_VERSION": JSON.stringify(pkg.version),
  },
  banner: {
    js: 'import { createRequire as __quoliRequire } from "node:module";\nimport { fileURLToPath as __quoliFilePath } from "node:url";\nimport { dirname as __quoliDirname } from "node:path";\nconst require = __quoliRequire(import.meta.url);\nconst __filename = __quoliFilePath(import.meta.url);\nconst __dirname = __quoliDirname(__filename);',
  },
  legalComments: "none",
  logLevel: "warning",
});

// 3. Files `quoli setup` copies into each agent's configuration, read beside the bundle.
for (const f of ["hook.mjs", "project-hook.mjs", "opencode-plugin.js", "pi-extension.ts"]) {
  cpSync(join(root, "server", f), join(out, "server", f));
}

// 3b. WASM for the code graph, read at runtime from server/grammars (server/codegraph/index.ts):
// The web-tree-sitter runtime and every grammar used by the code graph.
mkdirSync(join(out, "server", "grammars"), { recursive: true });
const grammarSource = join(root, "node_modules", "@vscode", "tree-sitter-wasm", "wasm");
for (const g of [
  "typescript",
  "tsx",
  "javascript",
  "python",
  "go",
  "rust",
  "java",
  "c-sharp",
  "ruby",
  "php",
  "cpp",
  "bash",
]) {
  cpSync(
    join(grammarSource, `tree-sitter-${g}.wasm`),
    join(out, "server", "grammars", `tree-sitter-${g}.wasm`),
  );
}
cpSync(
  join(root, "node_modules", "web-tree-sitter", "web-tree-sitter.wasm"),
  join(out, "server", "grammars", "web-tree-sitter.wasm"),
);

// 4. package.json, README and LICENSE for npm.
cpSync(join(root, "LICENSE"), join(out, "LICENSE"));
writeFileSync(
  join(out, "package.json"),
  `${JSON.stringify(
    {
      name: "@iceq/quoli",
      version: pkg.version,
      description:
        "One local map of what your coding agents did: Claude Code, Codex, OpenCode and Pi sessions, cost, failures and loops.",
      license: "MIT",
      publishConfig: { access: "public" },
      homepage: "https://quoli.cc",
      type: "module",
      bin: { quoli: "server/cli.mjs" },
      engines: { node: ">=22.13" },
      keywords: ["claude-code", "codex", "opencode", "coding-agents", "observability"],
      files: ["server", "dist", "README.md", "LICENSE"],
    },
    null,
    2,
  )}\n`,
);
writeFileSync(
  join(out, "README.md"),
  `# Quoli

One local map of what your coding agents did: every Claude Code, Codex, OpenCode and Pi session,
what it changed, what it cost, what failed and where it looped.

\`\`\`sh
npx https://quoli.cc/quoli.tgz   # choose what to record, link your account, and run Quoli in
                                  # the background (it starts at login); then open app.quoli.cc
\`\`\`

- Requires Node.js 22.13 or newer.
- Everything stays on your machine in \`~/.quoli\`. Outbound requests: a check of the newest version
  number at quoli.cc when Quoli starts (\`QUOLI_NO_UPDATE_CHECK=1\` turns it off), a daily
  download of public model prices from models.dev and, only once you connect a Quoli account,
  Team sync, which shares session summaries (never prompts or code) with your account and teams.
- Run it inside a project to record only that project, or choose every project.
- Recording keeps working with Quoli closed. \`setup --remove\` stops it and takes Quoli out of
  every agent; \`--help\` lists the rest.

Free and open source under the MIT license (see LICENSE).

More: https://quoli.cc
`,
);

for (const f of [
  "cli.mjs",
  "project-hook.mjs",
  "codegraph-worker.mjs",
  "grammars/web-tree-sitter.wasm",
])
  if (!existsSync(join(out, "server", f))) throw new Error(`${f} missing`);
// The newest version, which the permanent link (quoli.tgz) hands over to (server/cli.ts).
writeFileSync(join(out, "quoli.json"), `${JSON.stringify({ version: pkg.version })}\n`);
console.log(`\nBuilt quoli ${pkg.version} in ${out}`);
