import assert from "node:assert/strict";
import test from "node:test";
import {
  evidencePath,
  infraCoverageSummary,
  infraRequestBody,
  MAX_INFRA_PATHS,
  parseHostedInfraResponse,
  pruneInfraSelection,
  sameInfraIdentity,
  toggleInfraPath,
} from "../web/src/class/hosted-infra.ts";

const PID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const RID = "33333333-3333-4333-8333-333333333333";
const DIGEST = `sha256:${"a".repeat(64)}`;
const ID = { project_id: PID, source_id: SID, revision_id: RID, revision_digest: DIGEST };
const ALLOWED = ["docker-compose.yml"];

// Real adapter envelope generated from server/infra-artifact.ts buildInfraFromArtifact()
// against a synthetic docker-compose manifest+file (no private data). Keep in sync with
// backend contract by updating this fixture intentionally.
const REAL_ADAPTER_ENVELOPE = {
  services: [
    {
      ports: ["3000:3000"],
      metrics: null,
      url: null,
      manual: null,
      id: "compose:api",
      name: "api",
      kind: "api",
      platform: "docker-compose",
      sourceDir: "apps/api",
      basis: "derived",
      evidence: "docker-compose.yml",
    },
    {
      ports: [],
      metrics: null,
      url: null,
      manual: null,
      id: "compose:db",
      name: "db",
      kind: "database",
      platform: "docker-compose",
      sourceDir: null,
      basis: "derived",
      evidence: "docker-compose.yml",
    },
  ],
  links: [{ from: "compose:api", to: "compose:db", kind: "depends_on", basis: "derived" }],
  source: {
    kind: "project-context-artifact",
    projectId: PID,
    sourceId: SID,
    revisionId: RID,
    revisionDigest: DIGEST,
    headCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  },
  coverage: {
    manifestFiles: 1,
    omissions: 0,
    eligibleTextFiles: 1,
    admittedFiles: 1,
    missingEligibleFiles: [],
    admittedConfigFiles: ["docker-compose.yml"],
    evidenceFiles: ["docker-compose.yml"],
    admittedConfigWithoutEvidence: [],
    notes: [
      "Static config facts only: no Docker runtime inspection, no Git/network/source filesystem reads, no command execution, no live metrics or provider API calls.",
      "Detector reads known config names; most are shallow-scanned (<=3 path segments) while render/Terraform/workflows follow their own detector rules. Unknown or deeper config is not analyzed.",
    ],
  },
} as const;

function envelope() {
  return JSON.parse(JSON.stringify(REAL_ADAPTER_ENVELOPE));
}

test("parseHostedInfraResponse accepts real adapter envelope", () => {
  const got = parseHostedInfraResponse(envelope(), ID, ALLOWED);
  assert.ok(got);
  assert.equal(got.services.length, 2);
  assert.equal(got.links[0].kind, "depends_on");
  assert.equal(got.coverage.admittedFiles, 1);
});

test("parseHostedInfraResponse rejects wrong identity or mismatched source scope", () => {
  assert.equal(parseHostedInfraResponse(envelope(), { ...ID, project_id: SID }, ALLOWED), null);
  const bad = envelope();
  bad.source.revisionDigest = `sha256:${"b".repeat(64)}`;
  assert.equal(parseHostedInfraResponse(bad, ID, ALLOWED), null);
  const badId = envelope();
  badId.source.projectId = "99999999-9999-4999-8999-999999999999";
  assert.equal(parseHostedInfraResponse(badId, ID, ALLOWED), null);
});

test("parseHostedInfraResponse rejects malformed/unsafe live fields and shapes", () => {
  assert.equal(parseHostedInfraResponse(null, ID, ALLOWED), null);
  const live = envelope();
  live.services[0].metrics = { cpu: 1 };
  assert.equal(parseHostedInfraResponse(live, ID, ALLOWED), null);
  const url = envelope();
  url.services[0].url = "https://evil.test";
  assert.equal(parseHostedInfraResponse(url, ID, ALLOWED), null);
  const manual = envelope();
  manual.services[0].manual = "u1";
  assert.equal(parseHostedInfraResponse(manual, ID, ALLOWED), null);
  const badKind = envelope();
  badKind.services[0].kind = "spaceship";
  assert.equal(parseHostedInfraResponse(badKind, ID, ALLOWED), null);
  const dangling = envelope();
  dangling.links[0].to = "missing";
  assert.equal(parseHostedInfraResponse(dangling, ID, ALLOWED), null);
  const badEvidence = envelope();
  badEvidence.services[0].evidence = "../../etc/passwd";
  assert.equal(parseHostedInfraResponse(badEvidence, ID, ALLOWED), null);
  const dup = envelope();
  dup.services.push({ ...dup.services[0] });
  assert.equal(parseHostedInfraResponse(dup, ID, ALLOWED), null);
});

