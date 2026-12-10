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
- Detector-supported config is name/path based and mostly shallow (<=3 path segments) for compose, Dockerfiles, hosting platform files, and package.json; render, Terraform, and GitHub workflow files follow their detector rules. Unknown/deeper config is not analyzed.
- Missing/redacted/omitted/unsupported config is reported as limits; zero facts is reported as "not proof the repository has no infrastructure". Admitted supported config that yields no evidence is reported explicitly (presence does not mean fully understood).
- Malformed/untrusted YAML/JSON/Terraform text must fail safely; the detector has targeted guards for non-object compose defs and non-array render services (concrete reproduced crash cases).

## Synthetic measurement (bounded, not a load claim)

Local Node 24 run, 2026-12-10, warm process, synthetic fixture (4 admitted config files, 408 UTF-8 bytes total: compose + package.json + deploy workflow + Terraform):

- result: 9 services, 6 links
- elapsed: 13.59 ms

This is a single small in-memory measurement, not a production/SLO guarantee.

## Not included

Capture/upload automation, Supabase migration/RPC/auth, hosted endpoint, UI, saved layouts, live provider or machine-wide Docker capture, Git snapshots, complete #143, managed deployment.
