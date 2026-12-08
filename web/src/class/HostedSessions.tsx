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
  emptyProjection,
  PROJECTION_MAX_BYTES,
  PROJECTION_MAX_EVENTS,
  PROJECTION_MAX_REQUESTS,
  type ProjectionStatus,
  projectionStatusMessage,
  projectSessionEvents,
  type SessionProjection,
} from "./hosted-session-projection.ts";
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

type Tab = "overview" | "changes" | "activity";
const TABS: Tab[] = ["overview", "changes", "activity"];
const TAB_LABEL: Record<Tab, string> = {
  overview: "Overview",
  changes: "Changes",
  activity: "Activity",
};

const EMPTY_LIST: ListState = { rows: [], next: null, cursor: null, page: 0 };
const EMPTY_EVENTS: EventState = { rows: [], next: null, cursor: null, page: 0 };
const EMPTY_PROJ: ProjectionStatus = {
  state: "loading",
  reason: null,
  pages: 0,
  events: 0,
  bytes: 0,
  message: "Loading recorded session evidence…",
};

function readTab(search: string): Tab {
  const t = new URLSearchParams(search).get("tab");
  return t === "overview" || t === "changes" || t === "activity" ? t : "overview";
}
function withTab(url: URL, tab: Tab, hasSession: boolean): URL {
  const next = new URL(url.toString());
  if (!hasSession || tab === "overview") next.searchParams.delete("tab");
  else next.searchParams.set("tab", tab);
  return next;
}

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
  next.searchParams.delete("tab");
  history.replaceState(null, "", next.pathname + next.search + next.hash);
}

