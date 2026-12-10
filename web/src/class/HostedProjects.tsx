import type { SupabaseClient } from "@supabase/supabase-js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HOSTED_SUPABASE } from "../../../shared/hosted.ts";
import { BoardHeader } from "../components/BoardHeader.tsx";
import { Mark } from "../components/Mark.tsx";
import { Icon } from "../components/ui.tsx";
import { WorkspaceNav } from "../components/WorkspaceNav.tsx";
import { WorkspaceShell } from "../components/WorkspaceShell.tsx";
import { ago } from "../format.ts";
import { HostedCode } from "./HostedCode.tsx";
import { HostedInfra } from "./HostedInfra.tsx";
import { HostedSessions } from "./HostedSessions.tsx";
import { codeRefForFile, withCodeRef } from "./hosted-code.ts";
import { withoutSessionParams } from "./hosted-sessions.ts";
import {
  buildProjectCommand,
  buildProjectInstruction,
  expiryLabel,
  formatError,
  isExpired,
  PROJECT_CONSENT,
  type ProjectRow,
  type ProjectStatus,
  packageUrlProblem,
  parseCreatedProject,
  parseProjectRows,
  parseProjectStatus,
  parseSetupCode,
  projectPath,
  publishableKeyProblem,
  readProjectId,
  type SetupCode,
  STATUS_POLL_MS,
  serviceUrlProblem,
  withProjectId,
} from "./projects.ts";
import { PROJECT_SERVICE_KEY, PROJECT_SERVICE_URL } from "./service.ts";

const PACKAGE_URL = (import.meta.env.VITE_PROJECT_PACKAGE_URL ?? "").trim();
const SERVICE_URL = PROJECT_SERVICE_URL;
const SERVICE_KEY = PROJECT_SERVICE_KEY;
const DEFAULT_SERVICE_URL = HOSTED_SUPABASE.url;
const DEFAULT_SERVICE_KEY = HOSTED_SUPABASE.publishableKey;

export function projectsEnabled(): boolean {
  return import.meta.env.VITE_PROJECTS_ENABLED === "1";
}

type Props = {
  client: SupabaseClient;
  userId: string;
  onSignOut?: () => void;
  accountLabel?: string;
};

function CopyButton({
  text,
  label = "Copy",
  disabled = false,
}: {
  text: string;
  label?: string;
  disabled?: boolean;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <span className="class-copy">
      <button
        type="button"
        className="btn"
        disabled={disabled}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setState("copied");
            setTimeout(() => setState("idle"), 1500);
          } catch {
            setState("failed");
          }
        }}
      >
        {state === "copied" ? "Copied" : label}
      </button>
      {state === "failed" && (
        <span className="faint" role="status">
          Copy failed. Select the text manually.
        </span>
      )}
    </span>
  );
}

