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

| Source | Recognized declarations | Boundaries |
| --- | --- | --- |
| Express, Hono | Direct ESM constructor imports, literal HTTP registrations, named/imported and inline handlers, direct router mounts | Dynamic paths, complex registration chains and re-exported mounts unresolved or skipped |
| Fastify | Direct default/named ESM factory imports, shorthand HTTP methods, object `route({ method, url/path, handler })` with literal method strings/arrays | Plugin prefixes and encapsulation not resolved |
| Next.js | Named HTTP function/arrow exports in `app/**/route.ts` or `.js`, including `src/app`; groups removed, bracket segments preserved | Framework/path **inferred from file convention**, labelled and dashed on Explore; pages API, re-exports, parallel/private/intercepting routes, rewrites and global config skipped |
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
are skipped. ORM query-builder access edges are not inferred. Column metadata
describes the declaration, not the live database.

Source files and schema files (`.sql`/`.prisma` combined) each have a 5,000-file scan
budget; files over 512 KB and paths resolving outside the repository are skipped.
Generated source code is skipped. Existing partial-index indicators remain visible.
Exploration reveals up to 12 related nodes at a time, at most 120; the relationship
list still exposes source connections. Existing nodes do not move and every
relationship between visible nodes is retained, including cycles and cross-links.
The graph describes current source; successful calls do not prove execution of a
feature or exclusive file authorship.

All analysis stays local. The version-3 facts cache stores identifiers and source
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

Engine/Map regression tests cover recognized frameworks/ORMs, route-to-data paths,
aliases/mounts, negative cases, composite SQL keys, schema cache privacy, mapped-name
changes, repository symlink boundaries, stable positions, cycles and cross-links.
Focused engine/Map suite: 29/29. Local full suite: 258/259; the disconnect-status
assertion at `tests/app.test.ts:82` also fails on unchanged main (`receiving` instead
of `not_connected`). Typecheck, lint and production build pass. Chromium checks on
the synthetic demo cover route selection/source, declared ER edges and desktop/mobile
layouts; the PR records exact results and remaining limits. No real private sessions
were uploaded or replayed. Framework execution, screen readers and other browser
engines remain unchecked.
