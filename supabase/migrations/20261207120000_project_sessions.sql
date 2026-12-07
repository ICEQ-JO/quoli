-- Derived session index over append-only project_events (#164, parent #141).
--
-- Adds a rebuildable per-project session projection maintained atomically on new
-- event inserts, plus owner-only bounded read RPCs for session lists and
-- per-session event pages. Existing grant/ingest/read objects remain unchanged.
--
-- Security model:
-- - RLS enabled; no direct table grants to anon/authenticated.
-- - Functions are SECURITY DEFINER, search_path='', fully qualified names.
-- - Owner identity comes from auth.uid(); caller IDs are not trusted.
-- - Missing/foreign project IDs fail with the same generic error.
-- - No credential hashes/plaintext, no source snapshot reads, no arbitrary filters.

-- Require transactional application so the lock is held through backfill.
do $$
begin
  if (select xact_start = query_start from pg_stat_activity where pid = pg_backend_pid()) then
    raise exception 'project_sessions migration must run inside a transaction (use psql --single-transaction or a migration runner transaction)'
      using errcode = '25001';
  end if;
end
$$;

-- Block new event inserts (and thus trigger maintenance) until backfill completes.
lock table public.project_events in share row exclusive mode;

create table public.project_sessions (
  project_id uuid not null references public.projects (id) on delete cascade,
  source_id uuid not null references public.project_sources (id) on delete cascade,
  agent text not null,
  session_id text not null,
  event_count bigint not null,
  first_received_at timestamptz not null,
  last_received_at timestamptz not null,
  prompt_source_sequence bigint,
  prompt_hint text,
  primary key (source_id, agent, session_id),
  constraint project_sessions_agent check (agent in ('claude-code', 'codex', 'opencode', 'pi')),
  constraint project_sessions_session_id_length check (char_length(session_id) between 1 and 256),
  constraint project_sessions_event_count_positive check (event_count > 0),
  constraint project_sessions_prompt_source_sequence_positive check (
    prompt_source_sequence is null
    or (prompt_source_sequence > 0 and prompt_source_sequence <= 9007199254740991)
  ),
  constraint project_sessions_prompt_hint_length check (prompt_hint is null or char_length(prompt_hint) <= 240),
  constraint project_sessions_received_at_order check (first_received_at <= last_received_at)
);

-- Keyset list order: last_received_at desc, source_id desc, agent desc, session_id desc.
create index project_sessions_project_list_page
  on public.project_sessions (project_id, last_received_at desc, source_id desc, agent desc, session_id desc);

-- Per-session event reads: owned project/source/agent/session ordered by source_sequence asc, event_id asc.
create index project_events_session_read_page
  on public.project_events (project_id, source_id, agent, ((payload ->> 'session_id')), source_sequence asc, event_id asc);

alter table public.project_sessions enable row level security;
revoke all on public.project_sessions from anon, authenticated;

-- Maintains project_sessions for genuinely new event inserts only. Replays are
-- not inserted by project_ingest, so this trigger does not increment counts.
create function public.project_sessions_apply_event()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_session_id text;
  v_prompt_hint text;
  v_prompt_seq bigint;
begin
  v_session_id := new.payload ->> 'session_id';
  if v_session_id is null or char_length(v_session_id) < 1 or char_length(v_session_id) > 256 then
    raise exception 'invalid session payload' using errcode = '22023';
  end if;

  v_prompt_hint := null;
  v_prompt_seq := null;
  if (new.payload ->> 'hook_event_name') = 'UserPromptSubmit'
     and jsonb_typeof(new.payload -> 'prompt') = 'string'
     and char_length(new.payload ->> 'prompt') > 0 then
    v_prompt_hint := left(new.payload ->> 'prompt', 240);
    v_prompt_seq := new.source_sequence;
  end if;

  insert into public.project_sessions (
    project_id, source_id, agent, session_id, event_count,
    first_received_at, last_received_at, prompt_source_sequence, prompt_hint
  ) values (
    new.project_id, new.source_id, new.agent, v_session_id, 1,
    new.received_at, new.received_at, v_prompt_seq, v_prompt_hint
  )
  on conflict (source_id, agent, session_id) do update
  set project_id = excluded.project_id,
      event_count = public.project_sessions.event_count + 1,
      first_received_at = least(public.project_sessions.first_received_at, excluded.first_received_at),
      last_received_at = greatest(public.project_sessions.last_received_at, excluded.last_received_at),
      prompt_source_sequence = case
        when excluded.prompt_source_sequence is null then public.project_sessions.prompt_source_sequence
        when public.project_sessions.prompt_source_sequence is null then excluded.prompt_source_sequence
        when excluded.prompt_source_sequence < public.project_sessions.prompt_source_sequence then excluded.prompt_source_sequence
        else public.project_sessions.prompt_source_sequence
      end,
      prompt_hint = case
        when excluded.prompt_source_sequence is null then public.project_sessions.prompt_hint
        when public.project_sessions.prompt_source_sequence is null then excluded.prompt_hint
        when excluded.prompt_source_sequence < public.project_sessions.prompt_source_sequence then excluded.prompt_hint
        else public.project_sessions.prompt_hint
      end;

  return new;
end;
$$;

revoke execute on function public.project_sessions_apply_event() from public, anon, authenticated;

create trigger project_events_project_sessions_trigger
after insert on public.project_events
for each row execute function public.project_sessions_apply_event();

-- Backfill existing accepted events (additive migration on databases with history).
insert into public.project_sessions (
  project_id, source_id, agent, session_id, event_count,
  first_received_at, last_received_at, prompt_source_sequence, prompt_hint
)
select
  s.project_id,
  s.source_id,
  s.agent,
  s.session_id,
  s.event_count,
  s.first_received_at,
  s.last_received_at,
  p.prompt_source_sequence,
  left(p.prompt ->> 'prompt', 240) as prompt_hint
from (
  select
    e.project_id,
    e.source_id,
    e.agent,
    e.payload ->> 'session_id' as session_id,
    count(*)::bigint as event_count,
    min(e.received_at) as first_received_at,
    max(e.received_at) as last_received_at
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
) p on true
on conflict (source_id, agent, session_id) do nothing;

-- Owner-only bounded session list. Stable-dataset keyset pagination; callers
-- should refresh from the newest page and dedupe by (source_id, agent, session_id).
create function public.project_list_sessions(
  p_project_id uuid,
  p_limit integer default 50,
  p_cursor jsonb default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project_id uuid;
  v_cursor_last_received_at timestamptz;
  v_cursor_source_id uuid;
  v_cursor_agent text;
  v_cursor_session_id text;
  v_cursor_last_received_at_text text;
  v_row record;
  v_sessions jsonb := '[]'::jsonb;
  v_next_cursor jsonb := null;
  v_count integer := 0;
  v_last_last_received_at timestamptz;
  v_last_source_id uuid;
  v_last_agent text;
  v_last_session_id text;
  v_has_last boolean := false;
  v_result jsonb;
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  if p_project_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'invalid limit' using errcode = '22023';
  end if;

  if p_cursor is not null then
    if jsonb_typeof(p_cursor) is distinct from 'object' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    if jsonb_typeof(p_cursor -> 'last_received_at') is null
       or jsonb_typeof(p_cursor -> 'source_id') is null
       or jsonb_typeof(p_cursor -> 'agent') is null
       or jsonb_typeof(p_cursor -> 'session_id') is null then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    if exists (
      select 1 from jsonb_object_keys(p_cursor) as k(key)
      where key not in ('last_received_at', 'source_id', 'agent', 'session_id')
    ) then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    if jsonb_typeof(p_cursor -> 'last_received_at') is distinct from 'string'
       or jsonb_typeof(p_cursor -> 'source_id') is distinct from 'string'
       or jsonb_typeof(p_cursor -> 'agent') is distinct from 'string'
       or jsonb_typeof(p_cursor -> 'session_id') is distinct from 'string' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;

    v_cursor_last_received_at_text := p_cursor ->> 'last_received_at';
    if v_cursor_last_received_at_text !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:\d{2})?)$' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    begin
      v_cursor_last_received_at := v_cursor_last_received_at_text::timestamptz;
      if to_char(substring(v_cursor_last_received_at_text from 1 for 19)::timestamp, 'YYYY-MM-DD"T"HH24:MI:SS')
         <> substring(v_cursor_last_received_at_text from 1 for 19) then
        raise exception 'invalid cursor';
      end if;
    exception when others then
      raise exception 'invalid cursor' using errcode = '22023';
    end;

    if (p_cursor ->> 'source_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    v_cursor_source_id := (p_cursor ->> 'source_id')::uuid;

    v_cursor_agent := p_cursor ->> 'agent';
    if v_cursor_agent not in ('claude-code', 'codex', 'opencode', 'pi') then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;

    v_cursor_session_id := p_cursor ->> 'session_id';
    if char_length(v_cursor_session_id) < 1 or char_length(v_cursor_session_id) > 256 then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
  end if;

  select p.id into v_project_id
  from public.projects p
  where p.id = p_project_id and p.owner_id = v_owner;
  if v_project_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  for v_row in
    select
      s.project_id,
      s.source_id,
      s.agent,
      s.session_id,
      s.event_count,
      s.first_received_at,
      s.last_received_at,
      s.prompt_hint
    from public.project_sessions s
    where s.project_id = p_project_id
      and (
        p_cursor is null
        or (s.last_received_at, s.source_id, s.agent, s.session_id)
         < (v_cursor_last_received_at, v_cursor_source_id, v_cursor_agent, v_cursor_session_id)
      )
    order by s.last_received_at desc, s.source_id desc, s.agent desc, s.session_id desc
    limit p_limit + 1
  loop
    v_count := v_count + 1;
    if v_count <= p_limit then
      v_sessions := v_sessions || jsonb_build_array(jsonb_build_object(
        'project_id', v_row.project_id,
        'source_id', v_row.source_id,
        'agent', v_row.agent,
        'session_id', v_row.session_id,
        'event_count', v_row.event_count,
        'first_received_at', v_row.first_received_at,
        'last_received_at', v_row.last_received_at,
        'prompt_hint', v_row.prompt_hint
      ));
      v_last_last_received_at := v_row.last_received_at;
      v_last_source_id := v_row.source_id;
      v_last_agent := v_row.agent;
      v_last_session_id := v_row.session_id;
      v_has_last := true;
    end if;
  end loop;

  if v_count > p_limit and v_has_last then
    v_next_cursor := jsonb_build_object(
      'last_received_at', v_last_last_received_at,
      'source_id', v_last_source_id,
      'agent', v_last_agent,
      'session_id', v_last_session_id
    );
  end if;

  v_result := jsonb_build_object(
    'schema_version', 1,
    'project_id', p_project_id,
    'sessions', v_sessions,
    'next_cursor', v_next_cursor
  );

  if octet_length(v_result::text) > 4194304 then
    raise exception 'page too large' using errcode = '54000';
  end if;

  return v_result;
end;
$$;

revoke execute on function public.project_list_sessions(uuid, integer, jsonb) from public, anon, authenticated;
grant execute on function public.project_list_sessions(uuid, integer, jsonb) to authenticated;

-- Owner-only bounded per-session event read. Filter is authorized by project
-- ownership, then scoped to the named session before paging.
create function public.project_read_session_events(
  p_project_id uuid,
  p_source_id uuid,
  p_agent text,
  p_session_id text,
  p_limit integer default 5,
  p_cursor jsonb default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project_id uuid;
  v_cursor_source_sequence bigint;
  v_cursor_event_id uuid;
  v_cursor_seq_text text;
  v_cursor_seq_numeric numeric;
  v_row record;
  v_events jsonb := '[]'::jsonb;
  v_next_cursor jsonb := null;
  v_count integer := 0;
  v_last_source_sequence bigint;
  v_last_event_id uuid;
  v_has_last boolean := false;
  v_result jsonb;
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  if p_project_id is null or p_source_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  if p_agent is null or p_agent not in ('claude-code', 'codex', 'opencode', 'pi') then
    raise exception 'invalid agent' using errcode = '22023';
  end if;
  if p_session_id is null or char_length(p_session_id) < 1 or char_length(p_session_id) > 256 then
    raise exception 'invalid session_id' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 5 then
    raise exception 'invalid limit' using errcode = '22023';
  end if;

  if p_cursor is not null then
    if jsonb_typeof(p_cursor) is distinct from 'object' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    if jsonb_typeof(p_cursor -> 'source_sequence') is null
       or jsonb_typeof(p_cursor -> 'event_id') is null then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    if exists (
      select 1 from jsonb_object_keys(p_cursor) as k(key)
      where key not in ('source_sequence', 'event_id')
    ) then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    if jsonb_typeof(p_cursor -> 'source_sequence') is distinct from 'number'
       or jsonb_typeof(p_cursor -> 'event_id') is distinct from 'string' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;

    v_cursor_seq_text := (p_cursor -> 'source_sequence')::text;
    if v_cursor_seq_text !~ '^[1-9][0-9]*$' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    v_cursor_seq_numeric := v_cursor_seq_text::numeric;
    if v_cursor_seq_numeric > 9007199254740991::numeric then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    v_cursor_source_sequence := v_cursor_seq_text::bigint;

    if (p_cursor ->> 'event_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    v_cursor_event_id := (p_cursor ->> 'event_id')::uuid;
  end if;

  -- Owner check first; same error for missing/foreign project.
  select p.id into v_project_id
  from public.projects p
  where p.id = p_project_id and p.owner_id = v_owner;
  if v_project_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  for v_row in
    select
      e.project_id,
      e.source_id,
      e.event_id,
      e.source_sequence,
      e.recorded_at,
      e.received_at,
      e.agent,
      e.payload
    from public.project_events e
    where e.project_id = p_project_id
      and e.source_id = p_source_id
      and e.agent = p_agent
      and e.payload ->> 'session_id' = p_session_id
      and (
        p_cursor is null
        or (e.source_sequence, e.event_id) > (v_cursor_source_sequence, v_cursor_event_id)
      )
    order by e.source_sequence asc, e.event_id asc
    limit p_limit + 1
  loop
    v_count := v_count + 1;
    if v_count <= p_limit then
      v_events := v_events || jsonb_build_array(jsonb_build_object(
        'project_id', v_row.project_id,
        'source_id', v_row.source_id,
        'event_id', v_row.event_id,
        'source_sequence', v_row.source_sequence,
        'recorded_at', v_row.recorded_at,
        'received_at', v_row.received_at,
        'agent', v_row.agent,
        'payload', v_row.payload
      ));
      v_last_source_sequence := v_row.source_sequence;
      v_last_event_id := v_row.event_id;
      v_has_last := true;
    end if;
  end loop;

  if v_count > p_limit and v_has_last then
    v_next_cursor := jsonb_build_object(
      'source_sequence', v_last_source_sequence,
      'event_id', v_last_event_id
    );
  end if;

  v_result := jsonb_build_object(
    'schema_version', 1,
    'project_id', p_project_id,
    'source_id', p_source_id,
    'agent', p_agent,
    'session_id', p_session_id,
    'events', v_events,
    'next_cursor', v_next_cursor
  );

  if octet_length(v_result::text) > 4194304 then
    raise exception 'page too large' using errcode = '54000';
  end if;

  return v_result;
end;
$$;

revoke execute on function public.project_read_session_events(uuid, uuid, text, text, integer, jsonb) from public, anon, authenticated;
grant execute on function public.project_read_session_events(uuid, uuid, text, text, integer, jsonb) to authenticated;