test("parseHostedInfraResponse enforces coverage/selection consistency", () => {
  const missing = envelope();
  missing.coverage.missingEligibleFiles = ["not-selected.yml"];
  missing.coverage.eligibleTextFiles = 2;
  missing.coverage.manifestFiles = 2;
  // missing file not in selected/allowed is allowed by coverage (may be unselected), but admitted+missing must equal eligible
  assert.ok(parseHostedInfraResponse(missing, ID, ALLOWED));
  const badCount = envelope();
  badCount.coverage.admittedFiles = 2;
  assert.equal(parseHostedInfraResponse(badCount, ID, ALLOWED), null);
  const badEvidence = envelope();
  badEvidence.coverage.evidenceFiles = [];
  assert.equal(parseHostedInfraResponse(badEvidence, ID, ALLOWED), null);

  // impossible: missing intersects evidence/admitted config, or admitted bytes/evidence counts impossible
  const intersects = envelope();
  intersects.coverage.admittedFiles = 0;
  intersects.coverage.eligibleTextFiles = 1;
  intersects.coverage.missingEligibleFiles = ["docker-compose.yml"];
  intersects.coverage.admittedConfigFiles = ["docker-compose.yml"];
  intersects.coverage.evidenceFiles = ["docker-compose.yml"];
  intersects.services = [];
  intersects.links = [];
  assert.equal(parseHostedInfraResponse(intersects, ID, ALLOWED), null);

  const tooManyEvidence = envelope();
  tooManyEvidence.coverage.evidenceFiles = ["docker-compose.yml", "other.yml"];
  tooManyEvidence.coverage.admittedConfigFiles = ["docker-compose.yml", "other.yml"];
  assert.equal(
    parseHostedInfraResponse(tooManyEvidence, ID, ["docker-compose.yml", "other.yml"]),
    null,
  );

  const overflow = envelope();
  overflow.coverage.manifestFiles = 4000;
  overflow.coverage.omissions = 1001;
  assert.equal(parseHostedInfraResponse(overflow, ID, ALLOWED), null);
});

test("parseHostedInfraResponse accepts long disambiguated IDs and real envelope shape", () => {
  const got = envelope();
  const longPath = "a/".repeat(200) + "docker-compose.yml";
  got.services[0].id = `dockerfile:${longPath}:web`;
  got.links[0].from = got.services[0].id;
  // still valid when evidence resolves and identity matches
  assert.ok(parseHostedInfraResponse(got, ID, ALLOWED));
});

test("evidencePath resolves exact and longest admitted prefix", () => {
  const admitted = new Set(["docker-compose.yml", "apps/api/Dockerfile"]);
  assert.equal(evidencePath("docker-compose.yml", admitted), "docker-compose.yml");
  assert.equal(evidencePath("apps/api/Dockerfile → npm install", admitted), "apps/api/Dockerfile");
  assert.equal(evidencePath("package.json → stripe", admitted), null);
  assert.equal(evidencePath("added by you", admitted), null);
});

test("toggle/prune/request body enforce bounded selected paths", () => {
  const eligible = new Set(["a.yml", "b.yml"]);
  assert.deepEqual(toggleInfraPath([], "a.yml", eligible), ["a.yml"]);
  assert.deepEqual(toggleInfraPath(["a.yml"], "a.yml", eligible), []);
  assert.deepEqual(toggleInfraPath(["a.yml"], "../x", eligible), ["a.yml"]);
  const many = Array.from(
    { length: MAX_INFRA_PATHS },
    (_, i) => `f${String(i).padStart(2, "0")}.yml`,
  );
  const eligibleMany = new Set([...many, "extra.yml"]);
  assert.deepEqual(toggleInfraPath(many, "extra.yml", eligibleMany), many);
  assert.deepEqual(pruneInfraSelection(["b.yml", "z.yml", "a.yml", "a.yml"], eligible), [
    "a.yml",
    "b.yml",
  ]);
  assert.deepEqual(
    infraRequestBody({
      project_id: PID,
      source_id: SID,
      revision_id: RID,
      paths: ["b.yml", "a.yml"],
    }),
    { project_id: PID, source_id: SID, revision_id: RID, paths: ["a.yml", "b.yml"] },
  );
  assert.equal(
    infraRequestBody({ project_id: PID, source_id: SID, revision_id: RID, paths: [] }),
    null,
  );
});

test("sameInfraIdentity and coverage summary are explicit", () => {
  assert.equal(sameInfraIdentity(ID, { ...ID }), true);
  assert.equal(
    sameInfraIdentity(ID, { ...ID, revision_digest: `sha256:${"b".repeat(64)}` }),
    false,
  );
  const text = infraCoverageSummary({
    ...REAL_ADAPTER_ENVELOPE.coverage,
    missingEligibleFiles: [...REAL_ADAPTER_ENVELOPE.coverage.missingEligibleFiles],
    admittedConfigFiles: [...REAL_ADAPTER_ENVELOPE.coverage.admittedConfigFiles],
    evidenceFiles: [...REAL_ADAPTER_ENVELOPE.coverage.evidenceFiles],
    admittedConfigWithoutEvidence: [
      ...REAL_ADAPTER_ENVELOPE.coverage.admittedConfigWithoutEvidence,
    ],
    notes: [...REAL_ADAPTER_ENVELOPE.coverage.notes],
  });
  assert.match(text, /1 of 1 eligible text files included/);
  assert.match(text, /1 admitted config-name file/);
});
