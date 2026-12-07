import type { SupabaseClient } from "@supabase/supabase-js";
import { useCallback, useEffect, useRef, useState } from "react";
import { ago } from "../format.ts";
import {
  canMarkReviewed,
  canUndoReview,
  parseReviewState,
  type ReviewState,
  reviewChanged,
  reviewDetail,
  reviewStatusLabel,
} from "./hosted-review.ts";
import {
  type EventCursor,
  eventAnchor,
  formatAgent,
  formatError,
  parseSessionEventsPage,
  parseSessionListPage,
  readSessionRef,
  SESSION_EVENT_LIMIT,
  SESSION_LIST_LIMIT,
  type SessionEvent,
  type SessionListCursor,
  type SessionRef,
  type SessionRow,
  sameSession,
  sessionKey,
  shortId,
  summarizeEvent,
  withSessionRef,
} from "./hosted-sessions.ts";

type Props = { client: SupabaseClient; projectId: string };

type ListState = {
  rows: SessionRow[];
  next: SessionListCursor | null;
  cursor: SessionListCursor | null; // cursor used to load this page
  page: number;
};

type EventState = {
  rows: SessionEvent[];
  next: EventCursor | null;
  cursor: EventCursor | null;
  page: number;
};

const EMPTY_LIST: ListState = { rows: [], next: null, cursor: null, page: 0 };
const EMPTY_EVENTS: EventState = { rows: [], next: null, cursor: null, page: 0 };

function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

function cleanSessionUrl() {
  const next = withSessionRef(new URL(location.href), null);
  history.replaceState(null, "", next.pathname + next.search + next.hash);
}

