# Project sessions (Phase 1.5 / Phase 5, #164)

Additive derived session index and owner-only read RPCs over stored
`project_events` for hosted session lists and bounded per-session evidence reads.
This is a prerequisite for hosted session review (#141). It is not a hosted
session projection UI, live sync protocol, or full SessionDetail/read model.

## Scope

- Rebuildable derived `project_sessions` index over append-only `project_events`.
- Session identity is namespaced by `(project_id, source_id, agent, session_id)`:
  one source may emit events for different agents with the same `session_id`.
- Maintained atomically on genuinely new accepted event inserts by an
  `AFTER INSERT` trigger on `public.project_events`. `project_ingest` replays do
  not insert rows, so replay does not increment counts or change prompt selection.
- Existing `project_events` rows present before this migration are backfilled by
  the migration.
- Original `project_read_events` remains unchanged.
- No source-credential read path, no direct table grants, no write-path changes.

## Projection table

`public.project_sessions` (RLS enabled, no direct anon/authenticated grants):

| column | type | meaning |
|---|---|---|
| `project_id` | uuid | owning project |
| `source_id` | uuid | source that recorded the session |
| `agent` | text | `claude-code` \| `codex` \| `opencode` \| `pi` |
| `session_id` | text | stored payload session id (1..256 chars) |
| `event_count` | bigint | number of accepted stored events in this session |
| `first_received_at` | timestamptz | earliest server receipt time in this session |
| `last_received_at` | timestamptz | latest server receipt time in this session |
| `prompt_source_sequence` | bigint/null | source_sequence of the selected prompt hint |
| `prompt_hint` | text/null | earliest recorded prompt hint, capped at 240 chars |

No liveness/ended/cost/token/branch/model facts are stored (not present in
accepted evidence).

Prompt hint selection is deterministic: the earliest event by `source_sequence`
(then `event_id` in the rebuild query) where `payload.hook_event_name` is
`UserPromptSubmit` and `payload.prompt` is a non-empty string. The stored hint is
`left(prompt, 240)`. Text is preserved as untrusted stored evidence.

## RPCs

### `public.project_list_sessions(p_project_id uuid, p_limit integer default 50, p_cursor jsonb default null)`

- Caller: `authenticated` only (`anon`/`public` execute revoked).
- Owner identity: `auth.uid()` only; no caller-supplied owner IDs.
- Ownership: missing/foreign project IDs fail with generic `project not found`.
- `p_limit`: integer 1..50 (default 50).
- `p_cursor`: `null` for first page, or JSON object with exactly:

```json
{
  "last_received_at": "2026-12-07T01:00:00.000001+00",
  "source_id": "uuid",
  "agent": "codex",
  "session_id": "session-1"
}
```

All cursor fields are required, typed, and strictly validated (ISO timestamp with
explicit timezone, UUID, allowed agent, session_id length 1..256). Unknown keys
are rejected.

Response:

```json
{
  "schema_version": 1,
  "project_id": "<uuid>",
  "sessions": [
    {
      "project_id": "<uuid>",
      "source_id": "<uuid>",
      "agent": "codex",
      "session_id": "session-1",
      "event_count": 3,
      "first_received_at": "2026-12-07T00:00:00+00",
      "last_received_at": "2026-12-07T01:00:00.000001+00",
      "prompt_hint": "Fix the bug" 
    }
  ],
  "next_cursor": {
    "last_received_at": "2026-12-07T01:00:00.000001+00",
    "source_id": "<uuid>",
    "agent": "codex",
    "session_id": "session-1"
  }
}
```

`next_cursor` is `null` when there is no later page. Max 50 rows.

Order/keyset: `last_received_at desc, source_id desc, agent desc, session_id desc`
with a matching project-leading index.

Stable-dataset paging only: new appends can change `last_received_at`/`event_count`
and move a session between pages. Clients should refresh from the newest page and
dedupe by `(source_id, agent, session_id)`. This is not a lossless append
watermark.

### `public.project_read_session_events(p_project_id uuid, p_source_id uuid, p_agent text, p_session_id text, p_limit integer default 5, p_cursor jsonb default null)`

- Caller: `authenticated` only (`anon`/`public` execute revoked).
- Owner/project check first (generic `project not found` for missing/foreign).
- Session filter is applied in the query before paging (never page all project
  events then filter). Uses the session-read index.
- Unknown/missing session within an owned project returns an empty page
  (`events: []`, `next_cursor: null`) with the requested session identity; this
  avoids existence leaks across sources/projects.
- `p_agent`: one of `claude-code|codex|opencode|pi`.
- `p_session_id`: string 1..256 chars.
- `p_limit`: integer 1..5 (default 5).
- `p_cursor`: `null` or JSON object with exactly:

```json
{ "source_sequence": 1, "event_id": "uuid" }
```

`source_sequence` must be a positive integer <= 9007199254740991 (JS-safe integer).
Unknown keys/null/type mismatches are rejected.

Response:

```json
{
  "schema_version": 1,
  "project_id": "<uuid>",
  "source_id": "<uuid>",
  "agent": "codex",
  "session_id": "session-1",
  "events": [
    {
      "project_id": "<uuid>",
      "source_id": "<uuid>",
      "event_id": "<uuid>",
      "source_sequence": 1,
      "recorded_at": "2026-12-07T00:00:00+00",
      "received_at": "2026-12-07T00:00:01+00",
      "agent": "codex",
      "payload": { "session_id": "session-1", "hook_event_name": "SessionStart", "cwd": "." }
    }
  ],
  "next_cursor": { "source_sequence": 1, "event_id": "<uuid>" }
}
```

Event fields are the same explicit #159 evidence fields. `recorded_at` and
`received_at` preserve their original provenance meanings. `next_cursor` is null
when no later page exists. Max 4 MiB actual encoded response guard.

Order: `source_sequence asc, event_id asc` within the named session.

## Migration transaction model

`20261207120000_project_sessions.sql` must run inside an explicit transaction
(e.g. `psql --single-transaction` or a Supabase migration-runner transaction).
The migration's first statement is `LOCK TABLE public.project_events IN SHARE ROW
EXCLUSIVE MODE`, which fails in autocommit/statement-by-statement application
before any schema mutation and holds through trigger installation + backfill so
concurrent inserts cannot land between them.

## Rebuild procedure (admin only, deterministic)

The trigger maintains the projection for new accepted inserts. To rebuild after
manual repair/admin intervention (not browser-invocable), run as a privileged DB
role in a transaction. Take the same `project_events` write-blocking lock before
truncating projection rows to avoid races/deadlock with concurrent inserts:

```sql
begin;
lock table public.project_events in share row exclusive mode;
truncate table public.project_sessions;
insert into public.project_sessions (
  project_id, source_id, agent, session_id, event_count,
  first_received_at, last_received_at, prompt_source_sequence, prompt_hint
)
select
  s.project_id, s.source_id, s.agent, s.session_id,
  s.event_count, s.first_received_at, s.last_received_at,
  p.prompt_source_sequence, left(p.prompt ->> 'prompt', 240)
from (
  select e.project_id, e.source_id, e.agent, e.payload ->> 'session_id' as session_id,
         count(*)::bigint as event_count, min(e.received_at) as first_received_at, max(e.received_at) as last_received_at
  from public.project_events e
  group by e.project_id, e.source_id, e.agent, e.payload ->> 'session_id'
) s
left join lateral (
  select pe.source_sequence as prompt_source_sequence, pe.payload as prompt
  from public.project_events pe
  where pe.source_id = s.source_id
    and pe.agent = s.agent
    and pe.payload ->> 'session_id' = s.session_id
    and pe.payload ->> 'hook_event_name' = 'UserPromptSubmit'
    and jsonb_typeof(pe.payload -> 'prompt') = 'string'
    and char_length(pe.payload ->> 'prompt') > 0
  order by pe.source_sequence asc, pe.event_id asc
  limit 1
) p on true;
commit;
```

This recomputes only from stored `project_events` rows and produces the same
result as the trigger for the same event set.

## Limits / not claimed

Coordinator validation passed the disposable harness's 98 SQL assertions, failure
canaries, replay/rollback/rebuild checks, and observed blocking during concurrent
backfill and rebuild. Autocommit application failed before schema mutation;
`psql --single-transaction` succeeded. The 76-assertion review-state suite and its
concurrency checks also passed with this session projection and shared read index
installed. The Supabase migration runner itself remains unverified.

- Not a full SessionDetail/read model, not a usage/cost/liveness projection.
- Not a lossless cross-mutation watermark/sync protocol.
- No browser UI, no Supabase PostgREST/browser-session end-to-end proof.
- No write-path behavior change; `project_ingest` and `project_read_events` are unchanged.
- Revoked-source history remains owner-readable.