export function HostedProjects({ client, userId, onSignOut, accountLabel }: Props) {
  const [view, setView] = useState<"activity" | "settings" | "code" | "infra" | "git">(() => {
    const v =
      new URLSearchParams(location.search).get("view") ??
      new URLSearchParams(location.search).get("lens");
    return v === "settings"
      ? "settings"
      : v === "code"
        ? "code"
        : v === "infra"
          ? "infra"
          : v === "git"
            ? "git"
            : "activity";
  });
  const changeView = (nextView: "activity" | "settings" | "code" | "infra" | "git") => {
    if (busy) return;
    selEpoch.current += 1;
    setActionError(null);
    setView(nextView);
    setCode(null);
    const url = new URL(location.href);
    url.searchParams.delete("lens");
    if (nextView === "settings") url.searchParams.set("view", "settings");
    else if (nextView === "code") url.searchParams.set("view", "code");
    else if (nextView === "infra") url.searchParams.set("view", "infra");
    else if (nextView === "git") url.searchParams.set("view", "git");
    else url.searchParams.delete("view");
    history.pushState(null, "", url.pathname + url.search + url.hash);
  };
  const openConfigFromInfra = (sourceId: string, revisionId: string, path: string) => {
    if (busy) return;
    selEpoch.current += 1;
    setActionError(null);
    setCode(null);
    const url = withCodeRef(new URL(location.href), codeRefForFile(sourceId, revisionId, path));
    url.searchParams.set("view", "code");
    history.pushState(null, "", url.pathname + url.search + url.hash);
    setView("code");
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  const [projects, setProjects] = useState<ProjectRow[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(() => readProjectId(location.search));
  const [name, setName] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [code, setCode] = useState<SetupCode | null>(null);
  const [now, setNow] = useState(Date.now());
  const [status, setStatus] = useState<ProjectStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const req = useRef(0);
  const statusReq = useRef(0);
  const selEpoch = useRef(0);
  const mounted = useRef(true);
  const selectedRef = useRef<string | null>(selectedId);
  selectedRef.current = selectedId;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      selEpoch.current += 1;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: clear secret prompt/state when the signed-in account changes
  useEffect(() => {
    selEpoch.current += 1;
    setCode(null);
    setStatus(null);
    setStatusError(null);
    setActionError(null);
    setBusy(null);
  }, [userId]);

  const packageProblem = packageUrlProblem(PACKAGE_URL);
  const serviceProblem = serviceUrlProblem(SERVICE_URL) ?? publishableKeyProblem(SERVICE_KEY);

  const select = useCallback((id: string | null, mode: "push" | "replace" = "push") => {
    selEpoch.current += 1;
    setSelectedId(id);
    setCode(null);
    setStatus(null);
    setStatusError(null);
    setActionError(null);
    setBusy(null);
    const next = withCodeRef(withoutSessionParams(withProjectId(new URL(location.href), id)), null);
    const url = next.pathname + next.search + next.hash;
    if (mode === "replace") history.replaceState(null, "", url);
    else history.pushState(null, "", url);
  }, []);

  useEffect(() => {
    const onPop = () => {
      const v =
        new URLSearchParams(location.search).get("view") ??
        new URLSearchParams(location.search).get("lens");
      setView(
        v === "settings"
          ? "settings"
          : v === "code"
            ? "code"
            : v === "infra"
              ? "infra"
              : v === "git"
                ? "git"
                : "activity",
      );
      const nextId = readProjectId(location.search);
      const projectChanged = nextId !== selectedRef.current;
      selEpoch.current += 1;
      setSelectedId(nextId);
      setCode(null);
      setActionError(null);
      setBusy(null);
      if (projectChanged) {
        setStatus(null);
        setStatusError(null);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload list when the signed-in account changes
  const loadProjects = useCallback(async () => {
    const id = ++req.current;
    setLoading(true);
    setListError(null);
    try {
      const { data, error } = await client.rpc("project_list");
      if (!mounted.current || id !== req.current) return;
      if (error) {
        setListError(formatError(error));
        setProjects(null);
      } else {
        setProjects(parseProjectRows(data));
      }
    } catch {
      if (!mounted.current || id !== req.current) return;
      setListError(formatError(null));
      setProjects(null);
    } finally {
      if (mounted.current && id === req.current) setLoading(false);
    }
  }, [client, userId]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    if (!code) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [code]);

  const selected = projects?.find((p) => p.project_id === selectedId) ?? null;

  const loadStatus = useCallback(
    async (projectId: string) => {
      const id = ++statusReq.current;
      const epoch = selEpoch.current;
      try {
        const { data, error } = await client.rpc("project_status", { p_project_id: projectId });
        if (
          !mounted.current ||
          id !== statusReq.current ||
          epoch !== selEpoch.current ||
          selectedRef.current !== projectId
        )
          return;
        if (error) {
          setStatusError(formatError(error));
          return;
        }
        const parsed = parseProjectStatus(data);
        if (
          !mounted.current ||
          id !== statusReq.current ||
          epoch !== selEpoch.current ||
          selectedRef.current !== projectId
        )
          return;
        if (!parsed || parsed.project_id !== projectId) {
          setStatusError("The project service returned an unexpected response.");
          return;
        }
        setStatus(parsed);
        setStatusError(null);
      } catch {
        if (
          !mounted.current ||
          id !== statusReq.current ||
          epoch !== selEpoch.current ||
          selectedRef.current !== projectId
        )
          return;
        setStatusError(formatError(null));
      }
    },
    [client],
  );

  useEffect(() => {
    if (!selectedId) return;
    void loadStatus(selectedId);
    const t = setInterval(() => void loadStatus(selectedId), STATUS_POLL_MS);
    return () => clearInterval(t);
  }, [selectedId, loadStatus]);

  useEffect(() => {
    // clear prompt when selection disappears
    if (!selectedId) {
      setCode(null);
      setStatus(null);
      setStatusError(null);
    }
  }, [selectedId]);

  const expired = code ? isExpired(code.expires_at, now) : false;

  const instruction = useMemo(() => {
    if (!code || !selectedId || expired) return null;
    if (packageProblem || serviceProblem) return null;
    try {
      return buildProjectInstruction({
        packageUrl: PACKAGE_URL,
        projectId: selectedId,
        setupCode: code.code,
        serviceUrl: SERVICE_URL,
        publishableKey: SERVICE_KEY,
        defaultServiceUrl: DEFAULT_SERVICE_URL,
        defaultPublishableKey: DEFAULT_SERVICE_KEY,
      });
    } catch {
      return null;
    }
  }, [code, selectedId, expired, packageProblem, serviceProblem]);

  const flushCommand = useMemo(() => {
    if (packageProblem) return null;
    try {
      return buildProjectCommand(PACKAGE_URL, "project flush .");
    } catch {
      return null;
    }
  }, [packageProblem]);
  const watchCommand = useMemo(() => {
    if (packageProblem) return null;
    try {
      return buildProjectCommand(PACKAGE_URL, "project watch .");
    } catch {
      return null;
    }
  }, [packageProblem]);

  const createProject = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    if (!accepted) {
      setActionError("Confirm the storage disclosure before creating a project.");
      return;
    }
    const epoch = selEpoch.current;
    setBusy("create");
    setActionError(null);
    try {
      const { data, error } = await client.rpc("project_create", {
        p_name: trimmed,
        p_consent: PROJECT_CONSENT,
      });
      if (!mounted.current || epoch !== selEpoch.current) return;
      if (error) {
        setActionError(formatError(error));
        return;
      }
      const row = parseCreatedProject(Array.isArray(data) ? data[0] : data);
      if (!row) {
        setActionError("The project service returned an unexpected response.");
        return;
      }
      setName("");
      await loadProjects();
      if (!mounted.current || epoch !== selEpoch.current) return;
      select(row.project_id);
    } catch {
      if (!mounted.current || epoch !== selEpoch.current) return;
      setActionError(formatError(null));
    } finally {
      if (mounted.current && epoch === selEpoch.current) setBusy(null);
    }
  };

  const mintCode = async () => {
    const projectId = selectedRef.current;
    if (!projectId || busy) return;
    if (!accepted) {
      setActionError("Confirm the storage disclosure before minting a setup code.");
      return;
    }
    if (packageProblem) {
      setActionError(packageProblem);
      return;
    }
    if (serviceProblem) {
      setActionError(serviceProblem);
      return;
    }
    const epoch = selEpoch.current;
    setBusy("mint");
    setActionError(null);
    try {
      const { data, error } = await client.rpc("project_setup_start", {
        p_project_id: projectId,
        p_consent: PROJECT_CONSENT,
      });
      if (!mounted.current || epoch !== selEpoch.current || selectedRef.current !== projectId)
        return;
      if (error) {
        setActionError(formatError(error));
        return;
      }
      const parsed = parseSetupCode(data);
      if (!parsed) {
        setActionError("The project service returned an unexpected response.");
        return;
      }
      setCode(parsed);
      setNow(Date.now());
    } catch {
      if (!mounted.current || epoch !== selEpoch.current || selectedRef.current !== projectId)
        return;
      setActionError(formatError(null));
    } finally {
      if (mounted.current && epoch === selEpoch.current && selectedRef.current === projectId)
        setBusy(null);
    }
  };

  const cancelCodes = async () => {
    const projectId = selectedRef.current;
    if (!projectId || busy) return;
    const epoch = selEpoch.current;
    setBusy("cancel");
    setActionError(null);
    try {
      const { error } = await client.rpc("project_setup_cancel", { p_project_id: projectId });
      if (!mounted.current || epoch !== selEpoch.current || selectedRef.current !== projectId)
        return;
      if (error) {
        setActionError(formatError(error));
        return;
      }
      setCode(null);
    } catch {
      if (!mounted.current || epoch !== selEpoch.current || selectedRef.current !== projectId)
        return;
      setActionError(formatError(null));
    } finally {
      if (mounted.current && epoch === selEpoch.current && selectedRef.current === projectId)
        setBusy(null);
    }
  };

  const revoke = async (sourceId: string) => {
    const projectId = selectedRef.current;
    if (!projectId || busy) return;
    const epoch = selEpoch.current;
    setBusy(`revoke:${sourceId}`);
    setActionError(null);
    try {
      const { data, error } = await client.rpc("project_source_revoke", {
        p_project_id: projectId,
        p_source_id: sourceId,
      });
      if (!mounted.current || epoch !== selEpoch.current || selectedRef.current !== projectId)
        return;
      if (error) {
        setActionError(formatError(error));
        return;
      }
      if (data !== true && data !== false) {
        setActionError("The project service returned an unexpected response.");
        return;
      }
      setCode(null); // a revoked source may have used a visible code; clear stale prompt
      await loadStatus(projectId);
      if (!mounted.current || epoch !== selEpoch.current || selectedRef.current !== projectId)
        return;
      await loadProjects();
    } catch {
      if (!mounted.current || epoch !== selEpoch.current || selectedRef.current !== projectId)
        return;
      setActionError(formatError(null));
    } finally {
      if (mounted.current && epoch === selEpoch.current && selectedRef.current === projectId)
        setBusy(null);
    }
  };

  const projectList = (
    <div className="class-project-list">
      {loading && !projects && <p className="faint">Loading projects…</p>}
      {!loading && projects?.length === 0 && <p className="faint">No projects yet.</p>}
      {projects?.map((p) => (
        <button
          key={p.project_id}
          type="button"
          className={`class-project-item${p.project_id === selectedId ? " on" : ""}`}
          onClick={() => select(p.project_id)}
          aria-pressed={p.project_id === selectedId}
        >
          <span className="class-project-name">{p.name}</span>
          <span className="faint">
            {p.active_source_count} active {p.active_source_count === 1 ? "source" : "sources"}
          </span>
        </button>
      ))}
    </div>
  );

  const content = (
    <section
      className={`class-projects class-workspace${onSignOut ? " hosted-board" : ""}`}
      aria-labelledby="projects-h"
    >
      <BoardHeader
        context={
          <>
            <h2 id="projects-h">{selected?.name ?? "Your projects"}</h2>
            <span className="board-scope">Stored project evidence</span>
          </>
        }
      >
        <nav
          className={onSignOut ? "class-workspace-nav lenses" : "class-workspace-nav"}
          aria-label="Project workspace"
        >
          <button
            type="button"
            className="btn"
            disabled={!!busy}
            aria-pressed={view === "activity"}
            onClick={() => changeView("activity")}
          >
            Activity
          </button>
          <button
            type="button"
            className="btn"
            disabled={!!busy}
            aria-pressed={view === "code"}
            onClick={() => changeView("code")}
          >
            Code
          </button>
          <button
            type="button"
            className="btn"
            disabled={!!busy}
            aria-pressed={view === "infra"}
            onClick={() => changeView("infra")}
          >
            Infrastructure
          </button>
          <button
            type="button"
            className="btn"
            disabled={!!busy}
            aria-pressed={view === "settings"}
            onClick={() => changeView("settings")}
          >
            Project settings
          </button>
          <button
            type="button"
            className="btn"
            disabled={!!busy}
            aria-pressed={view === "git"}
            onClick={() => changeView("git")}
          >
            Git
          </button>
        </nav>
      </BoardHeader>
      {view === "git" && (
        <div className="state empty">
          <h3>Git history is not available here yet</h3>
          <p>
            Hosted Quoli currently shows recorded agent work and explicitly published source files.
            Branches, commits and diffs have not been synchronized.
          </p>
        </div>
      )}
      <div hidden={view !== "settings"}>
        <h3>Connect a project</h3>
        <div className="class-disclosure" role="note">
          <p className="class-disclosure-title">Before you connect</p>
          <p className="faint">
            Connecting a project authorizes ongoing cloud storage of that project's supported
            evidence and context on the selected Quoli service: agent activity, source/code context,
            Git context and infrastructure context. Existing local history is not automatically
            imported. The setup code is a short-lived secret; shell history may retain commands you
            run.
          </p>
          <label className="class-check">
            <input
              type="checkbox"
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
            />
            <span>I understand and want to connect this project to the selected service.</span>
          </label>
        </div>

        {packageProblem && (
          <p className="form-error" role="status">
            Setup code minting is unavailable: {packageProblem}
          </p>
        )}
        {serviceProblem && (
          <p className="form-error" role="status">
            Project service configuration is invalid: {serviceProblem}
          </p>
        )}

        <div className="class-project-create">
          <label className="field">
            <span className="field-label">New project name</span>
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
              placeholder="my-service"
            />
          </label>
          <button
            type="button"
            className="btn primary"
            disabled={!accepted || !name.trim() || busy === "create"}
            onClick={() => void createProject()}
          >
            {busy === "create" ? "Creating…" : "Create project"}
          </button>
        </div>
      </div>
      {actionError && (
        <p className="form-error" role="alert">
          {actionError}
        </p>
      )}
      {listError && (
        <div className="class-inline-error" role="alert">
          <p className="form-error">{listError}</p>
          <button type="button" className="btn" onClick={() => void loadProjects()}>
            Retry
          </button>
        </div>
      )}

      <div className="class-project-layout">
        {!onSignOut && projectList}

        <div className="class-project-detail">
          {!selectedId && (
            <p className="faint">
              {view === "settings"
                ? "Choose an existing project, or enter a name above to create one."
                : "Choose a project to review its recorded work, or open Project settings to connect a new project."}
            </p>
          )}
          {selectedId && !selected && !loading && (
            <p className="form-error" role="alert">
              This project is unavailable or you do not have access.
            </p>
          )}
          {selected && (
            <>
              <div hidden={view !== "settings"}>
                <div className="class-project-detail-head">
                  <div>
                    <p className="class-project-detail-name">{selected.name}</p>
                    <p className="faint">
                      Stable link: <code>{projectPath(selected.project_id)}</code>{" "}
                      <CopyButton
                        text={new URL(projectPath(selected.project_id), location.origin).toString()}
                      />
                    </p>
                  </div>
                </div>

                <div className="class-project-actions">
                  <button
                    type="button"
                    className="btn primary"
                    disabled={!accepted || !!packageProblem || !!serviceProblem || busy === "mint"}
                    onClick={() => void mintCode()}
                  >
                    {busy === "mint" ? "Minting code…" : "Generate setup code"}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={!selectedId || busy === "cancel"}
                    onClick={() => void cancelCodes()}
                  >
                    {busy === "cancel" ? "Cancelling…" : "Cancel pending codes"}
                  </button>
                </div>
                <p className="faint">
                  Cancel pending codes revokes all unexpired setup codes for this project, including
                  codes minted in another browser.
                </p>

                {code && (
                  <div className="class-codebox">
                    <div className="class-codebox-row">
                      <div>
                        <p className="field-label">Setup code</p>
                        <code className="class-pair">{code.code}</code>
                      </div>
                      <div className="class-codebox-meta">
                        <span className={expired ? "form-error" : "faint"}>
                          {expiryLabel(code.expires_at, now)}
                        </span>
                        <CopyButton text={code.code} disabled={expired} />
                      </div>
                    </div>
                    {expired && (
                      <p className="form-error" role="alert">
                        This setup code expired. Generate a new code.
                      </p>
                    )}
                  </div>
                )}

                {instruction && code && !expired && (
                  <div className="class-instruction">
                    <p className="field-label">Instruction for your coding agent</p>
                    <p className="faint">
                      Give this to the agent in the Git checkout you want to connect (POSIX
                      sh/bash/zsh). It saves a project grant and enables new supported Claude Code
                      activity capture and cloud delivery for this checkout. Existing history is not
                      imported.
                    </p>
                    {flushCommand && watchCommand && (
                      <p className="faint">
                        After setup: run <code>{flushCommand}</code> to retry delivery now. Run{" "}
                        <code>{watchCommand}</code> in a separate terminal to keep idle retries
                        running. No source bytes or project context are published automatically.
                      </p>
                    )}
                    <pre className="class-command class-command-block">
                      <code>{instruction}</code>
                    </pre>
                    <div className="field-row">
                      <CopyButton text={instruction} />
                      <span className="faint">
                        If copy fails, select and copy the command manually.
                      </span>
                    </div>
                  </div>
                )}

                {code && !instruction && !expired && (packageProblem || serviceProblem) && (
                  <p className="form-error" role="status">
                    The instruction is hidden because the package/service configuration is not valid
                    for a real setup.
                  </p>
                )}

                <div className="class-sources">
                  <div className="class-head">
                    <h3 className="class-subhead">Sources</h3>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void loadStatus(selected.project_id)}
                    >
                      Refresh
                    </button>
                  </div>
                  {statusError && (
                    <p className="form-error" role="alert">
                      {statusError}
                    </p>
                  )}
                  {!status && !statusError && <p className="faint">Loading status…</p>}
                  {status && status.sources.length === 0 && (
                    <p className="faint">
                      No source has connected yet. After the agent runs the instruction, a connected
                      source grant will appear here. Hook installation, real capture, indexing and
                      ready state are not proven by this preview.
                    </p>
                  )}
                  {status && status.sources.length > 0 && (
                    <ul className="class-source-list">
                      {status.sources.map((s) => (
                        <li key={s.source_id} className="class-source-row">
                          <div>
                            <p className="class-source-state">
                              <span
                                className={`class-pill ${s.state === "connected" ? "ok" : "muted"}`}
                              >
                                {s.state === "connected" ? "Grant connected" : "Revoked"}
                              </span>
                              <span className="faint">created {ago(s.created_at)}</span>
                            </p>
                            <p className="faint">
                              {s.state === "connected"
                                ? "A project grant was exchanged. Capture and evidence delivery are not confirmed by this status."
                                : `Revoked ${s.revoked_at ? ago(s.revoked_at) : ""}.`}
                              {s.last_seen_at
                                ? ` Last seen ${ago(s.last_seen_at)}.`
                                : " No evidence received yet."}
                            </p>
                          </div>
                          {s.state === "connected" && (
                            <button
                              type="button"
                              className="btn"
                              disabled={!!busy}
                              onClick={() => void revoke(s.source_id)}
                            >
                              {busy === `revoke:${s.source_id}` ? "Revoking…" : "Revoke"}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
              <div hidden={view !== "activity"}>
                <HostedSessions
                  key={`${userId}:${selected.project_id}`}
                  client={client}
                  projectId={selected.project_id}
                />
              </div>
              <div hidden={view !== "code"}>
                <HostedCode
                  key={`${userId}:${selected.project_id}`}
                  client={client}
                  projectId={selected.project_id}
                  userId={userId}
                  active={view === "code"}
                  sources={status?.project_id === selected.project_id ? status.sources : null}
                  sourcesError={statusError}
                  sourcesLoading={!statusError && status?.project_id !== selected.project_id}
                  onRefreshSources={() => void loadStatus(selected.project_id)}
                />
              </div>
              <div hidden={view !== "infra"}>
                <HostedInfra
                  key={`${userId}:${selected.project_id}`}
                  client={client}
                  projectId={selected.project_id}
                  userId={userId}
                  active={view === "infra"}
                  sources={status?.project_id === selected.project_id ? status.sources : null}
                  sourcesError={statusError}
                  sourcesLoading={!statusError && status?.project_id !== selected.project_id}
                  onRefreshSources={() => void loadStatus(selected.project_id)}
                  onOpenConfig={openConfigFromInfra}
                />
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
  if (!onSignOut) return content;
  return (
    <WorkspaceShell
      nav={
        <WorkspaceNav
          top={
            <a className="nav-brand" href="/app/" aria-label="Quoli home">
              <Mark small />
              <span className="nav-wordmark">Quoli</span>
            </a>
          }
        >
          <div className="nav-section">
            <span className="nav-heading">Projects</span>
          </div>
          {projectList}
          <div className="nav-bottom">
            <span className="nav-account">{accountLabel}</span>
            <a
              className="nav-item"
              href="?view=settings"
              aria-disabled={!!busy}
              onClick={(event) => {
                event.preventDefault();
                changeView("settings");
              }}
            >
              {Icon.settings}
              <span className="nav-label">Project settings</span>
            </a>
            <button type="button" className="nav-item" onClick={onSignOut}>
              <span className="nav-label">Sign out</span>
            </button>
          </div>
        </WorkspaceNav>
      }
    >
      {content}
    </WorkspaceShell>
  );
}
