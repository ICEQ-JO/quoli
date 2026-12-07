import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { TARGETS, validateRepo } from "./connect.ts";
import { home } from "./db.ts";
import { loadProjectLink, projectLinkFile } from "./project-link.ts";

export type ProjectCaptureMode = "local" | "delivery";

export interface ProjectCapturePolicy {
  version: 1;
  root: string;
  port: number;
  mode?: ProjectCaptureMode;
  cli?: { script: string; execArgv: string[] };
}

export interface ProjectSetupDoctor {
  root: string;
  policyFile: string;
  settingsFile: string;
  installed: boolean;
  mode: ProjectCaptureMode | null;
  policy: ProjectCapturePolicy | null;
  errors: string[];
  hookCommand: string | null;
  eventEvidence: { spoolPresent: false; note: string };
  delivery?: {
    connected: boolean;
    pending?: number;
    pendingForSource?: number;
    bytes?: number;
    gaps?: number;
    blocked?: boolean;
    lastError?: string | null;
    retryAt?: number;
  };
}

const here = dirname(fileURLToPath(import.meta.url));
export const projectHookScript = join(here, "project-hook.mjs");
const SETTINGS = join(".claude", "settings.local.json");
// Precise ownership marker (unreleased v1). Unrelated commands must not match.
export const PROJECT_HOOK_MARK = "--quoli-project-capture-v1";
const EVENTS = TARGETS["claude-code"].events;

export const projectPolicyFile = (root: string) =>
  join(home(), "project-capture", `${createHash("sha256").update(root).digest("hex")}.json`);

function real(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

function gitTop(dir: string): string | null {
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim();
    return out ? real(out) : null;
  } catch {
    return null;
  }
}

function assertProjectRoot(root: unknown): string {
  const r = validateRepo(root);
  if (gitTop(r) !== r) throw new Error("Not a git repository top level");
  return r;
}

function portNumber(port: unknown): number {
  const n = port ?? Number(process.env.QUOLI_PORT ?? 4400);
  if (!Number.isInteger(n) || (n as number) <= 0 || (n as number) > 65535)
    throw new Error("Invalid port");
  return n as number;
}

function validPolicy(value: unknown, root: string): value is ProjectCapturePolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || v.root !== root) return false;
  if (!Number.isInteger(v.port) || (v.port as number) <= 0 || (v.port as number) > 65535)
    return false;
  const mode = v.mode === undefined ? "local" : v.mode;
  if (mode !== "local" && mode !== "delivery") return false;
  if (v.mode !== undefined && typeof v.mode !== "string") return false;
  if (mode === "delivery") {
    const cli = v.cli;
    if (!cli || typeof cli !== "object" || Array.isArray(cli)) return false;
    const c = cli as Record<string, unknown>;
    if (typeof c.script !== "string" || !isAbsolute(c.script) || c.script.length > 4096)
      return false;
    if (!Array.isArray(c.execArgv) || c.execArgv.length > 64) return false;
    if (c.execArgv.some((x) => typeof x !== "string" || (x as string).length > 4096)) return false;
  }
  return true;
}

export function policyMode(policy: ProjectCapturePolicy | null): ProjectCaptureMode | null {
  if (!policy) return null;
  return policy.mode === "delivery" ? "delivery" : "local";
}

function cliInvocation(): { script: string; execArgv: string[] } {
  const script = process.argv[1];
  if (typeof script !== "string" || !script)
    throw new Error("Cannot determine CLI entry for project capture");
  const resolved = resolve(script);
  if (!isAbsolute(resolved)) throw new Error("Cannot determine CLI entry for project capture");
  return {
    script: resolved,
    execArgv: process.execArgv.filter((a): a is string => typeof a === "string"),
  };
}

export function loadProjectPolicy(root: string): ProjectCapturePolicy | null {
  try {
    const value: unknown = JSON.parse(readFileSync(projectPolicyFile(root), "utf8"));
    return validPolicy(value, root) ? value : null;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readSettings(file: string): { settings: Record<string, unknown>; existed: boolean } {
  if (!existsSync(file)) return { settings: {}, existed: false };
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`Cannot read ${file}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Malformed Claude settings (${file}); refusing to modify: ${(error as Error).message}`,
    );
  }
  if (!isPlainObject(parsed))
    throw new Error(
      `Malformed Claude settings (${file}); refusing to modify: settings must be a JSON object`,
    );
  validateHooksShape(parsed.hooks, file);
  return { settings: parsed, existed: true };
}

