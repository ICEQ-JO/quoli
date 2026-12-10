# Hosted infrastructure (Phase 2/5, #219)

Read-only hosted Infrastructure destination in the project dashboard. It renders a bounded service/dependency map and accessible service list from selected published project-context artifacts.

- Endpoint: same-origin `POST /api/project-infra` with signed-in owner Supabase bearer token. Request body: `{ project_id, source_id, revision_id, paths: string[1..32] }`.
- Bounds: 20s client timeout, 2 MiB max response body, no automatic retry. Explicit "Generate infrastructure map" action only.
- Source selection: reuses stored source/revision selection and manifest inventory patterns from Hosted Code. No local filesystem/Git/Docker/provider calls.
- Trust boundary: response is validated before render (exact source/project/revision/digest, selected-path scope, known service/link kinds, safe evidence paths, bounded arrays, unique IDs, valid link endpoints, no live metrics/url/manual ownership).
- Coverage is shown explicitly: admitted vs eligible files, missing stored bodies (may include unselected eligible files), config-name files without detected evidence, manifest omissions, and adapter notes.
- Evidence: service evidence may be an exact admitted path or a path plus dependency marker. The UI resolves the longest admitted path and opens it through the existing owner source reader.
- Provenance: source, revision, digest and recorded head commit are shown as stored metadata, not deployment/runtime proof.

## Limits / non-claims

- Static config facts only. No live metrics, provider APIs, Docker runtime inspection, command execution, or network reads.
- No claim of deployed resources, ownership, health, traffic, cost, exclusive authorship, or runtime correctness.
- Unknown detector coverage is shown as notes/coverage; absence of facts is not proof infrastructure does not exist.
- Missing stored file bodies leave coverage partial.
- Manual live-service editing, saved layouts, persistent graph/source cache, and Git context are out of scope.

## Issue links

- #219 (this UI)
- #217 / PR #218 (backend endpoint/adapter, reviewed separately)
- #213 / PR #216 (hosted Code selection/graph patterns reused)
- #214 / PR #215 (published source selection/reader foundation)
- #143 (Phase 2/5 umbrella)
