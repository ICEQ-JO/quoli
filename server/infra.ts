import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { parse } from "yaml";
import type { InfraMap, Link, Service, ServiceKind, ServiceMetrics } from "../shared/model.ts";
import { git } from "./ingest.ts";

type Files = { list: string[]; read: (path: string) => string | null };

const IMAGE_KINDS: [RegExp, ServiceKind][] = [
  [/postgres|mysql|mariadb|mongo|cockroach|clickhouse/, "database"],
  [/redis|valkey|memcached/, "cache"],
  [/rabbitmq|kafka|nats|redpanda/, "queue"],
  [/nginx|caddy|traefik/, "web"],
];

/**
 * `hosted` services run at a provider, so they never fold into a local compose service of the
 * same kind (a DynamoDB client is not the compose Postgres).
 */
const DEPENDENCIES: {
  match: RegExp;
  id: string;
  name: string;
  kind: ServiceKind;
  hosted?: true;
}[] = [
  {
    match: /^(pg|postgres|@neondatabase\/serverless|drizzle-orm\/pg)$/,
    id: "postgres",
    name: "Postgres",
    kind: "database",
  },
  { match: /^(mysql2?)$/, id: "mysql", name: "MySQL", kind: "database" },
  { match: /^(mongoose|mongodb)$/, id: "mongodb", name: "MongoDB", kind: "database" },
  {
    match: /^(redis|ioredis|@upstash\/redis|bullmq|bull)$/,
    id: "redis",
    name: "Redis",
    kind: "cache",
  },
  { match: /^stripe$/, id: "stripe", name: "Stripe", kind: "external" },
  { match: /^@supabase\/supabase-js$/, id: "supabase", name: "Supabase", kind: "external" },
  { match: /^@anthropic-ai\/sdk$/, id: "anthropic", name: "Anthropic API", kind: "external" },
  { match: /^openai$/, id: "openai", name: "OpenAI API", kind: "external" },
  {
    match: /^(resend|@sendgrid\/mail|nodemailer)$/,
    id: "email",
    name: "Email provider",
    kind: "external",
  },
  { match: /^@aws-sdk\/client-s3$/, id: "s3", name: "S3 storage", kind: "external" },
  {
    match: /^@aws-sdk\/(client-dynamodb|lib-dynamodb)$/,
    id: "dynamodb",
    name: "DynamoDB",
    kind: "database",
    hosted: true,
  },
  { match: /^@aws-sdk\/client-sqs$/, id: "sqs", name: "SQS", kind: "queue", hosted: true },
  {
    match: /^@azure\/storage-blob$/,
    id: "azure-blob",
    name: "Azure Blob Storage",
    kind: "external",
  },
  { match: /^@azure\/cosmos$/, id: "cosmos", name: "Cosmos DB", kind: "database", hosted: true },
  {
    match: /^@google-cloud\/storage$/,
    id: "gcs",
    name: "Google Cloud Storage",
    kind: "external",
  },
  { match: /^(firebase|firebase-admin)$/, id: "firebase", name: "Firebase", kind: "external" },
  {
    match: /^@planetscale\/database$/,
    id: "planetscale",
    name: "PlanetScale",
    kind: "database",
    hosted: true,
  },
  { match: /^@vercel\/blob$/, id: "vercel-blob", name: "Vercel Blob", kind: "external" },
];