function validateHooksShape(hooks: unknown, file: string) {
  if (hooks === undefined) return;
  if (!isPlainObject(hooks))
    throw new Error(
      `Malformed Claude settings (${file}); refusing to modify: hooks must be an object`,
    );
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups))
      throw new Error(
        `Malformed Claude settings (${file}); refusing to modify: hooks.${event} must be an array`,
      );
    for (const group of groups) {
      if (!isPlainObject(group))
        throw new Error(
          `Malformed Claude settings (${file}); refusing to modify: hook group must be an object`,
        );
      if (group.hooks !== undefined) {
        if (!Array.isArray(group.hooks))
          throw new Error(
            `Malformed Claude settings (${file}); refusing to modify: group.hooks must be an array`,
          );
        for (const hook of group.hooks) {
          if (!isPlainObject(hook))
            throw new Error(
              `Malformed Claude settings (${file}); refusing to modify: hook entry must be an object`,
            );
        }
      }
    }
  }
}

type HookEntry = Record<string, unknown> & { command?: string };
type HookGroup = Record<string, unknown> & { hooks?: HookEntry[] };

function isOwnedHook(hook: unknown): boolean {
  return (
    isPlainObject(hook) &&
    typeof hook.command === "string" &&
    hook.command.includes(PROJECT_HOOK_MARK)
  );
}

function stripOwnedHooks(groups: unknown[]): HookGroup[] {
  const out: HookGroup[] = [];
  for (const group of groups) {
    if (!isPlainObject(group)) continue; // validated earlier; defensive
    if (!Array.isArray(group.hooks)) {
      out.push(group as HookGroup);
      continue;
    }
    const kept = (group.hooks as unknown[]).filter((h) => !isOwnedHook(h));
    if (kept.length === 0) continue;
    out.push({ ...(group as HookGroup), hooks: kept as HookEntry[] });
  }
  return out;
}

