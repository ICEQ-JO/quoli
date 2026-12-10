# Project infrastructure artifacts (Phase 2 / #214)

Date: 2026-12-10. Status: bounded in-memory adapter + synthetic tests (not deployed, no endpoint/UI/migration).

Issue: [#214](https://github.com/ICEQ-JO/quoli/issues/214) (Phase 2/5, M). Depends on #177/#189/#209 admitted artifact contracts. Independent of #213 graph dashboard UI.

## Adapter

`server/infra-artifact.ts` exports `buildInfraFromArtifact(manifestEnvelope, fileEnvelopes)`.

- Reuses `validateArtifactInput` (project/source/revision/digest identity, manifest schema, safe paths, UTF-8 text, SHA-256, redaction flag, 32 files / 512KiB per file / 8MiB total).
- Passes only actually admitted file paths/content to the existing pure `detectInfra({list,read})` seam (`server/infra.ts`). Missing Dockerfile/config paths do not create filename-only services.
- Returns the current `InfraMap` shape (`services`, `links`) plus a scoped source envelope (`projectId`, `sourceId`, `revisionId`, `revisionDigest`, `headCommit`) and explicit coverage (`manifestFiles`, `omissions`, `eligibleTextFiles`, `admittedFiles`, `missingEligibleFiles`, `admittedConfigFiles`, `evidenceFiles`, `admittedConfigWithoutEvidence`, `notes`).
- No Git/Docker/network access, no source filesystem reads, no command execution, no live metrics, no provider API calls, no mutable cross-namespace cache.

## Coverage and limits

- Static config facts only. Services/links keep `metrics: null`, `url: null`, `manual: null`; no deployed health/proof, ownership, or machine-wide Docker state.
- Evidence and `derived`/`inferred` basis are preserved by the existing detector. Evidence paths are validated to reference only admitted files.
- Coverage lists admitted config-name candidates (conservative catalog, not detector parity). The detector reads known config names; most are shallow-scanned (<=3 path segments) while render/Terraform/GitHub workflow files follow their own detector rules. Unknown/deeper config is not analyzed.
- Missing/redacted/omitted/unsupported config is reported as limits; zero facts is reported as "not proof the repository has no infrastructure". Admitted config-name candidates that yield no evidence are reported explicitly (presence does not mean fully understood).
- Malformed/untrusted YAML/JSON/Terraform text must fail safely; the detector has targeted guards for non-object compose defs and non-array render services (concrete reproduced crash cases).

## Synthetic measurement (bounded, not a load claim)

Local Node 24 run, 2026-12-10, warm process, synthetic fixture (4 admitted config files, 408 UTF-8 bytes total: compose + package.json + deploy workflow + Terraform):

- result: 9 services, 6 links
- elapsed: 13.59 ms

This is a single small in-memory measurement, not a production/SLO guarantee.

## Not included

Capture/upload automation, new Supabase migrations/RPCs, UI, saved layouts, live provider or machine-wide Docker capture, Git snapshots and complete #143. The hosted read endpoint is described below.

## Hosted endpoint (Phase 2/5, #217)

`POST /api/project-infra` (`api/project-infra.ts`, `server/hosted-project-infra.ts`) reads an exact published source revision via the same owner-authenticated artifact-read boundary as the graph endpoint (`server/hosted-project-artifacts.ts`: same-origin JSON, caller bearer forwarded to fixed-config manifest/file RPCs, exact project/source/revision/path binding, 1..32 selected safe paths, bounded UTF-8 streamed request/RPC bodies, 8 MiB admitted input, 2 MiB response, 20 s shared deadline, caller-cancellation aware, no-store, generic errors).

It passes admitted file envelopes to `buildInfraFromArtifact(...)` and returns the infra map + scoped source/coverage/provenance. Missing stored file bodies after manifest ownership remain explicit partial coverage; auth/identity/malformed/project-not-found/mismatch cases fail closed. No service role, no source upload, no local filesystem/Git/Docker/source fallback, no live deployment/ownership/health/traffic/cost claims.

Validation (synthetic fixtures only): handler tests cover nonempty compose infra/provenance, missing bytes, wrong/foreign/malformed scoped RPCs, anon/auth/origin/method denial, oversized/chunked bodies, UTF-8 acceptance/rejection, caller cancellation and shared deadline. A function-shaped bundle smoke (`scripts/check-hosted-project-infra.mjs`) proves an admitted config yields services and failure responses leak no caller token or config/source text. Existing graph handler tests and infra/artifact suites remain green.

Primary acceptance also passed on an isolated Vercel deployment with managed
Supabase Auth and real manifest/file RPCs. Synthetic Compose/Dockerfile inputs
produced scoped services and their dependency link; a deliberately unadmitted
inventory file remained missing coverage. Owner reads, partial selection,
unauthenticated/invalid/foreign-owner denial, origin/path/method/body limits,
no-store responses and retained owner history after source revocation passed.
The shared reader's managed graph regression still returned the synthetic
function, Hono route and SQL table. No private code or sessions were used.
This is endpoint preview evidence, not dashboard UI or production/load/restore
proof; the usual owner-preview alias was not moved for this backend increment.
