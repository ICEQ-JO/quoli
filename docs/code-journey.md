# Understanding code in Quoli

Roadmap **Phase 2 — Deeper code**, [#50](https://github.com/ICEQ-JO/quoli/issues/50), [#52](https://github.com/ICEQ-JO/quoli/issues/52) and [#53](https://github.com/ICEQ-JO/quoli/issues/53). The Code lens uses real indexed source and deliberate expansion in place of hop columns. The interaction follows the owner-approved request-to-data direction inspired by Nodeway.

## Try it

Run `pnpm demo` and open the local pairing link Quoli prints. Choose the **shop** project, then **Code**. No session is required. Open **POST /orders/**, reveal **What this uses**, select its handler, reveal and select `createOrder`, then reveal its calls and write to `orders`. Select any connection to read its source. **Who uses this** explores the reverse direction. **Fit exploration** brings the revealed working set into view; selecting or expanding keeps existing node positions. **Project overview** clears that working set.

Search finds indexed functions, routes and tables, plus files from the existing file map. Files without indexed symbols still open in the reader. `/` focuses search; `o` opens the selected source in VS Code. Relationship buttons provide a keyboard path alongside the canvas. Browser back/forward and reload restore the selected item. The expanded working set lives in memory while the Code lens remains mounted; reload or leaving the lens rebuilds it from the selection.

**Routes** lists indexed endpoints, with a method/path/framework/file filter and
100 additional rows per click. Select a route to read its declaration; switch to
**Explore** to follow its handler and calls. **Database** shows table declarations,
columns, primary/foreign keys and single-column uniqueness. Select a table to read
all its columns, source location and reference targets. Buttons and a key table
provide a keyboard alternative to the diagram. Both views share the Map selection
and source reader; subview and filters are local UI state and reset on reload.
The diagram shows at most 40 matching tables and 16 columns per card; filtering
finds other declarations and the selected table's details list all columns.

Choose the synthetic **Add refunds** session to see recorded edited files and source matches. The existing source reader exposes **Agent edits**, **Git diff** when a working-tree diff exists, and the original recorded action in Agents. Replay filters activity; the source graph continues to describe current files, not a historical snapshot. A test importing the selected file is a source relationship, not evidence of a test run.

## Discovery and limits

The existing Tree-sitter symbol/import/call engine is retained. Phase 2
[#2](https://github.com/ICEQ-JO/quoli/issues/2) adds bounded framework/schema coverage:

Phase 2 #4 extends symbol extraction to Rust, Java, C#, Ruby, PHP, C/C++
(the bundled C++ grammar also parses C) and Bash-compatible Shell (`.sh`, `.bash`).
Declarations and direct same-file calls are derived from syntax, not runtime evidence.
Literal C/C++ includes, Rust `mod`, Java class imports, Ruby `require_relative`, PHP
includes/requires and Shell source statements link admitted local files. These links
do not bind cross-file calls. Rust `use`, C# namespace imports, macros, overload
identity, metaprogramming, dynamic imports/receivers and executable Shell scripts
without a supported extension remain unresolved. Export visibility for the added
languages is not inferred. Symbols sharing a qualified name are grouped.

TypeScript/TSX call edges now use a compiler signature or constructor declaration,
with the existing Tree-sitter symbols as targets. Typed receivers, inherited methods,
local aliases and re-exports resolve without unrelated method-name guesses; callback
types and `any` stay unresolved. JSX and route-handler references retain their existing
syntactic resolver. The virtual compiler host admits only the bounded local scan,
never executes source and never reads external dependency source or standard libraries.
Nearest `tsconfig.json` settings and local `extends` are supported; project references
and package resolution needing package manifests/declaration files are not.
Microsoft's pinned `@typescript/typescript6` compatibility compiler is bundled under
the `typescript-compiler` alias because TypeScript 7 exposes no stable compiler API;
the project's TypeScript 7 checks are unchanged. See the
[official compiler API guide](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API).
Version-5 facts caches invalidate older extraction results and retain offsets/names,
never source text. Compiler call resolution reruns on cached facts so config and
dependency changes cannot leave stale calls. Fixture checks live in
`tests/fixtures/languages/` and `tests/codegraph.test.ts`.

| Source | Recognized declarations | Boundaries |
| --- | --- | --- |
| Express, Hono | Direct ESM constructor imports, literal HTTP registrations, named/imported and inline handlers, direct router mounts | Dynamic paths, complex registration chains and re-exported mounts unresolved or skipped |
| Fastify | Direct default/named ESM factory imports, shorthand HTTP methods, object `route({ method, url/path, handler })` with literal method strings/arrays | Plugin prefixes and encapsulation not resolved |
| Next.js | Named HTTP function/arrow exports in `app/**/route.ts` or `.js`; default-exported `page.tsx/jsx/ts/js` entries, including `src/app`; route groups removed, dynamic segments preserved | Framework/path **inferred from file convention**; pages labelled Page. Resolvable defaults/local identifiers link to handlers; dynamic/source re-exports stay unresolved. Pages Router, parallel/private/intercepting segments, layouts, rewrites and global config skipped |
| FastAPI, Flask | Direct constructor imports/aliases and literal decorators, explicit method lists | Python mounts and generated default methods not expanded |
| Django routes | Direct `django.urls.path` imports/aliases in `urlpatterns`, function views and `as_view()` declarations | Method shown as ALL (not method analysis); include/project prefix and class handler unresolved; `re_path` and includes skipped |
| gin, chi | Direct imported factories, direct HTTP methods, named/inline handlers; gin `Group` prefixes | Callback chi Route/Group, injected routers and cross-function setup not discovered |
| SQL | Literal `CREATE TABLE`, column primary/foreign/unique keys, table-level primary and paired foreign keys | Lexical declaration scan; no effective migration state, ALTER, composite-unique groups, triggers or runtime schema |
| Prisma | `.prisma` models, scalar/enum/list columns, `@map`/`@@map`, explicit `@id`/`@@id`, `@unique` and explicit relation pairs | Implicit join tables and effective migrations not invented; multiline relations supported, not a full Prisma parser |
| Drizzle | Direct named pg/mysql/sqlite-core imports, `*Table('name', { columns })`, column chains, `primaryKey`, `unique`, direct `references(() => table.column)` | Callback builders/constraints, schema factories, computed names and imported reference aliases skipped or unresolved |
| Django models | Direct imported `models.Model` subclasses/fields, `Meta.db_table`, `db_column`, explicit PK/unique/FK/one-to-one | Without `db_table`, shows **model identifier**, physical name unknown; implicit IDs, inherited fields, app-label resolution and many-to-many joins omitted |
| SQLAlchemy | Local bases from `declarative_base`/`DeclarativeBase`, subclasses with literal `__tablename__`, `Column`/`mapped_column`, explicit FK strings | Imported bases, Core Table, inherited/annotation-only columns and table constraints omitted; unknown types stay unknown |

These are declaration patterns, not complete framework support. Imported constructor
reassignments, custom wrappers and runtime metaprogramming are not evaluated.
Dynamic mount prefixes retain the local path with an unresolved-prefix label.
Global framework/deployment base paths are not evaluated. Model field names are
retained separately from physical column names. Composite primary/foreign keys are
shown per participating column, without asserting independent uniqueness or
cardinality. ORM field/builder names are declaration types, not database SQL types.
Foreign-key lines require one unambiguous declaration and an existing target column;
other references remain labelled unresolved in the selected table's details.

SQL discovery also reads literal database `exec`, `prepare`, `query` or `execute`
arguments. Literal SQL references link reads/writes to a uniquely declared physical
table; model identifiers with unknown physical names never become SQL query targets.
Duplicate declarations stay unlinked; dynamic SQL and queries starting with `WITH`
are skipped. Direct Drizzle `select().from(table)` and `insert/update/delete(table)` add read/write edges only for a proven top-level `drizzle()` client (or direct exported client import) and an unambiguous declared table binding. Import aliases and physical table names are retained; shadowed/unknown bindings, wrappers, namespace table access and re-export chains remain unresolved. Column metadata
describes the declaration, not the live database.

Source files and schema files (`.sql`/`.prisma` combined) each have a 5,000-file scan
budget; files over 512 KB and paths resolving outside the repository are skipped.
Generated source code is skipped. Existing partial-index indicators remain visible.
Exploration reveals up to 12 related nodes at a time, at most 120; the relationship
list still exposes source connections. Existing nodes do not move and every
relationship between visible nodes is retained, including cycles and cross-links.
The graph describes current source; successful calls do not prove execution of a
feature or exclusive file authorship.

All analysis stays local. The version-5 facts cache stores identifiers and source
locations, never literal SQL values, schema defaults or complete statements.
Resolution copies declarations so cached model names survive physical-name changes.
No new dependency, paid API, cloud call or source execution was added.

Contracts checked against the official [Fastify route reference](https://fastify.dev/docs/latest/Reference/Routes/),
[Next route handlers](https://nextjs.org/docs/app/getting-started/route-handlers),
[chi examples](https://github.com/go-chi/chi), [Prisma schema reference](https://docs.prisma.io/docs/orm/reference/prisma-schema-reference),
[Drizzle schema](https://orm.drizzle.team/docs/sql-schema-declaration),
[Django model fields](https://docs.djangoproject.com/en/4.2/ref/models/fields/) and
[SQLAlchemy declarative tables](https://docs.sqlalchemy.org/en/20/orm/declarative_tables.html).

## Design reference and evaluation

`pnpm prototype` still opens the isolated authored teaching example at `http://127.0.0.1:4490/prototype/index.html`. It is a design reference, excluded from production builds. Its fixtures are synthetic and manually connected; the production Code lens uses the real graph API.

With a person unfamiliar with the repository, ask them to find where an order enters and is stored, explain its calculation, locate its test, then distinguish source relationships from recorded execution. Human comprehension and screen-reader evaluation remain outstanding. The separate privacy/recording findings from the readiness audit remain prerequisites for inviting students to install recording; this code-exploration change does not resolve them.

## Validation

Engine and map regressions cover route-to-data paths, aliases/mounts, negative SQL/ORM cases, cache privacy and upgrades, nested calls, repository symlink boundaries, stable positions, cycles and cross-links. The integrated #97–#100 suite passes 327/327 tests; typecheck, lint and production build pass. [PR #104](https://github.com/ICEQ-JO/quoli/pull/104) records the final head, platform CI and synthetic Chromium checks. No real private sessions were uploaded or replayed.


## Session reach (Phase 2, #1)

Open a recorded session in **Review** or **Code** to see **What this session
reaches**. Choose one to five hops; the default is two. Expand the path list to
inspect the matched symbols and each reached caller, declared route, detected
component, literal SQL table or test file. Every reached node retains a shortest
path through its `via` node and the original graph edge/source location. In Code,
**Show reach on Map** starts a fresh exploration (up to 120 nodes); callers sit to
the left of matched symbols, tables to the right. Existing source navigation and
expansion then work as usual. Lists show up to 120 matched and 120 reached nodes;
summary counts include the full bounded traversal. Leaving the lens resets the
hop choice to two; the hop choice and expanded map are not saved in the URL.

Reach is **derived from current source**. Successful snake/camel-case replacements, replacement lists (including normalized Pi edits), and multi-file Codex patch update hunks seed
it only when the new text has a unique match inside an indexed symbol. At most
24 files with replacement text are read locally. The match is not exclusive
session authorship: replacement context may include unchanged lines. Whole-file
writes, pure deletions, ambiguous/replaced text, unavailable source and unsupported
edit formats cannot reliably seed symbols. File activity still comes from recorded
calls. Review uses the full session; Code filters the seed edits by the replay
cursor while the code graph and source remain current. The coverage panel distinguishes file-level changes, missing added text, source-read failures, the 24-file cap and unmatched current text. Expand each file list to open its Map source; retry failed source reads without rebuilding the graph. These states do not imply no impact.

Each hop follows a resolved incoming call or route-handler edge. Query tables
attach from a matched/reached symbol if that query fits inside the same hop limit;
no other readers of the table are included. Cycles and multiple paths count each
node once. Possible method-name matches, imports and outgoing calls are excluded.
The graph can miss dynamic or unsupported relationships, so zero means no resolved
path was found, not no impact. Skipped/truncated or rebuilding indexes are labelled
partial. Changing a standalone source file outside captured calls does not create
a new recorded seed.

Components reflect the engine kind, not verified screens or frontend routes.
Test-file counts use conventional TS/JS/Python/Go names/directories and require a
reached calling symbol (including a top-level module); imports alone do not count.
Component and test counts can overlap function callers. Tables are declarations
and query relationships, not live database effects. No count proves a feature
works, a code path ran or a test passed. All data stays local and no source or
recorded commands are executed.

Validation for this increment includes a real synthetic source index connecting
an edit to Hono, a React component, SQL and a node:test callback; unit coverage for
bounds, cycles, multi-seed shortest paths, uncertain edges and ambiguous/unfinished
edits; and Chromium checks of Review/Code controls on the isolated synthetic demo.
Full required-check outcomes are recorded in the draft PR. Human screen-reader
and real-session evaluation remain outstanding.

Engine/Map regression tests cover recognized frameworks/ORMs, route-to-data paths,
aliases/mounts, negative cases, composite SQL keys, schema cache privacy, mapped-name
changes, repository symlink boundaries, stable positions, cycles and cross-links.
Current combined validation and remaining evaluation limits are recorded above and in PR #104. Screen readers, physical mobile devices, other browser engines and framework execution remain unchecked.


Phase 2 #85 invalidates version-3 caches on upgrade so TypeScript calls lacking compiler offsets are reparsed. Phase 2 #98/#99 advances this to version 5 so cached files are reparsed for page and Drizzle query facts, then reused on subsequent builds. Nearest-config and compiler directory checks use platform path containment, including Windows separators.

Phase 2 #97–#100 adds multi-file edit matching, inferred Next app-router pages, direct Drizzle query links and per-file impact coverage/retry. Patch additions/deletions, whole-file writes and uncertain rename targets stay file-level; missing/malformed patch blocks do not seed symbols. Bash edits and historical source remain outside scope. [PR #104](https://github.com/ICEQ-JO/quoli/pull/104) records combined validation; this branch does not change recording, startup or sharing.

## Artifact-backed graph builder (Phase 2, #209)

`buildCodeGraphFromArtifact(...)` builds the existing code graph from admitted project-context artifacts instead of a local checkout. Input is one manifest envelope (`project_id/source_id/revision_id/revision_digest`, manifest JSON) plus admitted file-read envelopes for that exact revision (projection of real RPC fields; `redaction_applied` is required and hash consistency is enforced). The builder validates identity, manifest shape/budget, safe paths, UTF-8/size bounds, and stored SHA-256 before deriving facts; it never compares server revision digests to compact JSON.

The graph pipeline/extractors/resolver/TypeScript/SQL/Prisma/stack logic is reused via a shared in-memory source reader. The artifact reader never invokes Git/Docker/network, never reads/stats/walks the original source, never writes captured source to disk, and never falls back to local source/cache/`ts.sys` when config or target bytes are missing. The TypeScript virtual host is limited to admitted in-memory files/config text. Paths resolve against an inert namespaced virtual root (`/__quoli_artifact__/<project>/<source>/<revision>`); commit is the recorded manifest head only.

Coverage is explicit in the result (`source` identity + `coverage`: manifest/omission counts, eligible/admitted counts, missing eligible file paths, skipped-file count, unsupported-for-analysis file paths, unavailable reason). Missing eligible bodies, omissions, generated/ignored/oversized/skipped files, unsupported files, parser limits and missing config keep the graph partial rather than fabricated; config-only files are not reported as parsed code. The builder returns the current `CodeGraph` shape plus that scoped envelope; it does not replace owner auth/RPC/UI/storage and does not fetch artifacts.

Evidence: `tests/codegraph-artifact.test.ts` covers TS import/call + Next route declaration + SQL/Prisma relations from admitted text, colliding source/revision identity, hash/digest/revision/path/redaction mismatch rejection (including missing/wrong-typed redaction flags), missing config/target bytes with no local/git fallback (executable git canary + disk-only target), generated/unsupported coverage reporting, and empty/redacted/partial/capped inputs. Bounded synthetic measurement (not a load guarantee): 20 admitted TS files, input 4793 bytes, output 11806 bytes, 18 ms on this run (grammar/WASM load included).

Limits: no RPC fetch, no cross-project/source/revision cache, no temp checkout, no runtime/deployed route or DB proof, no execution of captured code. Aggregate admitted text is capped (<=32 files, <=512KiB/file, <=8MiB total) and manifest to current manifest budget; larger or missing artifacts remain explicit coverage gaps.