function utf8Bytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    return typeof Buffer !== "undefined"
      ? Buffer.byteLength(json, "utf8")
      : new TextEncoder().encode(json).length;
  } catch {
    // should not happen for parsed payloads; count as oversized so we stop safely
    return PROJECTION_MAX_BYTES + 1;
  }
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

  const [tab, setTab] = useState<Tab>(() => readTab(location.search));
  const tabRef = useRef<Tab>(tab);
  tabRef.current = tab;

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

  const [projection, setProjection] = useState<SessionProjection>(emptyProjection());
  const [projStatus, setProjStatus] = useState<ProjectionStatus>(EMPTY_PROJ);
  const projReq = useRef(0);
  const projEpoch = useRef(0);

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

  const loadProjection = useCallback(
    async (ref: SessionRef) => {
      const id = ++projReq.current;
      const epoch = projEpoch.current;
      setProjStatus({
        state: "loading",
        reason: null,
        pages: 0,
        events: 0,
        bytes: 0,
        message: "Loading recorded session evidence…",
      });
      // Keep previous projection visible? No: refresh from start means rebuild; but avoid flicker is minor.
      // We'll clear to avoid showing stale cross-session data.
      setProjection(emptyProjection());

      const seenIds = new Set<string>();
      const all: SessionEvent[] = [];
      let cursor: EventCursor | null = null;
      let pages = 0;
      let bytes = 0;

      const finish = (status: ProjectionStatus, rows: SessionEvent[]) => {
        if (
          !mounted.current ||
          id !== projReq.current ||
          epoch !== projEpoch.current ||
          !sameSession(selectedRef.current, ref)
        )
          return false;
        setProjection(projectSessionEvents(rows));
        setProjStatus(status);
        return true;
      };

      while (true) {
        if (pages >= PROJECTION_MAX_REQUESTS) {
          finish(
            {
              state: "partial",
              reason: "max_requests",
              pages,
              events: all.length,
              bytes,
              message: projectionStatusMessage({
                state: "partial",
                reason: "max_requests",
                pages,
                events: all.length,
                bytes,
                message: "",
              }),
            },
            all,
          );
          return;
        }
        if (all.length >= PROJECTION_MAX_EVENTS) {
          finish(
            {
              state: "partial",
              reason: "max_events",
              pages,
              events: all.length,
              bytes,
              message: projectionStatusMessage({
                state: "partial",
                reason: "max_events",
                pages,
                events: all.length,
                bytes,
                message: "",
              }),
            },
            all,
          );
          return;
        }
        if (bytes >= PROJECTION_MAX_BYTES) {
          finish(
            {
              state: "partial",
              reason: "max_bytes",
              pages,
              events: all.length,
              bytes,
              message: projectionStatusMessage({
                state: "partial",
                reason: "max_bytes",
                pages,
                events: all.length,
                bytes,
                message: "",
              }),
            },
            all,
          );
          return;
        }

        let data: unknown;
        let error: unknown = null;
        try {
          const res = await client.rpc("project_read_session_events", {
            p_project_id: projectId,
            p_source_id: ref.source_id,
            p_agent: ref.agent,
            p_session_id: ref.session_id,
            p_limit: SESSION_EVENT_LIMIT,
            p_cursor: cursor,
          });
          data = res.data;
          error = res.error;
        } catch (_e) {
          if (
            !mounted.current ||
            id !== projReq.current ||
            epoch !== projEpoch.current ||
            !sameSession(selectedRef.current, ref)
          )
            return;
          setProjection(projectSessionEvents(all));
          setProjStatus({
            state: all.length > 0 ? "partial" : "error",
            reason: "rpc_error",
            pages,
            events: all.length,
            bytes,
            message: projectionStatusMessage({
              state: all.length > 0 ? "partial" : "error",
              reason: "rpc_error",
              pages,
              events: all.length,
              bytes,
              message: "",
            }),
          });
          return;
        }
        if (
          !mounted.current ||
          id !== projReq.current ||
          epoch !== projEpoch.current ||
          !sameSession(selectedRef.current, ref)
        )
          return;
        if (error) {
          setProjection(projectSessionEvents(all));
          setProjStatus({
            state: all.length > 0 ? "partial" : "error",
            reason: "rpc_error",
            pages,
            events: all.length,
            bytes,
            message: projectionStatusMessage({
              state: all.length > 0 ? "partial" : "error",
              reason: "rpc_error",
              pages,
              events: all.length,
              bytes,
              message: "",
            }),
          });
          return;
        }

        const pageBytes = utf8Bytes(data);
        bytes += pageBytes;
        if (bytes > PROJECTION_MAX_BYTES) {
          // do not retain this page; stop as partial
          finish(
            {
              state: "partial",
              reason: "max_bytes",
              pages,
              events: all.length,
              bytes,
              message: projectionStatusMessage({
                state: "partial",
                reason: "max_bytes",
                pages,
                events: all.length,
                bytes,
                message: "",
              }),
            },
            all,
          );
          return;
        }

        const parsed = parseSessionEventsPage(
          data,
          {
            project_id: projectId,
            source_id: ref.source_id,
            agent: ref.agent,
            session_id: ref.session_id,
          },
          { after: cursor, seen: seenIds },
        );
        if (
          !mounted.current ||
          id !== projReq.current ||
          epoch !== projEpoch.current ||
          !sameSession(selectedRef.current, ref)
        )
          return;
        if (!parsed) {
          setProjection(projectSessionEvents(all));
          setProjStatus({
            state: all.length > 0 ? "partial" : "error",
            reason: "invalid_response",
            pages,
            events: all.length,
            bytes,
            message: projectionStatusMessage({
              state: all.length > 0 ? "partial" : "error",
              reason: "invalid_response",
              pages,
              events: all.length,
              bytes,
              message: "",
            }),
          });
          return;
        }

        pages += 1;
        for (const e of parsed.events) {
          const k = eventAnchor(e);
          if (seenIds.has(k)) {
            // dedupe / gap safety
            setProjection(projectSessionEvents(all));
            setProjStatus({
              state: "partial",
              reason: "page_gap",
              pages,
              events: all.length,
              bytes,
              message: projectionStatusMessage({
                state: "partial",
                reason: "page_gap",
                pages,
                events: all.length,
                bytes,
                message: "",
              }),
            });
            return;
          }
          seenIds.add(k);
          all.push(e);
          if (all.length >= PROJECTION_MAX_EVENTS) {
            // stop at bound (we retained this event; count it)
            const partial =
              !!parsed.next_cursor || parsed.events.indexOf(e) < parsed.events.length - 1;
            if (partial) {
              finish(
                {
                  state: "partial",
                  reason: "max_events",
                  pages,
                  events: all.length,
                  bytes,
                  message: projectionStatusMessage({
                    state: "partial",
                    reason: "max_events",
                    pages,
                    events: all.length,
                    bytes,
                    message: "",
                  }),
                },
                all,
              );
              return;
            }
            break;
          }
        }

        if (!parsed.next_cursor) {
          finish(
            {
              state: "ready",
              reason: null,
              pages,
              events: all.length,
              bytes,
              message: projectionStatusMessage({
                state: "ready",
                reason: null,
                pages,
                events: all.length,
                bytes,
                message: "",
              }),
            },
            all,
          );
          return;
        }

        // if we already hit max events exactly while there is more, stop
        if (all.length >= PROJECTION_MAX_EVENTS) {
          finish(
            {
              state: "partial",
              reason: "max_events",
              pages,
              events: all.length,
              bytes,
              message: projectionStatusMessage({
                state: "partial",
                reason: "max_events",
                pages,
                events: all.length,
                bytes,
                message: "",
              }),
            },
            all,
          );
          return;
        }

        cursor = parsed.next_cursor;
      }
    },
    [client, mounted, projectId],
  );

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

  const resetSessionData = useCallback(() => {
    eventsEpoch.current += 1;
    eventCursorStack.current = [null];
    eventPageIds.current = {};
    reviewEpoch.current += 1;
    reviewRef.current = null;
    projEpoch.current += 1;
    setEvents(EMPTY_EVENTS);
    setEventsError(null);
    setReview(null);
    setReviewError(null);
    setReviewMsg(null);
    setReviewBusy(null);
    setProjection(emptyProjection());
    setProjStatus({ ...EMPTY_PROJ });
  }, []);

  const loadSessionData = useCallback(
    (ref: SessionRef) => {
      eventPageIds.current = {};
      void loadEvents(ref, null, 1, [null], "refresh");
      void loadReview(ref);
      void loadProjection(ref);
    },
    [loadEvents, loadProjection, loadReview],
  );

  const openSession = useCallback(
    (ref: SessionRef, mode: "push" | "replace") => {
      resetSessionData();
      setSelected(ref);
      selectedRef.current = ref;
      const nextTab: Tab = "overview";
      setTab(nextTab);
      tabRef.current = nextTab;
      const next = withTab(withSessionRef(new URL(location.href), ref), nextTab, true);
      const url = next.pathname + next.search + next.hash;
      if (mode === "replace") history.replaceState(null, "", url);
      else history.pushState(null, "", url);
      loadSessionData(ref);
    },
    [loadSessionData, resetSessionData],
  );

  const clearSession = useCallback(
    (mode: "push" | "replace") => {
      resetSessionData();
      setSelected(null);
      selectedRef.current = null;
      const next = withTab(withSessionRef(new URL(location.href), null), "overview", false);
      const url = next.pathname + next.search + next.hash;
      if (mode === "replace") history.replaceState(null, "", url);
      else history.pushState(null, "", url);
    },
    [resetSessionData],
  );

  const switchTab = useCallback((nextTab: Tab) => {
    const ref = selectedRef.current;
    setTab(nextTab);
    tabRef.current = nextTab;
    const next = withTab(new URL(location.href), nextTab, !!ref);
    const url = next.pathname + next.search + next.hash;
    history.replaceState(null, "", url);
  }, []);

  // Restore selected session on back/forward.
  useEffect(() => {
    const onPop = () => {
      const ref = readSessionRef(location.search);
      const sp = new URLSearchParams(location.search);
      const hasSessionParam = sp.has("source") || sp.has("agent") || sp.has("session");
      if (!ref && hasSessionParam) {
        cleanSessionUrl();
      }
      const nextTab = readTab(location.search);
      if (sameSession(ref, selectedRef.current)) {
        // same session, maybe tab changed
        setTab(nextTab);
        tabRef.current = nextTab;
        return;
      }
      resetSessionData();
      setSelected(ref);
      selectedRef.current = ref;
      setTab(nextTab);
      tabRef.current = nextTab;
      if (ref) loadSessionData(ref);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [loadSessionData, resetSessionData]);

  // Initial session from URL: load once.
  const didInit = useRef(false);
  useEffect(() => {
    if (didInit.current) return;
    didInit.current = true;
    const ref = selectedRef.current;
    if (ref) loadSessionData(ref);
  }, [loadSessionData]);

  const refreshSessionData = () => {
    const ref = selectedRef.current;
    if (!ref || reviewBusy) return;
    setReviewMsg(null);
    eventsEpoch.current += 1;
    eventCursorStack.current = [null];
    eventPageIds.current = {};
    projEpoch.current += 1;
    void loadEvents(ref, null, 1, [null], "refresh");
    void loadReview(ref, { expect: reviewRef.current });
    void loadProjection(ref);
  };

  const retryProjection = () => {
    const ref = selectedRef.current;
    if (!ref) return;
    projEpoch.current += 1;
    void loadProjection(ref);
  };

  const isStaleError = (error: unknown): boolean => {
    if (!error || typeof error !== "object") return false;
    return (error as { code?: unknown }).code === "PT409";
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
                onClick={refreshSessionData}
                disabled={eventsLoading || projStatus.state === "loading" || !!reviewBusy}
                aria-busy={eventsLoading || projStatus.state === "loading"}
              >
                Refresh activity
              </button>
              <button type="button" className="btn" onClick={() => clearSession("push")}>
                Close
              </button>
            </div>
          </div>

          <div className="class-tabs class-session-tabs" role="tablist" aria-label="Session view">
            {TABS.map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                id={`session-tab-${t}-${projectId}`}
                aria-selected={tab === t}
                aria-controls={`session-panel-${t}-${projectId}`}
                tabIndex={tab === t ? 0 : -1}
                className={tab === t ? "on" : ""}
                onClick={() => switchTab(t)}
                onKeyDown={(e) => {
                  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
                  e.preventDefault();
                  const dir = e.key === "ArrowRight" ? 1 : -1;
                  const idx = TABS.indexOf(t);
                  const next = TABS[(idx + dir + TABS.length) % TABS.length];
                  switchTab(next);
                  // focus will move on next render via tabIndex; also move now
                  const el = document.getElementById(`session-tab-${next}-${projectId}`);
                  if (el instanceof HTMLButtonElement) el.focus();
                }}
              >
                {TAB_LABEL[t]}
              </button>
            ))}
          </div>

          <div
            role="tabpanel"
            id={`session-panel-overview-${projectId}`}
            aria-labelledby={`session-tab-overview-${projectId}`}
            hidden={tab !== "overview"}
            className="class-session-panel"
          >
            <OverviewPanel status={projStatus} projection={projection} onRetry={retryProjection} />
          </div>

          <div
            role="tabpanel"
            id={`session-panel-changes-${projectId}`}
            aria-labelledby={`session-tab-changes-${projectId}`}
            hidden={tab !== "changes"}
            className="class-session-panel"
          >
            <ChangesPanel status={projStatus} projection={projection} onRetry={retryProjection} />
          </div>

          <div
            role="tabpanel"
            id={`session-panel-activity-${projectId}`}
            aria-labelledby={`session-tab-activity-${projectId}`}
            hidden={tab !== "activity"}
            className="class-session-panel"
          >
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
                <button type="button" className="btn" onClick={refreshSessionData}>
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
          </div>
        </section>
      )}
    </section>
  );
}

