-- Bounded owner-only stored project evidence reads (#159, parent #141).
--
-- Adds an authenticated owner-scoped RPC for deterministic keyset pagination of
-- stored project events. Existing grant/ingest objects remain unchanged. No read
-- authority is granted to anon, source credentials, or direct table access.
--
-- Security model:
-- - RLS remains enabled; no direct table grants to anon/authenticated.
-- - project_read_events is SECURITY DEFINER, search_path='', fully qualified names.
-- - Owner identity comes from auth.uid(); caller-supplied owner IDs are not trusted.
-- - Missing and foreign project IDs fail with the same generic error.
-- - Returned rows are explicit evidence fields only; no credential/hash columns exist.

-- Supports keyset order (project_id, received_at desc, source_id desc, event_id desc).
create index project_events_project_read_page
  on public.project_events (project_id, received_at desc, source_id desc, event_id desc);

create function public.project_read_events(
  p_project_id uuid,
  p_limit integer default 5,
  p_cursor jsonb default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project_id uuid;
  v_limit integer := coalesce(p_limit, 5);
  v_cursor_received_at timestamptz;
  v_cursor_source_id uuid;
  v_cursor_event_id uuid;
  v_cursor_received_at_text text;
  v_row record;
  v_events jsonb := '[]'::jsonb;
  v_next_cursor jsonb := null;
  v_count integer := 0;
  v_last_received_at timestamptz;
  v_last_source_id uuid;
  v_last_event_id uuid;
  v_has_last boolean := false;
  v_result jsonb;
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  if p_project_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 5 then
    raise exception 'invalid limit' using errcode = '22023';
  end if;

  if p_cursor is not null then
    if jsonb_typeof(p_cursor) is distinct from 'object' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    if not (p_cursor ? 'received_at' and p_cursor ? 'source_id' and p_cursor ? 'event_id') then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    if exists (
      select 1 from jsonb_object_keys(p_cursor) as k(key)
      where key not in ('received_at', 'source_id', 'event_id')
    ) then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    if jsonb_typeof(p_cursor -> 'received_at') is distinct from 'string'
       or jsonb_typeof(p_cursor -> 'source_id') is distinct from 'string'
       or jsonb_typeof(p_cursor -> 'event_id') is distinct from 'string' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;

    v_cursor_received_at_text := p_cursor ->> 'received_at';
    -- Require a strict ISO timestamp with explicit timezone and no garbage.
    if v_cursor_received_at_text !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:\d{2})?)$' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    begin
      v_cursor_received_at := v_cursor_received_at_text::timestamptz;
      -- Reject normalized timestamps (leap second / 24:00) by round-tripping the local datetime.
      if to_char(substring(v_cursor_received_at_text from 1 for 19)::timestamp, 'YYYY-MM-DD"T"HH24:MI:SS')
         <> substring(v_cursor_received_at_text from 1 for 19) then
        raise exception 'invalid cursor';
      end if;
    exception when others then
      raise exception 'invalid cursor' using errcode = '22023';
    end;

    if (p_cursor ->> 'source_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    if (p_cursor ->> 'event_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'invalid cursor' using errcode = '22023';
    end if;
    v_cursor_source_id := (p_cursor ->> 'source_id')::uuid;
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
      and (
        p_cursor is null
        or (e.received_at, e.source_id, e.event_id) < (v_cursor_received_at, v_cursor_source_id, v_cursor_event_id)
      )
    order by e.received_at desc, e.source_id desc, e.event_id desc
    limit v_limit + 1
  loop
    v_count := v_count + 1;
    if v_count <= v_limit then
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
      v_last_received_at := v_row.received_at;
      v_last_source_id := v_row.source_id;
      v_last_event_id := v_row.event_id;
      v_has_last := true;
    end if;
  end loop;

  if v_count > v_limit and v_has_last then
    v_next_cursor := jsonb_build_object(
      'received_at', v_last_received_at,
      'source_id', v_last_source_id,
      'event_id', v_last_event_id
    );
  end if;

  v_result := jsonb_build_object(
    'schema_version', 1,
    'project_id', p_project_id,
    'events', v_events,
    'next_cursor', v_next_cursor
  );

  -- Conservative actual encoded-size guard (defense in depth; 5*512KiB payloads
  -- stay well below this bound).
  if octet_length(v_result::text) > 4194304 then
    raise exception 'page too large' using errcode = '54000';
  end if;

  return v_result;
end;
$$;

revoke execute on function public.project_read_events(uuid, integer, jsonb) from public, anon, authenticated;
grant execute on function public.project_read_events(uuid, integer, jsonb) to authenticated;