/** Deploy commands in CI workflows: [pattern, platform, kind of an undeclared target]. */
const DEPLOY_STEPS: [RegExp, string, ServiceKind | null][] = [
  [/vercel/i, "vercel", "web"],
  [/flyctl|fly deploy|superfly/i, "fly.io", "container"],
  [/railway (up|deploy)|railwayapp/i, "railway", "container"],
  [/wrangler/i, "cloudflare", "function"],
  [/netlify/i, "netlify", "web"],
  [/docker\/build-push-action|docker push/i, "docker", null],
  [/serverless deploy/i, "aws-lambda", "function"],
  [/aws s3 (sync|cp)|aws-actions\//i, "aws", "external"],
  [/azure\/webapps-deploy|azure\/functions-action|\baz webapp\b/i, "azure", "web"],
  [/gcloud (run|app|functions) deploy|google-github-actions\/deploy/i, "google-cloud", "container"],
  [/supabase (db push|functions deploy)/i, "supabase", "external"],
  [/firebase deploy|FirebaseExtended\/action-hosting-deploy/i, "firebase", "web"],
];

const PLATFORM_NAMES: Record<string, string> = {
  vercel: "Vercel",
  "fly.io": "Fly.io",
  railway: "Railway",
  cloudflare: "Cloudflare",
  netlify: "Netlify",
  "aws-lambda": "AWS Lambda",
  aws: "AWS",
  azure: "Azure",
  "google-cloud": "Google Cloud",
  supabase: "Supabase",
  firebase: "Firebase",
};

const TF_KINDS: [RegExp, ServiceKind][] = [
  [/db_instance|rds|sql_database|_sql_|dynamodb|database/, "database"],
  [/elasticache|redis/, "cache"],
  [/sqs|sns|pubsub|queue/, "queue"],
  [/lambda|function/, "function"],
  [/ecs|container|cloud_run|app_service|instance$/, "container"],
];

export function infraMap(root: string): InfraMap {
  const list = (git(root, ["ls-files", "-co", "--exclude-standard"]) ?? "")
    .split("\n")
    .filter(Boolean);
  const read = (p: string) => {
    try {
      return readFileSync(join(root, p), "utf8");
    } catch {
      return null;
    }
  };
  const map = detectInfra({ list, read });
  attachDockerMetrics(map.services);
  return map;
}

/** Pure detection over a file listing; exported for tests. */
export function detectInfra({ list, read }: Files): InfraMap {
  const services = new Map<string, Service>();
  const links: Link[] = [];
  const add = (s: Omit<Service, "metrics" | "ports" | "url" | "manual"> & { ports?: string[] }) => {
    if (!services.has(s.id))
      services.set(s.id, { ports: [], metrics: null, url: null, manual: null, ...s });
    return services.get(s.id) as Service;
  };
  const link = (from: string, to: string, kind: Link["kind"], basis: Link["basis"]) => {
    if (from !== to && !links.some((l) => l.from === from && l.to === to))
      links.push({ from, to, kind, basis });
  };
  const dirOf = (p: string) => (dirname(p) === "." ? "" : dirname(p));
  const shallow = (p: string) => p.split("/").length <= 3;

  // docker compose
  const composedDirs = new Set<string>();
  const composeFiles = list.filter(
    (p) => /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/.test(p) && shallow(p),
  );
  const composeDefs = new Map<string, Record<string, unknown>>();
  const nameFiles = new Map<string, string[]>();
  for (const file of composeFiles) {
    const doc = safeYaml(read(file));
    const raw = doc?.services;
    const defs = isRecord(raw) ? (raw as Record<string, unknown>) : {};
    const valid: Record<string, unknown> = Object.create(null);
    for (const [name, def] of Object.entries(defs)) {
      if (!isRecord(def)) continue;
      valid[name] = def;
      nameFiles.set(name, [...(nameFiles.get(name) ?? []), file]);
    }
    composeDefs.set(file, valid);
  }
  for (const file of composeFiles) {
    const defs = composeDefs.get(file) ?? {};
    const local = new Map<string, string>();
    for (const name of Object.keys(defs)) {
      const owners = nameFiles.get(name) ?? [];
      local.set(name, owners.length > 1 ? `compose:${file}::${name}` : `compose:${name}`);
    }
    for (const [name, def] of Object.entries(defs)) {
      const svc = def as Record<string, unknown>;
      const id = local.get(name);
      if (!id) continue;
      const image = typeof svc.image === "string" ? svc.image : "";
      const buildRaw = svc.build;
      const build =
        typeof buildRaw === "string"
          ? buildRaw
          : isRecord(buildRaw) && typeof (buildRaw as { context?: unknown }).context === "string"
            ? (buildRaw as { context: string }).context
            : null;
      const sourceDir = build ? clean(join(dirOf(file), build)) : null;
      if (sourceDir !== null) composedDirs.add(sourceDir);
      add({
        id,
        name,
        kind:
          IMAGE_KINDS.find(([re]) => re.test(image))?.[1] ??
          (/worker|job|queue/.test(name) ? "worker" : build ? "api" : "container"),
        platform: "docker-compose",
        sourceDir,
        ports: Array.isArray(svc.ports) ? svc.ports.map(String) : [],
        basis: "derived",
        evidence: file,
      });
      const deps = Array.isArray(svc.depends_on)
        ? svc.depends_on
        : isRecord(svc.depends_on)
          ? Object.keys(svc.depends_on as Record<string, unknown>)
          : [];
      for (const d of deps) {
        const target = local.get(String(d));
        if (target) link(id, target, "depends_on", "derived");
      }
    }
  }

  // Dockerfiles not already built by compose
  for (const file of list.filter((p) => /(^|\/)Dockerfile(\.[\w-]+)?$/.test(p) && shallow(p))) {
    const dir = dirOf(file);
    if (composedDirs.has(dir)) continue;
    add({
      id: `docker:${dir || "."}`,
      name: dir ? basename(dir) : "app",
      kind: "container",
      platform: "docker",
      sourceDir: dir,
      basis: "derived",
      evidence: file,
    });
  }

  // hosting platforms
  const platforms: [RegExp, string, ServiceKind, (text: string) => string | null][] = [
    [/(^|\/)vercel\.json$/, "vercel", "web", () => null],
    [/(^|\/)netlify\.toml$/, "netlify", "web", () => null],
    [/(^|\/)railway\.(json|toml)$/, "railway", "api", () => null],
    [/(^|\/)fly\.toml$/, "fly.io", "api", (t) => /^app\s*=\s*["']([^"']+)/m.exec(t)?.[1] ?? null],
    [
      /(^|\/)wrangler\.(toml|jsonc?)$/,
      "cloudflare",
      "function",
      (t) => /^name\s*=\s*["']([^"']+)/m.exec(t)?.[1] ?? null,
    ],
    [
      /(^|\/)serverless\.ya?ml$/,
      "aws-lambda",
      "function",
      (t) => /^service:\s*([\w-]+)/m.exec(t)?.[1] ?? null,
    ],
  ];
  for (const file of list) {
    const hit = platforms.find(([re]) => re.test(file));
    if (!hit || !shallow(file)) continue;
    const [, platform, kind, nameOf] = hit;
    const dir = dirOf(file);
    add({
      id: `${platform}:${dir || "."}`,
      name:
        nameOf(read(file) ?? "") ??
        (dir ? basename(dir) : (packageName(read("package.json")) ?? "app")),
      kind,
      platform,
      sourceDir: dir,
      basis: "derived",
      evidence: file,
    });
  }

  // render.yaml
  for (const file of list.filter((p) => /(^|\/)render\.ya?ml$/.test(p))) {
    const raw = safeYaml(read(file))?.services;
    const items = Array.isArray(raw) ? (raw as Record<string, unknown>[]) : [];
    for (const item of items) {
      if (!isRecord(item) || typeof item.name !== "string" || !item.name) continue;
      const s = item as Record<string, unknown>;
      const rootDir = typeof s.rootDir === "string" && s.rootDir ? clean(s.rootDir) : null;
      add({
        id: `render:${String(s.name)}`,
        name: String(s.name),
        kind: s.type === "worker" ? "worker" : s.type === "web" ? "web" : "api",
        platform: "render",
        sourceDir: rootDir,
        basis: "derived",
        evidence: file,
      });
    }
  }

  // terraform
  for (const file of list.filter((p) => p.endsWith(".tf"))) {
    for (const m of (read(file) ?? "").matchAll(/^resource\s+"([\w]+)"\s+"([\w-]+)"/gm)) {
      const kind = TF_KINDS.find(([re]) => re.test(m[1]))?.[1];
      if (!kind) continue;
      add({
        id: `tf:${m[1]}.${m[2]}`,
        name: m[2],
        kind,
        platform: m[1].split("_")[0],
        sourceDir: null,
        basis: "derived",
        evidence: file,
      });
    }
  }

  // apps without a declared host
  for (const file of list.filter((p) => p.endsWith("package.json") && shallow(p))) {
    const pkg = safeJson(read(file));
    const runtime = (pkg?.dependencies ?? {}) as Record<string, string>;
    const deps = { ...runtime, ...((pkg?.devDependencies ?? {}) as Record<string, string>) };
    const dir = dirOf(file);
    const owner = [...services.values()].find((s) => s.sourceDir === dir && s.kind !== "pipeline");
    let appId = owner?.id ?? null;
    if (
      !owner &&
      (deps.next || deps.express || deps.hono || deps.fastify || deps["@nestjs/core"])
    ) {
      appId = `app:${dir || "."}`;
      add({
        id: appId,
        name: (pkg?.name as string) ?? (dir ? basename(dir) : "app"),
        kind: deps.next ? "web" : "api",
        platform: "unknown host",
        sourceDir: dir,
        basis: "inferred",
        evidence: file,
      });
    }
    for (const dep of Object.keys(runtime)) {
      const known = DEPENDENCIES.find((d) => d.match.test(dep));
      if (!known) continue;
      const existing =
        [...services.values()].find(
          (s) => s.kind === known.kind && s.name.toLowerCase().includes(known.id.slice(0, 5)),
        ) ??
        (known.hosted
          ? undefined
          : [...services.values()].find(
              (s) => s.kind === known.kind && s.platform === "docker-compose",
            ));
      const target =
        existing ??
        add({
          id: `dep:${known.id}`,
          name: known.name,
          kind: known.kind,
          platform: known.kind === "external" ? "third-party" : "unknown host",
          sourceDir: null,
          basis: "inferred",
          evidence: `${file} → ${dep}`,
        });
      if (appId) link(appId, target.id, "calls", "inferred");
    }
  }

  // CI/CD pipelines and what they deploy
  for (const file of list.filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p))) {
    const text = read(file) ?? "";
    const doc = safeYaml(text);
    const id = `ci:${basename(file)}`;
    add({
      id,
      name: typeof doc?.name === "string" ? doc.name : basename(file),
      kind: "pipeline",
      platform: "github-actions",
      sourceDir: null,
      basis: "derived",
      evidence: file,
    });
    for (const [re, platform, kind] of DEPLOY_STEPS) {
      if (!re.test(text)) continue;
      const targets = () =>
        [...services.values()].filter(
          (s) =>
            s.platform === platform ||
            (platform === "docker" && s.platform === "docker-compose" && s.sourceDir !== null),
        );
      // A deploy step to a host no file declares still tells us something runs there.
      if (kind && targets().length === 0) {
        add({
          id: `deploy:${platform}`,
          name: `${PLATFORM_NAMES[platform] ?? platform} deploy target`,
          kind,
          platform,
          sourceDir: null,
          basis: "inferred",
          evidence: file,
        });
      }
      for (const s of targets()) {
        if (
          s.platform === platform ||
          (platform === "docker" && s.platform === "docker-compose" && s.sourceDir !== null)
        ) {
          link(id, s.id, "deploys", "inferred");
        }
      }
    }
  }

  return {
    services: [...services.values()],
    links: links.filter((l) => services.has(l.from) && services.has(l.to)),
  };
}

/** Live CPU/memory for running containers that belong to compose services. Silent when Docker is absent. */
function attachDockerMetrics(services: Service[]) {
  const compose = services.filter((s) => s.platform === "docker-compose");
  if (!compose.length) return;
  try {
    const run = (args: string[]) =>
      execFileSync("docker", args, {
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "ignore"],
      });
    const containers = run(["ps", "-a", "--format", "{{json .}}"])
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const stats = new Map<string, Record<string, string>>(
      run(["stats", "--no-stream", "--format", "{{json .}}"])
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .map((s) => [s.ID, s]),
    );
    for (const s of compose) {
      const c = containers.find(
        (c) => /com\.docker\.compose\.service=([^,]+)/.exec(c.Labels ?? "")?.[1] === s.name,
      );
      if (!c) continue;
      const st = [...stats.entries()].find(
        ([id]) => c.ID.startsWith(id) || id.startsWith(c.ID),
      )?.[1];
      const metrics: ServiceMetrics = {
        state: c.State ?? c.Status,
        cpuPercent: st ? Number.parseFloat(st.CPUPerc) : null,
        memoryBytes: st ? parseBytes(st.MemUsage?.split("/")[0] ?? "") : null,
        source: "docker",
      };
      s.metrics = metrics;
    }
  } catch {
    // Docker missing or not running: metrics stay unknown.
  }
}

function parseBytes(v: string): number | null {
  const m = /([\d.]+)\s*([KMG]i?B|B)/.exec(v);
  if (!m) return null;
  const unit =
    { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 }[m[2]] ?? 1;
  return Math.round(Number.parseFloat(m[1]) * unit);
}

const clean = (p: string) => {
  const n = normalize(p).replace(/\/$/, "");
  return n === "." ? "" : n;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function safeYaml(text: string | null): Record<string, unknown> | null {
  try {
    return text ? (parse(text) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function safeJson(text: string | null): Record<string, Record<string, string> | string> | null {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

const packageName = (text: string | null) => {
  const n = safeJson(text)?.name;
  return typeof n === "string" ? n : null;
};