function shQuote(s: string): string {
  if (s.includes("\0") || s.includes("\r") || s.includes("\n")) throw new Error("Unsafe path");
  if (process.platform === "win32") {
    if (/["%!`]/.test(s))
      throw new Error(
        "Path contains characters that cannot be safely quoted for Windows shell hooks",
      );
    return `"${s}"`;
  }
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function commandForProject(policyFile: string) {
  return `${shQuote(process.execPath)} ${shQuote(projectHookScript)} ${PROJECT_HOOK_MARK} ${shQuote(policyFile)}`;
}

function buildSettings(
  existing: Record<string, unknown>,
  policyFile: string,
  remove: boolean,
): Record<string, unknown> {
  const settings = { ...existing };
  const hooks: Record<string, unknown> = isPlainObject(settings.hooks)
    ? { ...(settings.hooks as Record<string, unknown>) }
    : {};
  const handler = { type: "command", command: commandForProject(policyFile) };
  for (const event of EVENTS) {
    const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
    const kept = stripOwnedHooks(groups);
    const next = remove ? kept : [...kept, { hooks: [handler] }];
    if (next.length === 0) delete hooks[event];
    else hooks[event] = next;
  }
  // Remove owned hooks from any non-standard events (stale/hand-edited config).
  for (const [event, groups] of Object.entries(hooks)) {
    if (EVENTS.includes(event) || !Array.isArray(groups)) continue;
    const kept = stripOwnedHooks(groups as unknown[]);
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  else settings.hooks = hooks;
  return settings;
}

function assertSafeSettingsPath(root: string) {
  // Refuse to create/replace files through a .claude dir symlinked outside the repo.
  const claudeDir = join(root, ".claude");
  let cur = claudeDir;
  while (true) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        const target = realpathSync.native(cur);
        const r = realpathSync.native(root);
        if (!(target === r || target.startsWith(r.endsWith("/") ? r : `${r}/`)))
          throw new Error(
            `Refusing to write Claude settings through symlink outside checkout: ${cur}`,
          );
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = dirname(cur);
        if (parent === cur) return;
        cur = parent;
        continue;
      }
      if (error instanceof Error && error.message.startsWith("Refusing to write")) throw error;
      return; // unreadable; write will fail later with a normal error
    }
  }
}

function atomicWriteJson(file: string, value: unknown, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function writeSettingsFile(file: string, settings: Record<string, unknown>) {
  if (Object.keys(settings).length === 0) {
    if (existsSync(file)) rmSync(file);
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function uninstallSettings(file: string): { changed: boolean } {
  const { settings, existed } = readSettings(file);
  const before = JSON.stringify(settings);
  const next = buildSettings(settings, "", true);
  const changed = JSON.stringify(next) !== before;
  if (changed) writeSettingsFile(file, next);
  else if (!existed) return { changed: false };
  return { changed };
}

export function installProjectCapture(
  rootInput: string,
  opts: { port?: number; delivery?: boolean; cli?: { script: string; execArgv: string[] } } = {},
): { root: string; policyFile: string; settingsFile: string; policy: ProjectCapturePolicy } {
  const root = assertProjectRoot(rootInput);
  if (opts.delivery && !loadProjectLink(root))
    throw new Error(
      "No valid project connection for this checkout; link the project before enabling delivery",
    );
  const port = portNumber(opts.port);
  const policy: ProjectCapturePolicy = opts.delivery
    ? { version: 1, root, port, mode: "delivery", cli: opts.cli ?? cliInvocation() }
    : { version: 1, root, port, mode: "local" };
  const pFile = projectPolicyFile(root);
  const sFile = join(root, SETTINGS);
  assertSafeSettingsPath(root);

  // Reject malformed settings before any mutation.
  const { settings } = readSettings(sFile);
  const next = buildSettings(settings, pFile, false);

  // Write policy first; then settings. Roll back policy if settings write fails.
  const hadPolicy = existsSync(pFile);
  const oldPolicy = hadPolicy ? readFileSync(pFile) : null;
  atomicWriteJson(pFile, policy, 0o600);
  try {
    writeSettingsFile(sFile, next);
  } catch (error) {
    try {
      if (oldPolicy === null) rmSync(pFile, { force: true });
      else writeFileSync(pFile, oldPolicy, { mode: 0o600 });
    } catch {}
    throw error;
  }
  return { root, policyFile: pFile, settingsFile: sFile, policy };
}

export function removeProjectCapture(rootInput: string): { root: string; removed: boolean } {
  const root = assertProjectRoot(rootInput);
  const pFile = projectPolicyFile(root);
  const sFile = join(root, SETTINGS);
  assertSafeSettingsPath(root);
  const { changed } = uninstallSettings(sFile);
  const hadPolicy = existsSync(pFile);
  if (hadPolicy) rmSync(pFile, { force: true });
  return { root, removed: changed || hadPolicy };
}

function readOutboxStatus(root: string, link: { projectId: string; sourceId: string } | null) {
  const file = projectLinkFile(root).replace(/\.json$/, ".outbox.db");
  if (!existsSync(file)) return undefined;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const total = db
        .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM pending")
        .get() as { n: number; bytes: number } | undefined;
      const gaps = db.prepare("SELECT gaps FROM capture_status WHERE id=1").get() as
        | { gaps: number }
        | undefined;
      const current = link
        ? (db
            .prepare("SELECT COUNT(*) AS n FROM pending WHERE project_id=? AND source_id=?")
            .get(link.projectId, link.sourceId) as { n: number } | undefined)
        : undefined;
      const state = link
        ? (db
            .prepare(
              "SELECT attempts,retry_at,blocked,error FROM delivery WHERE project_id=? AND source_id=?",
            )
            .get(link.projectId, link.sourceId) as
            | { attempts: number; retry_at: number; blocked: number; error: string | null }
            | undefined)
        : undefined;
      return {
        pending: Number(total?.n ?? 0),
        pendingForSource: Number(current?.n ?? 0),
        bytes: Number(total?.bytes ?? 0),
        gaps: Number(gaps?.gaps ?? 0),
        blocked: !!state?.blocked,
        lastError: (state?.error as string | null) ?? null,
        retryAt: Number(state?.retry_at ?? 0),
      };
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

export function doctorProjectCapture(rootInput: string): ProjectSetupDoctor {
  const root = assertProjectRoot(rootInput);
  const pFile = projectPolicyFile(root);
  const sFile = join(root, SETTINGS);
  const errors: string[] = [];
  let policy: ProjectCapturePolicy | null = null;
  let hookCommand: string | null = null;
  let installed = false;

  try {
    const raw = readFileSync(pFile, "utf8");
    const value: unknown = JSON.parse(raw);
    if (validPolicy(value, root)) policy = value;
    else errors.push("policy file exists but is invalid or does not match this checkout");
  } catch {
    if (existsSync(pFile)) errors.push("policy file is missing or corrupt");
  }

  const mode = policyMode(policy);
  const link = loadProjectLink(root);
  if (mode === "delivery" && !link)
    errors.push("delivery mode requires a valid project connection for this checkout");
  if (mode === "delivery" && policy?.cli?.script && !existsSync(policy.cli.script))
    errors.push("delivery mode CLI entry is missing; reinstall project capture");

  try {
    const { settings } = readSettings(sFile);
    const hooks = isPlainObject(settings.hooks) ? (settings.hooks as Record<string, unknown>) : {};
    const commandsByEvent = new Map<string, string[]>();
    for (const event of EVENTS) {
      const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
      const cmds: string[] = [];
      for (const g of groups) {
        if (!isPlainObject(g) || !Array.isArray(g.hooks)) continue;
        for (const h of g.hooks as unknown[]) {
          if (isOwnedHook(h)) cmds.push(String((h as HookEntry).command));
        }
      }
      commandsByEvent.set(event, cmds);
    }
    const all = [...commandsByEvent.values()].flat();
    if (all.length > 0) {
      installed = true;
      hookCommand = all[0] ?? null;
      const expected = policy ? commandForProject(pFile) : null;
      if (expected && all.some((c) => c !== expected))
        errors.push("installed hook command does not match the policy");
      if (!policy) errors.push("hook is installed but policy file is missing or invalid");
      for (const event of EVENTS) {
        const n = commandsByEvent.get(event)?.length ?? 0;
        if (n !== 1) errors.push(`hook coverage is wrong for ${event} (${n} installed)`);
      }
      if (!existsSync(projectHookScript)) errors.push("project hook script is missing");
    } else if (policy) {
      errors.push("policy file exists but Claude hook is not installed");
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : "Could not read Claude settings");
  }

  const delivery =
    mode === "delivery" ? { connected: !!link, ...readOutboxStatus(root, link) } : undefined;

  return {
    root,
    policyFile: pFile,
    settingsFile: sFile,
    installed,
    mode,
    policy,
    errors,
    hookCommand,
    eventEvidence: {
      spoolPresent: false,
      note: "No event evidence is checked by doctor. A present hook/policy does not prove live capture or cloud delivery.",
    },
    ...(delivery ? { delivery } : {}),
  };
}

export async function projectSetupCli(args: string[]): Promise<number> {
  const sub = args[0];
  const known = new Set(["--remove", "--delivery"]);
  const unknown = args.filter((a) => a.startsWith("-") && !known.has(a));
  const positionals = args.filter((a) => !a.startsWith("-"));
  const pathArg = positionals[1];
  const extra = positionals.slice(2);
  const removeFlag = args.includes("--remove");
  const delivery = args.includes("--delivery");
  const remove = sub === "remove" || removeFlag;
  if (
    (sub !== "setup" && sub !== "doctor" && sub !== "remove") ||
    unknown.length > 0 ||
    extra.length > 0 ||
    !pathArg ||
    (sub !== "setup" && (removeFlag || delivery)) ||
    (removeFlag && delivery)
  ) {
    console.error("Usage: quoli project setup <path-to-repo> [--delivery] [--remove]");
    console.error("       quoli project doctor <path-to-repo>");
    console.error("       quoli project remove <path-to-repo>");
    return 1;
  }
  try {
    const root = assertProjectRoot(resolve(pathArg));
    if (sub === "doctor") {
      const doc = doctorProjectCapture(root);
      console.log(JSON.stringify(doc, null, 2));
      return doc.installed && doc.errors.length === 0 ? 0 : 1;
    }
    if (remove) {
      const out = removeProjectCapture(root);
      console.log(
        out.removed
          ? `Removed project capture from ${root}`
          : `No project capture installed for ${root}`,
      );
      return 0;
    }
    const out = installProjectCapture(root, { delivery });
    console.log(`Installed project-only Claude capture for ${root}`);
    console.log(`Policy: ${out.policyFile}`);
    console.log(`Hook: ${out.settingsFile}`);
    console.log(
      delivery
        ? "Hooks are scoped to this checkout only. New Claude hook events are durably queued for the linked project; delivery retries need a manual flush or a later event after an idle offline period."
        : "Hooks are scoped to this checkout only and need an existing local Quoli receiver. Offline buffering and hosted delivery are not enabled.",
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Project setup failed");
    return 1;
  }
}
