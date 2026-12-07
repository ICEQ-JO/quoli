import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateRepo } from "./connect.ts";
import { home } from "./db.ts";

export interface ProjectCapturePolicy {
  version: 1;
  root: string;
  port: number;
}

export interface ProjectSetupDoctor {
  root: string;
  policyFile: string;
  settingsFile: string;
  installed: boolean;
  policy: ProjectCapturePolicy | null;
  errors: string[];
  hookCommand: string | null;
  eventEvidence: { spoolPresent: false; note: string };
}

const here = dirname(fileURLToPath(import.meta.url));
export const projectHookScript = join(here, "project-hook.mjs");
const SETTINGS = join(".claude", "settings.local.json");
const MARK = "project-hook.mjs";
const EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "SessionEnd",
  "InstructionsLoaded",
  "PreCompact",
  "PostCompact",
  "UserPromptExpansion",
  "PostModelSwitch",
];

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
  if (!value || typeof value !== "object") return false;
  const v = value as ProjectCapturePolicy;
  return (
    v.version === 1 && v.root === root && Number.isInteger(v.port) && v.port > 0 && v.port <= 65535
  );
}

export function loadProjectPolicy(root: string): ProjectCapturePolicy | null {
  try {
    const value: unknown = JSON.parse(readFileSync(projectPolicyFile(root), "utf8"));
    return validPolicy(value, root) ? value : null;
  } catch {
    return null;
  }
}

function readSettings(file: string): { settings: Record<string, unknown>; existed: boolean } {
  if (!existsSync(file)) return { settings: {}, existed: false };
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`Cannot read ${file}: ${(error as Error).message}`);
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("settings must be a JSON object");
    return { settings: parsed as Record<string, unknown>, existed: true };
  } catch (error) {
    throw new Error(
      `Malformed Claude settings (${file}); refusing to modify: ${(error as Error).message}`,
    );
  }
}

const isProjectHook = (group: { hooks?: { command?: string }[] }) =>
  group.hooks?.some((h) => (h.command ?? "").includes(MARK)) ?? false;

function commandForProject(policyFile: string) {
  return `"${process.execPath}" "${projectHookScript}" "${policyFile}"`;
}

function buildSettings(
  existing: Record<string, unknown>,
  policyFile: string,
  remove: boolean,
): Record<string, unknown> {
  const settings = { ...existing };
  const hooks: Record<string, unknown> = { ...((settings.hooks as Record<string, unknown>) ?? {}) };
  const handler = { type: "command", command: commandForProject(policyFile) };
  for (const event of EVENTS) {
    const groups = Array.isArray(hooks[event])
      ? (hooks[event] as { hooks?: { command?: string }[] }[])
      : [];
    const kept = groups.filter((g) => !isProjectHook(g));
    const next = remove ? kept : [...kept, { hooks: [handler] }];
    if (next.length === 0) delete hooks[event];
    else hooks[event] = next;
  }
  // Remove our hook from any non-standard events (stale/hand-edited config).
  for (const [event, groups] of Object.entries(hooks)) {
    if (EVENTS.includes(event) || !Array.isArray(groups)) continue;
    const kept = (groups as { hooks?: { command?: string }[] }[]).filter((g) => !isProjectHook(g));
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  else settings.hooks = hooks;
  return settings;
}

function atomicWriteJson(file: string, value: unknown, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  renameSync(tmp, file);
}

function writeSettingsFile(file: string, settings: Record<string, unknown>) {
  if (Object.keys(settings).length === 0) {
    if (existsSync(file)) rmSync(file);
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(tmp, file);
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
  opts: { port?: number } = {},
): { root: string; policyFile: string; settingsFile: string; policy: ProjectCapturePolicy } {
  const root = assertProjectRoot(rootInput);
  const port = portNumber(opts.port);
  const policy: ProjectCapturePolicy = { version: 1, root, port };
  const pFile = projectPolicyFile(root);
  const sFile = join(root, SETTINGS);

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
  const { changed } = uninstallSettings(sFile);
  const hadPolicy = existsSync(pFile);
  if (hadPolicy) rmSync(pFile, { force: true });
  return { root, removed: changed || hadPolicy };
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

  try {
    const { settings } = readSettings(sFile);
    const hooks = (settings.hooks as Record<string, unknown>) ?? {};
    const commands: string[] = [];
    for (const groups of Object.values(hooks)) {
      if (!Array.isArray(groups)) continue;
      for (const g of groups as { hooks?: { command?: string }[] }[]) {
        if (!isProjectHook(g)) continue;
        for (const h of g.hooks ?? []) if (h.command) commands.push(h.command);
      }
    }
    if (commands.length > 0) {
      installed = true;
      hookCommand = commands[0] ?? null;
      const expected = policy ? commandForProject(pFile) : null;
      if (expected && commands.some((c) => c !== expected))
        errors.push("installed hook command does not match the policy");
      if (!policy) errors.push("hook is installed but policy file is missing or invalid");
      if (commands.length !== EVENTS.length)
        errors.push("hook is not installed on every expected Claude event");
    } else if (policy) {
      errors.push("policy file exists but Claude hook is not installed");
    }
  } catch (error) {
    errors.push((error as Error).message);
  }

  return {
    root,
    policyFile: pFile,
    settingsFile: sFile,
    installed,
    policy,
    errors,
    hookCommand,
    eventEvidence: {
      spoolPresent: false,
      note: "No event evidence is checked by doctor. A present hook/policy does not prove live capture or cloud delivery.",
    },
  };
}

export async function projectSetupCli(args: string[]): Promise<number> {
  const sub = args[0];
  const remove = args.includes("--remove");
  const pathArg = args.find(
    (a) => a !== "setup" && a !== "doctor" && a !== "remove" && a !== "--remove",
  );
  if ((sub !== "setup" && sub !== "doctor" && sub !== "remove") || !pathArg) {
    console.error("Usage: quoli project setup <path-to-repo> [--remove]");
    console.error("       quoli project doctor <path-to-repo>");
    console.error("       quoli project remove <path-to-repo>");
    return 1;
  }
  try {
    const root = assertProjectRoot(resolve(pathArg));
    if (sub === "doctor") {
      console.log(JSON.stringify(doctorProjectCapture(root), null, 2));
      return 0;
    }
    if (sub === "remove" || remove) {
      const out = removeProjectCapture(root);
      console.log(
        out.removed
          ? `Removed project capture from ${root}`
          : `No project capture installed for ${root}`,
      );
      return 0;
    }
    const out = installProjectCapture(root);
    console.log(`Installed project-only Claude capture for ${root}`);
    console.log(`Policy: ${out.policyFile}`);
    console.log(`Hook: ${out.settingsFile}`);
    console.log(
      "Capture is scoped to this checkout only. Start Quoli, then start a new Claude Code session in this repo.",
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Project setup failed");
    return 1;
  }
}
