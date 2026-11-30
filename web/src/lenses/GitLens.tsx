import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Branch, Commit, GitState, Remote, SessionSummary } from "../../../shared/model.ts";
import { onRoveKey } from "../a11y.ts";
import { api, useData } from "../api.ts";
import { ErrorState, Loading } from "../components/ui.tsx";
import { ago, plural } from "../format.ts";
import { navigate, paths } from "../router.ts";
import { isSelected, type LensContext } from "../state.ts";
import "./git/git.css";
import { assignLanes, type LaneRow, reachable } from "./git/lanes.ts";
import { mergeRefs, refTitle } from "./git/refs.ts";
import { commitRowTop, recordedSessionCommits } from "./git/session.ts";

const ROW = 28;
const OVERSCAN = 12;
const PAGE = 200;
export const LANE_COLORS = [
  "var(--text)",
  "var(--edit)",
  "var(--read)",
  "var(--ok)",
  "var(--agent)",
  "var(--search)",
  "var(--web)",
];

const hasBranches = (g: GitState | null) => (g?.branches.length ?? 0) > 0;

export function GitLens(ctx: LensContext) {
  const { git: base, sessions, session, selection, select, openSession, root } = ctx;

  const [limit, setLimit] = useState(PAGE);
  const [ext, setExt] = useState<GitState | null>(null);
  const [loading, setLoading] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `base` identity signals a refresh
  useEffect(() => {
    if (!root || limit <= PAGE) return setExt(null);
    let live = true;
    setLoading(true);
    api
      .git(root, limit)
      .then((g) => live && setExt(g))
      .catch(() => {})
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [root, limit, base]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the project changes
  useEffect(() => setLimit(PAGE), [root]);
  const git = limit > PAGE && ext ? ext : base;

  const layout = useMemo(() => assignLanes(git?.commits ?? [], LANE_COLORS.length), [git?.commits]);
  const titles = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const onBranch = useMemo(() => {
    const head = git?.branches.find((b) => b.name === session?.branch)?.head;
    return git && head ? reachable(git.commits, head) : null;
  }, [git, session?.branch]);
  const branchColor = useMemo(() => {
    const m = new Map<string, number>();
    git?.commits.forEach((c, i) => {
      m.set(c.sha, layout.rows[i]?.color ?? 0);
    });
    return m;
  }, [git?.commits, layout]);
  const sessionCommits = useMemo(
    () => recordedSessionCommits(git, session?.id ?? null),
    [git, session?.id],
  );

  const scroller = useRef<HTMLDivElement>(null);
  const ready = hasBranches(git);
  const [view, setView] = useState({ top: 0, height: 800 });
  // biome-ignore lint/correctness/useExhaustiveDependencies: the scroller mounts once `ready`
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () =>
      setView((v) =>
        v.top === el.scrollTop && v.height === el.clientHeight
          ? v
          : { top: el.scrollTop, height: el.clientHeight },
      );
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ready]);
  useEffect(() => {
    if (selection?.kind !== "commit" || !git) return;
    const top = commitRowTop(git.commits, selection.id, git.changed > 0 ? 1 : 0, ROW);
    const el = scroller.current;
    if (top === null || !el) return;
    if (top < el.scrollTop || top + ROW > el.scrollTop + el.clientHeight) {
      el.scrollTo({ top: Math.max(0, top - ROW * 2), behavior: "auto" });
    }
  }, [selection, git]);

  const selectedCommit = selection?.kind === "commit" ? selection.id : null;
  const selectedBranch = selection?.kind === "branch" ? selection.id : null;

  if (!git?.branches.length) {
    return (
      <div className="git-lens git-v2">
        <p className="git-empty">
          {git
            ? "No Git history yet. When this repository has commits, the branch graph will appear here."
            : "Reading Git history…"}
        </p>
      </div>
    );
  }

  const current = git.branches.find((b) => b.current);
  const remoteNames = git.remotes.map((r) => r.name);
  const lead = git.changed > 0 ? 1 : 0;
  const total = git.commits.length + lead;
  const first = Math.max(0, Math.floor(view.top / ROW) - OVERSCAN);
  const last = Math.min(total, Math.ceil((view.top + view.height) / ROW) + OVERSCAN);
  const width = layout.width;
  const step = Math.max(6, Math.min(14, 150 / width));
  const gutter = Math.max(1, width) * step + 10;

  const rows = [];
  for (let i = first; i < last; i++) {
    if (i < lead) {
      rows.push(
        <div
          key="worktree"
          className="g-row worktree"
          style={{ top: i * ROW }}
          title={`${plural(git.changed, "uncommitted file")}${current ? ` on ${current.name}` : ""}`}
        >
          <svg className="g-lanes" width={gutter} height={ROW} aria-hidden="true">
            <title>Uncommitted changes</title>
            <circle cx={5 + step / 2} cy={ROW / 2} r={4} className="g-dot dashed" />
          </svg>
          <span className="g-subject">Uncommitted changes · {plural(git.changed, "file")}</span>
          {current && <span className="g-ref head">{current.name}</span>}
        </div>,
      );
      continue;
    }
    const c = git.commits[i - lead];
    const lane = layout.rows[i - lead];
    rows.push(
      <CommitRow
        key={c.sha}
        top={i * ROW}
        commit={c}
        lane={lane}
        step={step}
        gutter={gutter}
        selected={isSelected(selection, "commit", c.sha)}
        dim={onBranch ? !onBranch.has(c.sha) : false}
        hot={onBranch ? onBranch.has(c.sha) : false}
        titles={titles}
        tabStop={i === Math.max(first, lead)}
        activeId={session?.id}
        remotes={remoteNames}
        currentBranch={current?.name ?? null}
        onSelect={() => select({ kind: "commit", id: c.sha })}
        openSession={openSession}
      />,
    );
  }

  return (
    <div className="git-lens git-v2">
      <RepoHeader root={root} remotes={git.remotes} lastFetch={git.lastFetch} />
      <GitEntry
        session={session}
        git={git}
        sessionCommits={sessionCommits}
        selection={selection}
        select={select}
      />
      <BranchList
        hasRemote={git.remotes.length > 0}
        branches={git.branches}
        sessions={sessions}
        selection={selection}
        colors={branchColor}
        activeBranch={session?.branch ?? null}
        onSelect={(name) => select({ kind: "branch", id: name })}
      />
      <div className="g-layout">
        <div className="g-history-pane">
          <div className="g-history-head">
            <h3>History</h3>
            <p>
              {plural(git.commits.length, "commit")} loaded{git.hasMore ? " · more available" : ""}
            </p>
          </div>
          <div
            className="g-scroll"
            ref={scroller}
            onScroll={(e) =>
              setView({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })
            }
          >
            <div className="g-body" style={{ height: total * ROW + 110 }}>
              {rows}
              <div className="g-more" style={{ top: total * ROW + 8 }}>
                {git.hasMore ? (
                  <button
                    type="button"
                    className="g-more-btn"
                    disabled={loading}
                    onClick={() => setLimit((l) => l + PAGE)}
                  >
                    {loading ? "Loading…" : `Load more (showing ${git.commits.length})`}
                  </button>
                ) : (
                  <span className="g-end">
                    Full history · {plural(git.commits.length, "commit")}
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="legend g-legend">
            <span className="g-lg">
              <svg width="10" height="10" aria-hidden="true">
                <circle cx="5" cy="5" r="4" fill="var(--muted)" />
              </svg>
              commit
            </span>
            <span className="g-lg">
              <svg width="10" height="10" aria-hidden="true">
                <circle cx="5" cy="5" r="3.5" fill="none" stroke="var(--muted)" strokeWidth="2" />
              </svg>
              merge
            </span>
            <span className="g-ref local">{git.remotes.length ? "local branch" : "branch"}</span>
            {git.remotes.length > 0 && (
              <>
                <span className="g-ref synced">
                  pushed
                  <PushedIcon />
                </span>
                <span className="g-ref remote">{git.remotes[0]?.name}/… remote only</span>
              </>
            )}
            <span className="g-session">commit made by a session</span>
          </div>
        </div>
        <aside className="g-detail-pane" aria-label="Selected details">
          {selectedCommit ? (
            <CommitDetailPane
              key={`${root}:${selectedCommit}`}
              root={root}
              sha={selectedCommit}
              git={git}
              sessions={sessions}
              projectId={ctx.projectId}
              sessionId={session?.id ?? null}
              openSession={openSession}
            />
          ) : selectedBranch ? (
            <BranchDetailPane
              branch={git.branches.find((b) => b.name === selectedBranch) ?? null}
              sessions={sessions}
              activeBranch={session?.branch ?? null}
            />
          ) : (
            <div className="g-detail-empty">
              <h3>Select a commit or branch</h3>
              <p>
                Pick a commit to see its files and recorded session links. Recorded session context
                stays separate from current repository state.
              </p>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

function CommitDetailPane({
  root,
  sha,
  git,
  sessions,
  projectId,
  sessionId,
  openSession,
}: {
  root: string | null;
  sha: string;
  git: GitState;
  sessions: SessionSummary[];
  projectId: string;
  sessionId: string | null;
  openSession: (id: string) => void;
}) {
  const commit = git.commits.find((c) => c.sha === sha) ?? null;
  const [detail, retry, error] = useData(root && `commit:${root}:${sha}`, () =>
    api.commit(root as string, sha),
  );

  if (!commit) {
    return (
      <div className="g-detail-empty">
        <h3>Commit not in loaded history</h3>
        <p>Load more history to inspect older commits.</p>
      </div>
    );
  }

  const linked = (commit.sessions ?? [])
    .map((id) => sessions.find((s) => s.id === id))
    .filter((s): s is SessionSummary => !!s);

  return (
    <div className="g-detail">
      <h3 className="g-detail-subject">{commit.subject}</h3>
      <p className="g-detail-meta mono">
        {commit.sha} · {commit.author} · {ago(commit.at)}
      </p>
      <dl className="g-detail-facts">
        <div>
          <dt>Recorded session</dt>
          <dd>
            {linked.length ? (
              <div className="g-detail-links">
                {linked.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="btn sm"
                    onClick={() => openSession(s.id)}
                  >
                    {s.title}
                  </button>
                ))}
              </div>
            ) : (
              "No recorded session in loaded data"
            )}
          </dd>
        </div>
        <div>
          <dt>Refs</dt>
          <dd>
            {commit.refs.length ? <span className="mono">{commit.refs.join(", ")}</span> : "None"}
          </dd>
        </div>
      </dl>
      <div className="g-detail-files">
        <h4>Files</h4>
        <p className="g-muted">Files in this commit. Open a file to read its current source.</p>
        {!detail && !error && <Loading label="Loading commit details…" />}
        {error && <ErrorState title="Could not load this commit" message={error} retry={retry} />}
        {detail?.files.length ? (
          <ul className="commit-files">
            {detail.files.map((f) => (
              <li key={f.path}>
                <button
                  type="button"
                  className="g-file-link mono"
                  onClick={() =>
                    navigate(
                      paths.board(projectId, sessionId, {
                        lens: "map",
                        selection: { kind: "file", id: f.path },
                      }),
                    )
                  }
                >
                  {f.path}
                </button>
                <span className="cf-n mono">
                  {f.added === null ? (
                    "binary"
                  ) : (
                    <>
                      <span className="add">+{f.added}</span>{" "}
                      <span className="del">-{f.removed}</span>
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        ) : detail && !error ? (
          <p className="g-muted">No file details available.</p>
        ) : null}
      </div>
    </div>
  );
}

function BranchDetailPane({
  branch,
  sessions,
  activeBranch,
}: {
  branch: Branch | null;
  sessions: SessionSummary[];
  activeBranch: string | null;
}) {
  if (!branch) {
    return (
      <div className="g-detail-empty">
        <h3>Branch not found</h3>
      </div>
    );
  }
  const related = sessions.filter((s) => s.branch === branch.name).slice(0, 8);
  return (
    <div className="g-detail">
      <h3 className="g-detail-subject mono">{branch.name}</h3>
      <dl className="g-detail-facts">
        <div>
          <dt>State</dt>
          <dd>{branch.current ? "Checked out now" : "Not checked out"}</dd>
        </div>
        <div>
          <dt>Upstream</dt>
          <dd>
            {branch.upstream ? <span className="mono">{branch.upstream}</span> : "No upstream"}
          </dd>
        </div>
        <div>
          <dt>Ahead / behind</dt>
          <dd>
            {branch.ahead} ahead · {branch.behind} behind
          </dd>
        </div>
        <div>
          <dt>Last commit</dt>
          <dd>{ago(branch.lastCommitAt)}</dd>
        </div>
        <div>
          <dt>Recorded sessions</dt>
          <dd>
            {related.length ? related.map((s) => s.title).join(" · ") : "None in loaded sessions"}
          </dd>
        </div>
        {activeBranch && (
          <div>
            <dt>Selected session branch</dt>
            <dd className="mono">{activeBranch}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function GitEntry(p: {
  session: LensContext["session"];
  git: GitState;
  sessionCommits: Commit[];
  selection: LensContext["selection"];
  select: LensContext["select"];
}) {
  const { session, git, sessionCommits } = p;
  const current = git.branches.find((b) => b.current);
  if (!session) {
    return (
      <section className="g-entry g-entry-compact" aria-label="Git context">
        <p className="g-entry-line">
          <span className="g-kicker">Project Git</span> Repository history from local Git. Select a
          session to see its recorded branch and recorded commits.
        </p>
      </section>
    );
  }

  const branch = session.branch;
  const branchKnown = branch ? git.branches.some((b) => b.name === branch) : false;
  const sameAsHead = branch != null && current?.name === branch;
  const branchFact = !branch
    ? "No branch was recorded for this session."
    : branchKnown
      ? sameAsHead
        ? "This branch is also checked out in the repository now."
        : "Recorded when the session started. The repository may be checked out elsewhere now."
      : "Recorded when the session started. It is not in the current local branch list.";
  const commitFact =
    sessionCommits.length > 0
      ? `Based on recorded git commit command output in loaded history.${git.hasMore ? " Load more history if an older commit is missing." : ""}`
      : `No commits were recorded as created by this session in loaded history.${git.hasMore ? " Load more history to check older commits." : ""}`;
  return (
    <section className="g-entry g-entry-compact" aria-label="Session Git context">
      <div className="g-entry-summary">
        <p className="g-entry-line">
          <span className="g-kicker">Session Git</span>
          <span>
            Recorded branch <span className="mono">{branch ?? "none"}</span>
          </span>
          <span className="g-entry-sep" aria-hidden="true">
            ·
          </span>
          <span>
            Repository now <span className="mono">{current?.name ?? "no branch checked out"}</span>
          </span>
          <span className="g-entry-sep" aria-hidden="true">
            ·
          </span>
          <span>{plural(sessionCommits.length, "recorded commit")} in loaded history</span>
        </p>
        {branchKnown && branch && (
          <button
            type="button"
            className="g-entry-action"
            onClick={() => p.select({ kind: "branch", id: branch })}
          >
            Show branch in graph
          </button>
        )}
      </div>
      <details className="g-entry-details">
        <summary className="g-entry-more">Session Git details</summary>
        <div className="g-entry-detail-body">
          <p className="g-card-copy">
            <span className="g-card-label">Recorded session branch</span> {branchFact}
          </p>
          <p className="g-card-copy">
            <span className="g-card-label">Repository now</span> Current local working-tree state:{" "}
            {plural(git.changed, "uncommitted file")}. Repository state is separate from session
            evidence.
          </p>
          <p className="g-card-copy">
            <span className="g-card-label">Recorded commits</span> {commitFact}
          </p>
          {sessionCommits.length > 0 && (
            <ul className="g-entry-commits">
              {sessionCommits.map((c) => (
                <li key={c.sha}>
                  <button
                    type="button"
                    className={`g-entry-commit ${isSelected(p.selection, "commit", c.sha) ? "selected" : ""}`}
                    onClick={() => p.select({ kind: "commit", id: c.sha })}
                    title={`${c.sha} ${c.subject}`}
                  >
                    <span className="mono g-entry-sha">{c.sha}</span>
                    <span className="g-entry-subject">{c.subject}</span>
                    <span className="g-entry-meta faint">{ago(c.at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </details>
    </section>
  );
}

function RepoHeader({
  root,
  remotes,
  lastFetch,
}: {
  root: string | null;
  remotes: Remote[];
  lastFetch: string | null;
}) {
  const name = root?.split("/").filter(Boolean).at(-1) ?? "repository";
  return (
    <div className="g-header">
      <span className="g-where" title={root ?? ""}>
        <b>Local Git</b>
        <span className="mono">{name}</span>
      </span>
      {remotes.length === 0 ? (
        <span className="faint">No remote configured</span>
      ) : (
        remotes.map((r) => (
          <span key={r.name} className="g-remote">
            <span className="mono faint">{r.name}</span>
            {r.web ? (
              <a href={r.web} target="_blank" rel="noreferrer noopener" className="mono">
                {r.display}
              </a>
            ) : (
              <span className="mono">{r.display ?? "local path"}</span>
            )}
          </span>
        ))
      )}
      <span
        className="g-fetch faint"
        title="Quoli reads your repository with git on this machine; it never calls GitHub. Remote branches are what your last git fetch saw."
      >
        {remotes.length > 0
          ? lastFetch
            ? `remote branches as of your last fetch, ${ago(lastFetch)}`
            : "never fetched: remote branches may be missing"
          : "read with git on this machine"}
      </span>
    </div>
  );
}

function PushedIcon() {
  return (
    <svg className="g-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.5 12.5h7a3 3 0 00.4-6 4 4 0 00-7.6-1A3.3 3.3 0 004.5 12.5z" />
      <path d="M6.3 9.2l1.3 1.3 2.4-2.6" />
    </svg>
  );
}

function TagIcon() {
  return (
    <svg className="g-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 3.5v4l6 6 5-5-6-6h-4z" />
      <circle cx="5.3" cy="5.3" r="0.9" />
    </svg>
  );
}

function commitLabel(c: Commit, titles: Map<string, SessionSummary>): string {
  const parts = [`${c.parents.length > 1 ? "Merge commit" : "Commit"} ${c.sha}`, c.subject];
  parts.push(`by ${c.author}, ${ago(c.at)}`);
  if (c.refs.length) parts.push(`refs ${c.refs.join(", ")}`);
  const made = (c.sessions ?? []).map((id) => titles.get(id)?.title ?? id);
  if (made.length) parts.push(`created by session ${made.join(", ")}`);
  return parts.join(", ");
}

function CommitRow(p: {
  top: number;
  commit: Commit;
  lane: LaneRow;
  step: number;
  gutter: number;
  selected: boolean;
  dim: boolean;
  hot: boolean;
  titles: Map<string, SessionSummary>;
  tabStop: boolean;
  activeId: string | undefined;
  remotes: string[];
  currentBranch: string | null;
  onSelect: () => void;
  openSession: (id: string) => void;
}) {
  const { commit: c, lane, step } = p;
  const x = (l: number) => 5 + l * step + step / 2;
  const mid = ROW / 2;
  const col = (n: number) => LANE_COLORS[n % LANE_COLORS.length];
  const merge = c.parents.length > 1;
  const tags = mergeRefs(c.refs, p.remotes, p.currentBranch);
  const refs = tags.slice(0, 3);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a row that holds other buttons, not a form group
    <div
      role="group"
      tabIndex={p.tabStop ? 0 : -1}
      aria-label={commitLabel(c, p.titles)}
      aria-current={p.selected ? "true" : undefined}
      className={`rove g-row ${p.selected ? "selected" : ""} ${p.hot ? "hot" : ""} ${p.dim ? "dim" : ""}`}
      style={{ top: p.top }}
      onClick={p.onSelect}
      onKeyDown={onRoveKey}
    >
      <svg className="g-lanes" width={p.gutter} height={ROW} aria-hidden="true">
        <title>{`${c.sha} ${merge ? "merge" : "commit"}`}</title>
        {lane.pass.map((s) => (
          <line
            key={`p${s.lane}`}
            x1={x(s.lane)}
            x2={x(s.lane)}
            y1={0}
            y2={ROW}
            stroke={col(s.color)}
          />
        ))}
        {lane.into.map((s) =>
          s.lane === lane.col ? (
            <line
              key={`i${s.lane}`}
              x1={x(s.lane)}
              x2={x(s.lane)}
              y1={0}
              y2={mid}
              stroke={col(s.color)}
            />
          ) : (
            <path
              key={`i${s.lane}`}
              d={`M${x(s.lane)} 0 C${x(s.lane)} 9 ${x(lane.col)} 5 ${x(lane.col)} ${mid}`}
              stroke={col(s.color)}
              fill="none"
            />
          ),
        )}
        {lane.out.map((s) =>
          s.lane === lane.col ? (
            <line
              key={`o${s.lane}-${s.color}`}
              x1={x(lane.col)}
              x2={x(lane.col)}
              y1={mid}
              y2={ROW}
              stroke={col(s.color)}
            />
          ) : (
            <path
              key={`o${s.lane}-${s.color}`}
              d={`M${x(lane.col)} ${mid} C${x(lane.col)} 19 ${x(s.lane)} 23 ${x(s.lane)} ${ROW}`}
              stroke={col(s.color)}
              fill="none"
            />
          ),
        )}
        <circle
          cx={x(lane.col)}
          cy={mid}
          r={merge ? 3.5 : 4.5}
          fill={merge ? "var(--bg)" : col(lane.color)}
          stroke={col(lane.color)}
          strokeWidth={2}
        />
      </svg>
      <span className="g-sha mono">{c.sha}</span>
      <span className="g-main">
        <span className="g-subject" title={`${c.sha} · ${c.subject}`}>
          {c.subject}
        </span>
        {refs.map((t) => (
          <span
            key={`${t.kind}:${t.name}`}
            className={`g-ref ${t.kind} ${t.current ? "current" : ""}`}
            title={refTitle(t)}
          >
            {t.kind === "tag" && <TagIcon />}
            {t.name}
            {t.kind === "synced" && <PushedIcon />}
          </span>
        ))}
        {tags.length > refs.length && (
          <span className="g-ref more" title={tags.slice(3).map(refTitle).join("\n")}>
            +{tags.length - refs.length}
          </span>
        )}
        {(c.sessions ?? []).map((id) => {
          const s = p.titles.get(id);
          const label = s?.title ?? id;
          return (
            <button
              type="button"
              key={id}
              tabIndex={-1}
              className={`g-session ${id === p.activeId ? "active" : ""}`}
              title={`Session that created this commit: ${label}`}
              onClick={(e) => {
                e.stopPropagation();
                p.openSession(id);
              }}
            >
              {label}
            </button>
          );
        })}
      </span>
      <span className="g-author" title={c.author}>
        {c.author}
      </span>
      <span className="g-time" title={c.at}>
        {ago(c.at)}
      </span>
    </div>
  );
}

function BranchList(p: {
  hasRemote: boolean;
  branches: Branch[];
  sessions: SessionSummary[];
  selection: LensContext["selection"];
  colors: Map<string, number>;
  activeBranch: string | null;
  onSelect: (name: string) => void;
}) {
  const ordered = useMemo(
    () => [...p.branches].sort((a, b) => Number(b.current) - Number(a.current)),
    [p.branches],
  );
  const row = useRef<HTMLDivElement>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);
  const opts = useRef<(HTMLButtonElement | null)[]>([]);
  const [fit, setFit] = useState(ordered.length);
  const [, setWidth] = useState(0);
  const [open, setOpen] = useState(false);
  const listId = useId();

  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const kids = [...el.querySelectorAll<HTMLElement>(".g-branch")];
    const gap = 6;
    const reserve = 104;
    let used = 0;
    let n = 0;
    for (const k of kids) {
      const w = k.offsetWidth + (n ? gap : 0);
      const room = el.clientWidth - (n === kids.length - 1 ? 0 : reserve);
      if (used + w > room) break;
      used += w;
      n++;
    }
    setFit(Math.max(1, n));
  });

  const hidden = ordered.slice(fit);
  const revealed = useRef<string | null>(null);

  useEffect(() => {
    const sel = p.selection;
    if (sel?.kind !== "branch") return;
    if (revealed.current === sel.id) return;
    const idx = ordered.findIndex((b) => b.name === sel.id);
    if (idx >= 0 && idx >= fit) {
      revealed.current = sel.id;
      setOpen(true);
    }
  }, [p.selection, ordered, fit]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: focus the current branch only when the list opens
  useEffect(() => {
    if (!open) {
      revealed.current = null;
      return;
    }
    const sel = ordered.findIndex((b) => isSelected(p.selection, "branch", b.name));
    opts.current[Math.max(0, sel)]?.focus();
    const away = (e: MouseEvent) => {
      if (!(e.target as Element).closest(".g-branches")) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  useEffect(() => {
    if (!hidden.length) setOpen(false);
  }, [hidden.length]);

  const choose = (name: string) => {
    setOpen(false);
    p.onSelect(name);
  };
  const onListKey = (e: React.KeyboardEvent, i: number) => {
    const go = (n: number) => {
      e.preventDefault();
      opts.current[(n + ordered.length) % ordered.length]?.focus();
    };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(ordered.length - 1);
    else if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      setOpen(false);
      moreBtn.current?.focus();
    }
  };

  return (
    <div className="g-branches">
      <div className="g-chips" ref={row}>
        {ordered.map((b, bi) => {
          const ran = p.sessions.filter((s) => s.branch === b.name);
          return (
            <button
              type="button"
              key={b.name}
              inert={bi >= fit}
              className={`g-branch ${bi >= fit ? "off" : ""} ${isSelected(p.selection, "branch", b.name) ? "selected" : ""} ${b.name === p.activeBranch ? "active" : ""}`}
              onClick={() => p.onSelect(b.name)}
              title={`${b.name}${b.upstream ? ` tracks ${b.upstream}${b.ahead ? `, ${b.ahead} not pushed` : ""}${b.behind ? `, ${b.behind} not pulled` : ""}` : ": local only, never pushed"}${ran.length ? `\nSessions: ${ran.map((s) => s.title).join("; ")}` : ""}`}
            >
              <span
                className="swatch"
                style={{
                  background: LANE_COLORS[(p.colors.get(b.head) ?? 0) % LANE_COLORS.length],
                }}
              />
              <span className="g-bname">{b.name}</span>
              {b.current && <span className="g-tag">HEAD</span>}
              {!b.upstream && p.hasRemote && <span className="g-meta">local only</span>}
              {b.ahead > 0 && <span className="g-meta">↑{b.ahead}</span>}
              {b.behind > 0 && <span className="g-meta">↓{b.behind}</span>}
              {ran.length > 0 && (
                <span className="g-meta agent">{plural(ran.length, "session")}</span>
              )}
            </button>
          );
        })}
      </div>
      {hidden.length > 0 && (
        <>
          <button
            type="button"
            ref={moreBtn}
            className="g-branch g-morebtn"
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            onClick={() => setOpen((o) => !o)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setOpen(true);
              }
            }}
          >
            +{hidden.length} more
          </button>
          {open && (
            <div
              id={listId}
              className="g-pop"
              role="listbox"
              aria-label={`All ${p.branches.length} branches`}
            >
              {ordered.map((b, i) => (
                <button
                  type="button"
                  role="option"
                  key={b.name}
                  ref={(el) => {
                    opts.current[i] = el;
                  }}
                  tabIndex={-1}
                  aria-selected={isSelected(p.selection, "branch", b.name)}
                  className={`g-opt ${isSelected(p.selection, "branch", b.name) ? "selected" : ""}`}
                  onClick={() => choose(b.name)}
                  onKeyDown={(e) => onListKey(e, i)}
                >
                  <span
                    className="swatch"
                    style={{
                      background: LANE_COLORS[(p.colors.get(b.head) ?? 0) % LANE_COLORS.length],
                    }}
                  />
                  <span className="g-bname">{b.name}</span>
                  {b.current && <span className="g-tag">HEAD</span>}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