export function HostedSessions({ client, projectId }: Props) {
  const mounted = useMounted();
  const [selected, setSelected] = useState<SessionRef | null>(() => {
    const ref = readSessionRef(location.search);
    if (ref) return ref;
    // invalid partial params -> clean URL
    const sp = new URLSearchParams(location.search);
    if (sp.has("source") || sp.has("agent") || sp.has("session")) cleanSessionUrl();
    return null;
  });
  const selectedRef = useRef<SessionRef | null>(selected);
  selectedRef.current = selected;

  const [list, setList] = useState<ListState>(EMPTY_LIST);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const listReq = useRef(0);
  const listEpoch = useRef(0);
  const listCursorStack = useRef<(SessionListCursor | null)[]>([null]);

  const [events, setEvents] = useState<EventState>(EMPTY_EVENTS);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const eventsReq = useRef(0);
  const eventsEpoch = useRef(0);
  const eventCursorStack = useRef<(EventCursor | null)[]>([null]);

  const [review, setReview] = useState<ReviewState | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewBusy, setReviewBusy] = useState<"finish" | "undo" | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewMsg, setReviewMsg] = useState<string | null>(null);
  const reviewReq = useRef(0);
  const reviewEpoch = useRef(0);
  const reviewOp = useRef(0);
  const reviewRef = useRef<ReviewState | null>(null);

  const listPageIds = useRef<Record<number, string[]>>({});
  const loadList = useCallback(
    async (
      cursor: SessionListCursor | null,
      page: number,
      stack: (SessionListCursor | null)[],
      mode: "refresh" | "next" | "prev" = "refresh",
    ) => {
      const id = ++listReq.current;
      const epoch = listEpoch.current;
      setListLoading(true);
      setListError(null);
      try {
        const { data, error } = await client.rpc("project_list_sessions", {
          p_project_id: projectId,
          p_limit: SESSION_LIST_LIMIT,
          p_cursor: cursor,
        });
        if (!mounted.current || id !== listReq.current || epoch !== listEpoch.current) return;
        if (error) {
          setListError(formatError(error));
          return;
        }
        let seen: Set<string> | undefined;
        if (mode === "next") {
          seen = new Set<string>();
          for (let p = 1; p < page; p++) for (const k of listPageIds.current[p] ?? []) seen.add(k);
        }
        const parsed = parseSessionListPage(data, projectId, { after: cursor, seen });
        if (!mounted.current || id !== listReq.current || epoch !== listEpoch.current) return;
        if (!parsed) {
          setListError("The project service returned an unexpected response.");
          return;
        }
        const ids = parsed.sessions.map((row) => sessionKey(row));
        if (mode === "refresh") {
          listPageIds.current = { 1: ids };
        } else {
          listPageIds.current[page] = ids;
          for (const k of Object.keys(listPageIds.current)) {
            const n = Number(k);
            if (n > page) delete listPageIds.current[n];
          }
        }
        listCursorStack.current = stack;
        setList({ rows: parsed.sessions, next: parsed.next_cursor, cursor, page });
      } catch {
        if (!mounted.current || id !== listReq.current || epoch !== listEpoch.current) return;
        setListError(formatError(null));
      } finally {
        if (mounted.current && id === listReq.current && epoch === listEpoch.current)
          setListLoading(false);
      }
    },
    [client, mounted, projectId],
  );

  const refreshList = useCallback(() => {
    listEpoch.current += 1;
    listCursorStack.current = [null];
    listPageIds.current = {};
    void loadList(null, 1, [null], "refresh");
  }, [loadList]);

  useEffect(() => {
    listEpoch.current += 1;
    listCursorStack.current = [null];
    listPageIds.current = {};
    void loadList(null, 1, [null], "refresh");
  }, [loadList]);

  const eventPageIds = useRef<Record<number, string[]>>({});
  const loadEvents = useCallback(
    async (
      ref: SessionRef,
      cursor: EventCursor | null,
      page: number,
      stack: (EventCursor | null)[],
      mode: "refresh" | "next" | "prev" = "refresh",
    ) => {
      const id = ++eventsReq.current;
      const epoch = eventsEpoch.current;
      setEventsLoading(true);
      setEventsError(null);
      try {
        const { data, error } = await client.rpc("project_read_session_events", {
          p_project_id: projectId,
          p_source_id: ref.source_id,
          p_agent: ref.agent,
          p_session_id: ref.session_id,
          p_limit: SESSION_EVENT_LIMIT,
          p_cursor: cursor,
        });
        if (
          !mounted.current ||
          id !== eventsReq.current ||
          epoch !== eventsEpoch.current ||
          !sameSession(selectedRef.current, ref)
        )
          return;
        if (error) {
          setEventsError(formatError(error));
          return;
        }
        let seen: Set<string> | undefined;
        if (mode === "next") {
          seen = new Set<string>();
          for (let p = 1; p < page; p++) for (const k of eventPageIds.current[p] ?? []) seen.add(k);
        }
        const parsed = parseSessionEventsPage(
          data,
          {
            project_id: projectId,
            source_id: ref.source_id,
            agent: ref.agent,
            session_id: ref.session_id,
          },
          { after: cursor, seen },
        );
        if (
          !mounted.current ||
          id !== eventsReq.current ||
          epoch !== eventsEpoch.current ||
          !sameSession(selectedRef.current, ref)
        )
          return;
        if (!parsed) {
          setEventsError("The project service returned an unexpected response.");
          return;
        }
        const ids = parsed.events.map((row) => eventAnchor(row));
        if (mode === "refresh") {
          eventPageIds.current = { 1: ids };
        } else {
          eventPageIds.current[page] = ids;
          for (const k of Object.keys(eventPageIds.current)) {
            const n = Number(k);
            if (n > page) delete eventPageIds.current[n];
          }
        }
        eventCursorStack.current = stack;
        setEvents({ rows: parsed.events, next: parsed.next_cursor, cursor, page });
      } catch {
        if (
          !mounted.current ||
          id !== eventsReq.current ||
          epoch !== eventsEpoch.current ||
          !sameSession(selectedRef.current, ref)
        )
          return;
        setEventsError(formatError(null));
      } finally {
        if (
          mounted.current &&
          id === eventsReq.current &&
          epoch === eventsEpoch.current &&
          sameSession(selectedRef.current, ref)
        )
          setEventsLoading(false);
      }
    },
    [client, mounted, projectId],
  );

  const clearReview = useCallback(() => {
    reviewEpoch.current += 1;
    reviewReq.current += 1;
    reviewRef.current = null;
    setReview(null);
    setReviewLoading(false);
    setReviewBusy(null);
    setReviewError(null);
    setReviewMsg(null);
  }, []);

  const loadReview = useCallback(
    async (ref: SessionRef, opts?: { silent?: boolean; expect?: ReviewState | null }) => {
      const id = ++reviewReq.current;
      const epoch = reviewEpoch.current;
      if (!opts?.silent) setReviewLoading(true);
      setReviewError(null);
      try {
        const { data, error } = await client.rpc("project_session_review_get", {
          p_project_id: projectId,
          p_source_id: ref.source_id,
          p_agent: ref.agent,
          p_session_id: ref.session_id,
        });
        if (
          !mounted.current ||
          id !== reviewReq.current ||
          epoch !== reviewEpoch.current ||
          !sameSession(selectedRef.current, ref)
        )
          return { ok: false as const, stale: true as const };
        if (error) {
          setReviewError(formatError(error));
          return { ok: false as const, stale: false as const };
        }
        const parsed = parseReviewState(data, {
          project_id: projectId,
          source_id: ref.source_id,
          agent: ref.agent,
          session_id: ref.session_id,
        });
        if (
          !mounted.current ||
          id !== reviewReq.current ||
          epoch !== reviewEpoch.current ||
          !sameSession(selectedRef.current, ref)
        )
          return { ok: false as const, stale: true as const };
        if (!parsed) {
          setReviewError("The project service returned an unexpected response.");
          return { ok: false as const, stale: false as const };
        }
        const prev = opts?.expect ?? null;
        const changed = !!prev && reviewChanged(prev, parsed);
        reviewRef.current = parsed;
        setReview(parsed);
        if (changed) {
          setReviewMsg(
            "Stored evidence or review state changed. Review the updated status before taking action.",
          );
        } else if (opts?.expect !== undefined) {
          // explicit refresh/expect check: clear auto "changed" notice when unchanged
          setReviewMsg((m) =>
            m ===
            "Stored evidence or review state changed. Review the updated status before taking action."
              ? null
              : m,
          );
        }
        return { ok: true as const, stale: false as const, state: parsed, changed };
      } catch {
        if (
          !mounted.current ||
          id !== reviewReq.current ||
          epoch !== reviewEpoch.current ||
          !sameSession(selectedRef.current, ref)
        )
          return { ok: false as const, stale: true as const };
        setReviewError(formatError(null));
        return { ok: false as const, stale: false as const };
      } finally {
        if (
          mounted.current &&
          id === reviewReq.current &&
          epoch === reviewEpoch.current &&
          sameSession(selectedRef.current, ref)
        )
          setReviewLoading(false);
      }
    },
    [client, mounted, projectId],
  );

  const openSession = useCallback(
    (ref: SessionRef, mode: "push" | "replace") => {
      eventsEpoch.current += 1;
      eventCursorStack.current = [null];
      reviewEpoch.current += 1;
      reviewRef.current = null;
      setReview(null);
      setReviewError(null);
      setReviewMsg(null);
      setReviewBusy(null);
      setSelected(ref);
      selectedRef.current = ref;
      setEvents(EMPTY_EVENTS);
      setEventsError(null);
      const next = withSessionRef(new URL(location.href), ref);
      const url = next.pathname + next.search + next.hash;
      if (mode === "replace") history.replaceState(null, "", url);
      else history.pushState(null, "", url);
      eventPageIds.current = {};
      void loadEvents(ref, null, 1, [null], "refresh");
      void loadReview(ref);
    },
    [loadEvents, loadReview],
  );

  const clearSession = useCallback(
    (mode: "push" | "replace") => {
      eventsEpoch.current += 1;
      eventCursorStack.current = [null];
      clearReview();
      setSelected(null);
      selectedRef.current = null;
      setEvents(EMPTY_EVENTS);
      setEventsError(null);
      const next = withSessionRef(new URL(location.href), null);
      const url = next.pathname + next.search + next.hash;
      if (mode === "replace") history.replaceState(null, "", url);
      else history.pushState(null, "", url);
    },
    [clearReview],
  );

  // Restore selected session on back/forward.
  useEffect(() => {
    const onPop = () => {
      const ref = readSessionRef(location.search);
      const sp = new URLSearchParams(location.search);
      const hasSessionParam = sp.has("source") || sp.has("agent") || sp.has("session");
      if (!ref && hasSessionParam) {
        cleanSessionUrl();
      }
      if (sameSession(ref, selectedRef.current)) return;
      eventsEpoch.current += 1;
      eventCursorStack.current = [null];
      eventPageIds.current = {};
      reviewEpoch.current += 1;
      reviewRef.current = null;
      setReview(null);
      setReviewError(null);
      setReviewMsg(null);
      setReviewBusy(null);
      setSelected(ref);
      selectedRef.current = ref;
      setEvents(EMPTY_EVENTS);
      setEventsError(null);
      if (ref) {
        void loadEvents(ref, null, 1, [null], "refresh");
        void loadReview(ref);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [loadEvents, loadReview]);

  // Initial session from URL: load events once.
  const didInit = useRef(false);
  useEffect(() => {
    if (didInit.current) return;
    didInit.current = true;
    const ref = selectedRef.current;
    if (ref) {
      void loadEvents(ref, null, 1, [null]);
      void loadReview(ref);
    }
  }, [loadEvents, loadReview]);

  const refreshEvents = () => {
    const ref = selectedRef.current;
    if (!ref || reviewBusy) return;
    setReviewMsg(null);
    eventsEpoch.current += 1;
    eventCursorStack.current = [null];
    eventPageIds.current = {};
    void loadEvents(ref, null, 1, [null], "refresh");
    void loadReview(ref, { expect: reviewRef.current });
  };

  const isStaleError = (error: unknown): boolean => {
    if (!error || typeof error !== "object") return false;
    const e = error as { code?: unknown; message?: unknown };
    return (
      e.code === "40001" ||
      (typeof e.message === "string" && e.message.toLowerCase().includes("stale"))
    );
  };

  const isReviewCurrent = (ref: SessionRef, epoch: number, op: number) =>
    mounted.current &&
    op === reviewOp.current &&
    epoch === reviewEpoch.current &&
    sameSession(selectedRef.current, ref);

  const refreshReviewBeforeMutation = async (
    ref: SessionRef,
    epoch: number,
    op: number,
  ): Promise<ReviewState | null> => {
    const before = reviewRef.current;
    const res = await loadReview(ref, { expect: before });
    if (!isReviewCurrent(ref, epoch, op) || !res.ok || res.stale) return null;
    if (before && reviewChanged(before, res.state)) {
      setReviewMsg(
        "Stored evidence or review state changed since this status loaded. Review the updated status, then try again.",
      );
      return null;
    }
    return res.state;
  };

  const finishReview = async () => {
    const ref = selectedRef.current;
    if (!ref || reviewBusy) return;
    const epoch = reviewEpoch.current;
    const op = ++reviewOp.current;
    setReviewMsg(null);
    setReviewError(null);
    setReviewBusy("finish");
    try {
      const current = await refreshReviewBeforeMutation(ref, epoch, op);
      if (!current || !isReviewCurrent(ref, epoch, op)) return;
      if (!canMarkReviewed(current)) {
        if (!isReviewCurrent(ref, epoch, op)) return;
        setReviewMsg(
          current.current_event_count === 0
            ? "No stored evidence is recorded for this session yet."
            : "This session is already marked reviewed for the current evidence.",
        );
        return;
      }
      const { data, error } = await client.rpc("project_session_review_finish", {
        p_project_id: projectId,
        p_source_id: ref.source_id,
        p_agent: ref.agent,
        p_session_id: ref.session_id,
        p_expected_state_version: current.state_version,
        p_expected_event_count: current.current_event_count,
        p_expected_max_source_sequence: current.current_max_source_sequence,
      });
      if (!isReviewCurrent(ref, epoch, op)) return;
      if (error) {
        if (isStaleError(error)) {
          await loadReview(ref, { expect: current });
          if (!isReviewCurrent(ref, epoch, op)) return;
          setReviewError(
            "Review state changed before this action was saved. Refreshing status; review it, then try again.",
          );
        } else {
          setReviewError(formatError(error));
        }
        return;
      }
      const parsed = parseReviewState(data, {
        project_id: projectId,
        source_id: ref.source_id,
        agent: ref.agent,
        session_id: ref.session_id,
      });
      if (!isReviewCurrent(ref, epoch, op)) return;
      if (!parsed) {
        setReviewError("The project service returned an unexpected response.");
        return;
      }
      reviewRef.current = parsed;
      setReview(parsed);
      setReviewMsg("Marked reviewed for this stored evidence revision.");
    } catch {
      if (!isReviewCurrent(ref, epoch, op)) return;
      setReviewError(formatError(null));
    } finally {
      if (isReviewCurrent(ref, epoch, op)) setReviewBusy(null);
    }
  };

  const undoReview = async () => {
    const ref = selectedRef.current;
    if (!ref || reviewBusy) return;
    const epoch = reviewEpoch.current;
    const op = ++reviewOp.current;
    setReviewMsg(null);
    setReviewError(null);
    setReviewBusy("undo");
    try {
      const current = await refreshReviewBeforeMutation(ref, epoch, op);
      if (!current || !isReviewCurrent(ref, epoch, op)) return;
      if (!canUndoReview(current)) {
        if (!isReviewCurrent(ref, epoch, op)) return;
        setReviewMsg("No saved review decision to undo.");
        return;
      }
      const { data, error } = await client.rpc("project_session_review_undo", {
        p_project_id: projectId,
        p_source_id: ref.source_id,
        p_agent: ref.agent,
        p_session_id: ref.session_id,
        p_expected_state_version: current.state_version,
      });
      if (!isReviewCurrent(ref, epoch, op)) return;
      if (error) {
        if (isStaleError(error)) {
          await loadReview(ref, { expect: current });
          if (!isReviewCurrent(ref, epoch, op)) return;
          setReviewError(
            "Review state changed before this action was saved. Refreshing status; review it, then try again.",
          );
        } else {
          setReviewError(formatError(error));
        }
        return;
      }
      const parsed = parseReviewState(data, {
        project_id: projectId,
        source_id: ref.source_id,
        agent: ref.agent,
        session_id: ref.session_id,
      });
      if (!isReviewCurrent(ref, epoch, op)) return;
      if (!parsed) {
        setReviewError("The project service returned an unexpected response.");
        return;
      }
      reviewRef.current = parsed;
      setReview(parsed);
      setReviewMsg("Review decision undone. This session is not marked reviewed.");
    } catch {
      if (!isReviewCurrent(ref, epoch, op)) return;
      setReviewError(formatError(null));
    } finally {
      if (isReviewCurrent(ref, epoch, op)) setReviewBusy(null);
    }
  };

  const nextListPage = () => {
    if (!list.next || listLoading) return;
    const stack = [...listCursorStack.current, list.next];
    void loadList(list.next, list.page + 1, stack, "next");
  };
  const prevListPage = () => {
    if (list.page <= 1 || listLoading) return;
    const stack = listCursorStack.current.slice(0, -1);
    const cursor = stack[stack.length - 1] ?? null;
    void loadList(cursor, stack.length, stack, "prev");
  };

  const nextEventsPage = () => {
    const ref = selectedRef.current;
    if (!ref || !events.next || eventsLoading) return;
    const stack = [...eventCursorStack.current, events.next];
    void loadEvents(ref, events.next, events.page + 1, stack, "next");
  };
  const prevEventsPage = () => {
    const ref = selectedRef.current;
    if (!ref || events.page <= 1 || eventsLoading) return;
    const stack = eventCursorStack.current.slice(0, -1);
    const cursor = stack[stack.length - 1] ?? null;
    void loadEvents(ref, cursor, stack.length, stack, "prev");
  };

  return (
    <section className="class-sessions" aria-labelledby={`sessions-h-${projectId}`}>
      <div className="class-head">
        <div>
          <h3 id={`sessions-h-${projectId}`} className="class-subhead">
            Recorded sessions
          </h3>
          <p className="faint">Stored evidence from connected sources. Not live status.</p>
        </div>
        <button
          type="button"
          className="btn"
          onClick={refreshList}
          disabled={listLoading}
          aria-busy={listLoading}
        >
          Refresh sessions
        </button>
      </div>

      {listError && (
        <div className="class-inline-error" role="alert">
          <p className="form-error">{listError}</p>
          <button type="button" className="btn" onClick={refreshList}>
            Retry
          </button>
        </div>
      )}

      {!listError && list.page === 0 && listLoading && <p className="faint">Loading sessions…</p>}
      {!listError && !listLoading && list.rows.length === 0 && list.page > 0 && (
        <p className="faint">No recorded sessions for this project yet.</p>
      )}

      {list.rows.length > 0 && (
        <ul className="class-session-list">
          {list.rows.map((s) => {
            const ref = { source_id: s.source_id, agent: s.agent, session_id: s.session_id };
            const active = sameSession(selected, ref);
            return (
              <li key={sessionKey(ref)}>
                <button
                  type="button"
                  className={`class-session-item${active ? " on" : ""}`}
                  aria-pressed={active}
                  onClick={() => (active ? clearSession("push") : openSession(ref, "push"))}
                >
                  <span className="class-session-item-top">
                    <span className="class-project-name">
                      {s.prompt_hint?.trim() ? s.prompt_hint : "No prompt recorded"}
                    </span>
                    <span className="class-pill muted">{formatAgent(s.agent)}</span>
                  </span>
                  <span className="faint class-session-meta">
                    <span>Source {shortId(s.source_id)}</span>
                    <span>Session {shortId(s.session_id)}</span>
                    <span>
                      {s.event_count} event{s.event_count === 1 ? "" : "s"}
                    </span>
                    <span>Last evidence {ago(s.last_received_at)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {(list.page > 1 || list.next) && (
        <div className="class-project-actions">
          <button
            type="button"
            className="btn"
            disabled={list.page <= 1 || listLoading}
            onClick={prevListPage}
          >
            Previous
          </button>
          <span className="faint">Page {list.page}</span>
          <button
            type="button"
            className="btn"
            disabled={!list.next || listLoading}
            onClick={nextListPage}
          >
            Next
          </button>
        </div>
      )}

      {selected && (
        <section className="class-session-detail" aria-labelledby={`session-detail-h-${projectId}`}>
          <div className="class-head">
            <div>
              <h4 id={`session-detail-h-${projectId}`} className="class-subhead">
                Recorded activity
              </h4>
              <p className="faint">
                {formatAgent(selected.agent)} · source {shortId(selected.source_id)} · session{" "}
                <code className="class-inline-code">{selected.session_id}</code>
              </p>
            </div>
            <div className="field-row">
              <button
                type="button"
                className="btn"
                onClick={refreshEvents}
                disabled={eventsLoading || !!reviewBusy}
                aria-busy={eventsLoading}
              >
                Refresh activity
              </button>
              <button type="button" className="btn" onClick={() => clearSession("push")}>
                Close
              </button>
            </div>
          </div>

          <div className="class-review-box">
            <div className="class-head">
              <div>
                <p className="class-project-name">Review</p>
                <p className="faint">
                  {reviewLoading && !review
                    ? "Loading review status…"
                    : review
                      ? reviewStatusLabel(review)
                      : "Review status unavailable."}
                </p>
              </div>
              <div className="field-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void finishReview()}
                  disabled={!!reviewBusy || reviewLoading || !canMarkReviewed(review)}
                  aria-busy={reviewBusy === "finish"}
                >
                  {reviewBusy === "finish" ? "Marking reviewed…" : "Mark reviewed"}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void undoReview()}
                  disabled={!!reviewBusy || reviewLoading || !canUndoReview(review)}
                  aria-busy={reviewBusy === "undo"}
                >
                  {reviewBusy === "undo" ? "Undoing…" : "Undo"}
                </button>
              </div>
            </div>
            {review && <p className="faint">{reviewDetail(review)}</p>}
            {reviewMsg && (
              <p className="faint" role="status">
                {reviewMsg}
              </p>
            )}
            {reviewError && (
              <p className="form-error" role="alert">
                {reviewError}
              </p>
            )}
          </div>

          {eventsError && (
            <div className="class-inline-error" role="alert">
              <p className="form-error">{eventsError}</p>
              <button type="button" className="btn" onClick={refreshEvents}>
                Retry
              </button>
            </div>
          )}

          {!eventsError && events.page === 0 && eventsLoading && (
            <p className="faint">Loading activity…</p>
          )}
          {!eventsError && !eventsLoading && events.rows.length === 0 && events.page > 0 && (
            <p className="faint">No recorded activity was found for this session.</p>
          )}

          {events.rows.length > 0 && (
            <ul className="class-event-list">
              {events.rows.map((e) => (
                <EventRow key={eventAnchor(e)} e={e} />
              ))}
            </ul>
          )}

          {(events.page > 1 || events.next) && (
            <div className="class-project-actions">
              <button
                type="button"
                className="btn"
                disabled={events.page <= 1 || eventsLoading}
                onClick={prevEventsPage}
              >
                Previous
              </button>
              <span className="faint">Page {events.page}</span>
              <button
                type="button"
                className="btn"
                disabled={!events.next || eventsLoading}
                onClick={nextEventsPage}
              >
                Next
              </button>
            </div>
          )}
        </section>
      )}
    </section>
  );
}

function EventRow({ e }: { e: SessionEvent }) {
  const s = summarizeEvent(e.payload);
  const recorded = e.recorded_at ? new Date(e.recorded_at) : null;
  const received = new Date(e.received_at);
  const recLabel =
    recorded && !Number.isNaN(recorded.getTime())
      ? recorded.toLocaleString()
      : "Recorded time unknown";
  const recvLabel = !Number.isNaN(received.getTime()) ? received.toLocaleString() : e.received_at;
  const showReceived = recLabel !== recvLabel;
  return (
    <li className="class-event-row">
      <div className="class-event-top">
        <span className="class-pill muted">{s.kind}</span>
        <span className="faint class-event-time">
          <span>Recorded {recLabel}</span>
          {showReceived && <span>Received {recvLabel}</span>}
        </span>
      </div>
      {s.detail && <p className="class-event-detail">{s.detail}</p>}
      {s.extra && <p className="class-event-detail class-event-extra">{s.extra}</p>}
      {s.full && (
        <details className="class-event-more">
          <summary>Full recorded details</summary>
          <pre className="class-command class-command-block class-event-pre">
            <code>{s.full}</code>
          </pre>
        </details>
      )}
      {!s.detail && !s.extra && !s.full && <p className="faint">No extra details recorded.</p>}
    </li>
  );
}