function ProjectionBanner({ status, onRetry }: { status: ProjectionStatus; onRetry: () => void }) {
  const tone = status.state === "ready" ? "ok" : status.state === "loading" ? "muted" : "warn";
  return (
    <div
      className={`class-proj-banner class-proj-${tone}`}
      role={status.state === "error" ? "alert" : "status"}
    >
      <p className="class-proj-banner-text">
        <span className="class-proj-label">
          {status.state === "loading"
            ? "Loading"
            : status.state === "ready"
              ? "Whole-session view"
              : status.state === "partial"
                ? "Partial view"
                : "Could not load"}
        </span>{" "}
        <span className="faint">{status.message}</span>
      </p>
      {(status.state === "partial" || status.state === "error") && (
        <button type="button" className="btn" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

function Provenance({
  source,
}: {
  source: {
    source_id: string;
    agent: string;
    session_id: string;
    event_id: string;
    source_sequence: number;
  };
}) {
  return (
    <p className="faint class-provenance">
      <span>Source {shortId(source.source_id)}</span>
      <span>Agent {source.agent}</span>
      <span>Session {shortId(source.session_id)}</span>
      <span>Seq {source.source_sequence}</span>
      <span>Event {shortId(source.event_id)}</span>
    </p>
  );
}

function OverviewPanel({
  status,
  projection,
  onRetry,
}: {
  status: ProjectionStatus;
  projection: SessionProjection;
  onRetry: () => void;
}) {
  const hasAny =
    projection.prompts.length > 0 ||
    projection.commands.length > 0 ||
    projection.failures.length > 0 ||
    projection.changes.length > 0;
  return (
    <div className="class-overview">
      <ProjectionBanner status={status} onRetry={onRetry} />
      <p className="faint class-overview-note">
        Overview is derived from recorded session evidence. It is not live status, not Git state,
        and not proof of completeness.
      </p>
      {!hasAny && status.state !== "loading" && (
        <p className="faint">
          No recorded prompts, commands, failures, or edits were found in the loaded evidence.
        </p>
      )}

      <div className="class-overview-grid">
        <section className="class-overview-card" aria-labelledby="ov-prompts">
          <h5 id="ov-prompts" className="class-subhead">
            Prompts
          </h5>
          <p className="faint">{projection.prompts.length} recorded</p>
          {projection.prompts.length === 0 ? (
            <p className="faint">No recorded prompt text.</p>
          ) : (
            <ul className="class-ov-list">
              {projection.prompts.map((p) => (
                <li key={p.id} className="class-ov-item">
                  <p className="class-ov-text">{p.text}</p>
                  <p className="faint class-ov-meta">
                    Recorded{" "}
                    {p.recorded_at ? new Date(p.recorded_at).toLocaleString() : "time unknown"}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="class-overview-card" aria-labelledby="ov-commands">
          <h5 id="ov-commands" className="class-subhead">
            Commands
          </h5>
          <p className="faint">{projection.commands.length} recorded</p>
          {projection.commands.length === 0 ? (
            <p className="faint">No recorded commands.</p>
          ) : (
            <ul className="class-ov-list">
              {projection.commands.map((c) => (
                <li key={c.id} className="class-ov-item">
                  <div className="class-event-top">
                    <span className="class-pill muted">{c.tool_name}</span>
                    <span
                      className={`class-pill ${c.outcome === "failure" ? "bad" : c.outcome === "ok" ? "good" : "muted"}`}
                    >
                      {c.outcome === "failure"
                        ? "Failure"
                        : c.outcome === "ok"
                          ? "Result recorded"
                          : "Outcome unknown"}
                    </span>
                  </div>
                  {c.command ? (
                    <pre className="class-command class-command-block class-ov-pre">
                      <code>{c.command}</code>
                    </pre>
                  ) : (
                    <p className="faint">Command text unavailable.</p>
                  )}
                  {c.error_text && <p className="class-ov-error">Error: {c.error_text}</p>}
                  {!c.error_text && c.result_text && (
                    <details className="class-event-more">
                      <summary>Recorded result</summary>
                      <pre className="class-command class-command-block class-event-pre">
                        <code>{c.result_text}</code>
                      </pre>
                    </details>
                  )}
                  {c.outcome === "unknown" && (
                    <p className="faint">No recorded result linked by tool_use_id.</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="class-overview-card" aria-labelledby="ov-failures">
          <h5 id="ov-failures" className="class-subhead">
            Failures
          </h5>
          <p className="faint">{projection.failures.length} recorded</p>
          {projection.failures.length === 0 ? (
            <p className="faint">No recorded failures in the loaded evidence.</p>
          ) : (
            <ul className="class-ov-list">
              {projection.failures.map((f) => (
                <li key={f.id} className="class-ov-item">
                  <div className="class-event-top">
                    <span className="class-pill bad">Failure</span>
                    <span className="faint">{f.tool_name ?? "Tool unknown"}</span>
                  </div>
                  <p className="class-ov-error">
                    {f.message ?? "Failure recorded, but no message was available."}
                  </p>
                  {f.is_interrupt === true && <p className="faint">Recorded as interrupt.</p>}
                  {f.is_interrupt === null && <p className="faint">Interrupt status: unknown.</p>}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="class-overview-card" aria-labelledby="ov-edits">
          <h5 id="ov-edits" className="class-subhead">
            Available edits
          </h5>
          <p className="faint">
            {projection.changes.length} recorded edit/write evidence item
            {projection.changes.length === 1 ? "" : "s"}
          </p>
          {projection.changes.length === 0 ? (
            <p className="faint">No recorded Edit/Write evidence in the loaded evidence.</p>
          ) : (
            <ul className="class-ov-list">
              {projection.changes.map((c) => (
                <li key={c.id} className="class-ov-item">
                  <div className="class-event-top">
                    <span className="class-pill muted">
                      {c.kind === "edit" ? "Edit" : c.kind === "write" ? "Write" : "Change"}
                    </span>
                    <span
                      className={`class-pill ${c.outcome === "failure" ? "bad" : c.outcome === "ok" ? "good" : "muted"}`}
                    >
                      {c.outcome === "failure"
                        ? "Failure"
                        : c.outcome === "ok"
                          ? "Result recorded"
                          : "Outcome unknown"}
                    </span>
                  </div>
                  <p className="class-ov-text">{c.file_path ?? "File path unavailable."}</p>
                  <p className="faint">Recorded evidence only; not current repo state.</p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function ChangesPanel({
  status,
  projection,
  onRetry,
}: {
  status: ProjectionStatus;
  projection: SessionProjection;
  onRetry: () => void;
}) {
  return (
    <div className="class-changes">
      <ProjectionBanner status={status} onRetry={onRetry} />
      <p className="faint class-overview-note">
        Changes are recorded Edit/Write tool evidence only. They are not the current repository
        state, not a live diff, and not proof the file exists now.
      </p>
      {projection.changes.length === 0 && status.state !== "loading" ? (
        <p className="faint">No recorded Edit/Write evidence was found in the loaded evidence.</p>
      ) : (
        <ul className="class-change-list">
          {projection.changes.map((c) => (
            <li key={c.id} className="class-change-item">
              <div className="class-event-top">
                <span className="class-pill muted">
                  {c.kind === "edit" ? "Edit" : c.kind === "write" ? "Write" : "Change"}
                </span>
                <span
                  className={`class-pill ${c.outcome === "failure" ? "bad" : c.outcome === "ok" ? "good" : "muted"}`}
                >
                  {c.outcome === "failure"
                    ? "Failure recorded"
                    : c.outcome === "ok"
                      ? "Result recorded"
                      : "Outcome unknown"}
                </span>
              </div>
              <p className="class-event-detail">
                <strong>{c.file_path ?? "File path unavailable"}</strong>
              </p>
              <Provenance source={c.source} />
              <p className="faint class-change-scope">
                Recorded evidence from this session only. No file reads, no command execution, no
                current repo comparison.
              </p>

              {c.kind === "edit" && (
                <div className="class-diff">
                  <div className="class-diff-col">
                    <p className="class-diff-label">Recorded before (inert)</p>
                    {c.before != null ? (
                      <pre className="class-command class-command-block class-event-pre">
                        <code>{c.before}</code>
                      </pre>
                    ) : (
                      <p className="faint">No recorded before text.</p>
                    )}
                  </div>
                  <div className="class-diff-col">
                    <p className="class-diff-label">Recorded after (inert)</p>
                    {c.after != null ? (
                      <pre className="class-command class-command-block class-event-pre">
                        <code>{c.after}</code>
                      </pre>
                    ) : (
                      <p className="faint">No recorded after text.</p>
                    )}
                  </div>
                </div>
              )}

              {c.kind === "write" && (
                <div className="class-diff">
                  <div className="class-diff-col">
                    <p className="class-diff-label">Recorded content (inert)</p>
                    {c.content != null ? (
                      <pre className="class-command class-command-block class-event-pre">
                        <code>{c.content}</code>
                      </pre>
                    ) : (
                      <p className="faint">No recorded content.</p>
                    )}
                  </div>
                </div>
              )}

              {c.kind === "unknown" && c.raw_input != null && (
                <details className="class-event-more">
                  <summary>Recorded input (inert)</summary>
                  <pre className="class-command class-command-block class-event-pre">
                    <code>{c.raw_input}</code>
                  </pre>
                </details>
              )}
              {c.kind !== "unknown" &&
                c.raw_input != null &&
                c.before == null &&
                c.after == null &&
                c.content == null && (
                  <details className="class-event-more">
                    <summary>Recorded input (inert)</summary>
                    <pre className="class-command class-command-block class-event-pre">
                      <code>{c.raw_input}</code>
                    </pre>
                  </details>
                )}
            </li>
          ))}
        </ul>
      )}
    </div>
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
