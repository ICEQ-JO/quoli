-- Durable owner-only project session review state (#166, parents #141/#144).
--
-- Stores one review decision per project/source/agent/session identity.
-- The decision is anchored to an exact observed evidence revision
-- (event_count, max_source_sequence) over stored project_events. Evidence is
-- append-only; any newly accepted row (including a lower source_sequence that
-- arrives late) changes the revision and reopens review. Idempotent ingest
-- replays do not insert rows, so they do not dirty review.
--
-- Security model:
-- - RLS enabled; no direct table grants to anon/authenticated.
-- - RPCs are SECURITY DEFINER, search_path='', fully qualified names.
-- - Owner identity comes from auth.uid(); caller IDs are not trusted.
-- - Missing/foreign project or source fails with the same generic not-found error.
-- - Revoked source credentials confer no authority; revoked sources' retained
--   history remains reviewable by the owner.
-- - Mutations serialize on the owning project row (same lock order as project_ingest)
--   before revision validation/state mutation.

create table public.project_session_reviews (
  project_id uuid not null references public.projects (id) on delete cascade,
  source_id uuid not null references public.project_sources (id) on delete cascade,
  agent text not null,
  session_id text not null,
  reviewed_event_count bigint,
  reviewed_max_source_sequence bigint,
  reviewed_at timestamptz,
  state_version bigint not null,
  primary key (project_id, source_id, agent, session_id),
  constraint project_session_reviews_agent check (
    agent in ('claude-code', 'codex', 'opencode', 'pi')
  ),
  constraint project_session_reviews_session_id_len check (
    char_length(session_id) between 1 and 256
  ),
  constraint project_session_reviews_state_version check (
    state_version >= 1 and state_version <= 9007199254740991
  ),
  constraint project_session_reviews_count check (
    reviewed_event_count is null
    or (reviewed_event_count >= 1 and reviewed_event_count <= 9007199254740991)
  ),
  constraint project_session_reviews_max_seq check (
    reviewed_max_source_sequence is null
    or (reviewed_max_source_sequence >= 1 and reviewed_max_source_sequence <= 9007199254740991)
  ),
  constraint project_session_reviews_shape check (
    (reviewed_at is null and reviewed_event_count is null and reviewed_max_source_sequence is null)
    or (reviewed_at is not null and reviewed_event_count is not null and reviewed_max_source_sequence is not null)
  )
);

-- Narrow index for session revision lookup (count + max source_sequence).
-- Same name/definition as #164 session index so combined migrations keep one index.
create index if not exists project_events_session_read_page
  on public.project_events (project_id, source_id, agent, ((payload ->> 'session_id')), source_sequence, event_id);

alter table public.project_session_reviews enable row level security;
revoke all on public.project_session_reviews from anon, authenticated;

-- Resolve current owner-owned project and project-owned source. Generic error on any miss.
create function public.project_review_resolve_scope(
  p_project_id uuid,
  p_source_id uuid
)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project_id uuid;
  v_source_id uuid;
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  if p_project_id is null or p_source_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  select p.id into v_project_id
  from public.projects p
  where p.id = p_project_id and p.owner_id = v_owner;
  if v_project_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  select s.id into v_source_id
  from public.project_sources s
  where s.id = p_source_id and s.project_id = p_project_id;
  if v_source_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
end;
$$;

-- Validate shared session identity inputs.
create function public.project_review_validate_identity(
  p_agent text,
  p_session_id text
)
returns void language plpgsql immutable set search_path = '' as $$
begin
  if p_agent is null or p_agent not in ('claude-code', 'codex', 'opencode', 'pi') then
    raise exception 'invalid agent' using errcode = '22023';
  end if;
  if p_session_id is null or char_length(p_session_id) < 1 or char_length(p_session_id) > 256 then
    raise exception 'invalid session_id' using errcode = '22023';
  end if;
end;
$$;

-- Compute current evidence revision for one session identity.
-- Revision is (event_count, max_source_sequence); max is null when count is 0.
create function public.project_review_current_revision(
  p_project_id uuid,
  p_source_id uuid,
  p_agent text,
  p_session_id text,
  out o_event_count bigint,
  out o_max_source_sequence bigint
)
language sql stable set search_path = '' as $$
  select
    count(*)::bigint,
    max(e.source_sequence)::bigint
  from public.project_events e
  where e.project_id = p_project_id
    and e.source_id = p_source_id
    and e.agent = p_agent
    and e.payload ->> 'session_id' = p_session_id;
$$;

create function public.project_review_state_json(
  p_project_id uuid,
  p_source_id uuid,
  p_agent text,
  p_session_id text,
  p_state_version bigint,
  p_current_event_count bigint,
  p_current_max_source_sequence bigint,
  p_reviewed_event_count bigint,
  p_reviewed_max_source_sequence bigint,
  p_reviewed_at timestamptz
)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'schema_version', 1,
    'project_id', p_project_id,
    'source_id', p_source_id,
    'agent', p_agent,
    'session_id', p_session_id,
    'state_version', p_state_version,
    'current_event_count', p_current_event_count,
    'current_max_source_sequence', p_current_max_source_sequence,
    'reviewed_event_count', p_reviewed_event_count,
    'reviewed_max_source_sequence', p_reviewed_max_source_sequence,
    'reviewed_at', p_reviewed_at,
    'is_reviewed', (
      p_reviewed_event_count is not null
      and p_reviewed_max_source_sequence is not null
      and p_reviewed_event_count = p_current_event_count
      and p_reviewed_max_source_sequence = p_current_max_source_sequence
    )
  );
$$;

-- Read current revision + saved decision. Single-statement snapshot (no mutation).
create function public.project_session_review_get(
  p_project_id uuid,
  p_source_id uuid,
  p_agent text,
  p_session_id text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_result jsonb;
begin
  perform public.project_review_resolve_scope(p_project_id, p_source_id);
  perform public.project_review_validate_identity(p_agent, p_session_id);

  select public.project_review_state_json(
    p_project_id, p_source_id, p_agent, p_session_id,
    coalesce(r.state_version, 0),
    rev.o_event_count, rev.o_max_source_sequence,
    r.reviewed_event_count, r.reviewed_max_source_sequence, r.reviewed_at
  )
  into v_result
  from public.project_review_current_revision(p_project_id, p_source_id, p_agent, p_session_id) as rev
  left join public.project_session_reviews r
    on r.project_id = p_project_id
   and r.source_id = p_source_id
   and r.agent = p_agent
   and r.session_id = p_session_id;

  return v_result;
end;
$$;

-- Finish review at the exact observed evidence revision.
-- Requires current state version and exact current revision; rejects stale snapshots.
create function public.project_session_review_finish(
  p_project_id uuid,
  p_source_id uuid,
  p_agent text,
  p_session_id text,
  p_expected_state_version bigint,
  p_expected_event_count bigint,
  p_expected_max_source_sequence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project_id uuid;
  v_source_id uuid;
  v_current_count bigint;
  v_current_max bigint;
  v_row record;
  v_new_version bigint;
  v_now timestamptz := now();
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  if p_project_id is null or p_source_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  perform public.project_review_validate_identity(p_agent, p_session_id);
  if p_expected_state_version is null or p_expected_state_version < 0 or p_expected_state_version > 9007199254740991 then
    raise exception 'invalid expected state version' using errcode = '22023';
  end if;
  if p_expected_event_count is null or p_expected_event_count < 1 or p_expected_event_count > 9007199254740991 then
    raise exception 'invalid expected event count' using errcode = '22023';
  end if;
  if p_expected_max_source_sequence is null or p_expected_max_source_sequence < 1 or p_expected_max_source_sequence > 9007199254740991 then
    raise exception 'invalid expected max source sequence' using errcode = '22023';
  end if;

  -- Lock project row first (same order as project_ingest) to serialize with ingest.
  select p.id into v_project_id
  from public.projects p
  where p.id = p_project_id and p.owner_id = v_owner
  for update;
  if v_project_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  select s.id into v_source_id
  from public.project_sources s
  where s.id = p_source_id and s.project_id = p_project_id;
  if v_source_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  select o_event_count, o_max_source_sequence
  into v_current_count, v_current_max
  from public.project_review_current_revision(p_project_id, p_source_id, p_agent, p_session_id);

  if v_current_count < 1 then
    raise exception 'session not found' using errcode = 'P0002';
  end if;
  if v_current_count is distinct from p_expected_event_count
     or v_current_max is distinct from p_expected_max_source_sequence then
    raise exception 'stale evidence revision' using errcode = '40001';
  end if;

  select r.state_version, r.reviewed_event_count, r.reviewed_max_source_sequence, r.reviewed_at
  into v_row
  from public.project_session_reviews r
  where r.project_id = p_project_id
    and r.source_id = p_source_id
    and r.agent = p_agent
    and r.session_id = p_session_id
  for update;

  if found then
    if v_row.state_version is distinct from p_expected_state_version then
      raise exception 'stale review state' using errcode = '40001';
    end if;
    v_new_version := v_row.state_version + 1;
    update public.project_session_reviews
    set reviewed_event_count = v_current_count,
        reviewed_max_source_sequence = v_current_max,
        reviewed_at = v_now,
        state_version = v_new_version
    where project_id = p_project_id
      and source_id = p_source_id
      and agent = p_agent
      and session_id = p_session_id;
  else
    if p_expected_state_version is distinct from 0 then
      raise exception 'stale review state' using errcode = '40001';
    end if;
    v_new_version := 1;
    insert into public.project_session_reviews (
      project_id, source_id, agent, session_id,
      reviewed_event_count, reviewed_max_source_sequence, reviewed_at, state_version
    ) values (
      p_project_id, p_source_id, p_agent, p_session_id,
      v_current_count, v_current_max, v_now, v_new_version
    );
  end if;

  return public.project_review_state_json(
    p_project_id, p_source_id, p_agent, p_session_id,
    v_new_version,
    v_current_count, v_current_max,
    v_current_count, v_current_max, v_now
  );
end;
$$;

-- Undo review: keeps a tombstone row and increments version (prevents ABA/reset to 0).
create function public.project_session_review_undo(
  p_project_id uuid,
  p_source_id uuid,
  p_agent text,
  p_session_id text,
  p_expected_state_version bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project_id uuid;
  v_source_id uuid;
  v_current_count bigint;
  v_current_max bigint;
  v_row record;
  v_new_version bigint;
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  if p_project_id is null or p_source_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  perform public.project_review_validate_identity(p_agent, p_session_id);
  if p_expected_state_version is null or p_expected_state_version < 1 or p_expected_state_version > 9007199254740991 then
    raise exception 'invalid expected state version' using errcode = '22023';
  end if;

  select p.id into v_project_id
  from public.projects p
  where p.id = p_project_id and p.owner_id = v_owner
  for update;
  if v_project_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  select s.id into v_source_id
  from public.project_sources s
  where s.id = p_source_id and s.project_id = p_project_id;
  if v_source_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  select o_event_count, o_max_source_sequence
  into v_current_count, v_current_max
  from public.project_review_current_revision(p_project_id, p_source_id, p_agent, p_session_id);

  select r.state_version, r.reviewed_event_count, r.reviewed_max_source_sequence, r.reviewed_at
  into v_row
  from public.project_session_reviews r
  where r.project_id = p_project_id
    and r.source_id = p_source_id
    and r.agent = p_agent
    and r.session_id = p_session_id
  for update;

  if not found then
    raise exception 'review state not found' using errcode = 'P0002';
  end if;
  if v_row.state_version is distinct from p_expected_state_version then
    raise exception 'stale review state' using errcode = '40001';
  end if;

  v_new_version := v_row.state_version + 1;
  update public.project_session_reviews
  set reviewed_event_count = null,
      reviewed_max_source_sequence = null,
      reviewed_at = null,
      state_version = v_new_version
  where project_id = p_project_id
    and source_id = p_source_id
    and agent = p_agent
    and session_id = p_session_id;

  return public.project_review_state_json(
    p_project_id, p_source_id, p_agent, p_session_id,
    v_new_version,
    v_current_count, v_current_max,
    null, null, null
  );
end;
$$;

revoke execute on function public.project_review_resolve_scope(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.project_review_validate_identity(text, text) from public, anon, authenticated;
revoke execute on function public.project_review_current_revision(uuid, uuid, text, text) from public, anon, authenticated;
revoke execute on function public.project_review_state_json(uuid, uuid, text, text, bigint, bigint, bigint, bigint, bigint, timestamptz) from public, anon, authenticated;
revoke execute on function public.project_session_review_get(uuid, uuid, text, text) from public, anon, authenticated;
revoke execute on function public.project_session_review_finish(uuid, uuid, text, text, bigint, bigint, bigint) from public, anon, authenticated;
revoke execute on function public.project_session_review_undo(uuid, uuid, text, text, bigint) from public, anon, authenticated;

grant execute on function public.project_session_review_get(uuid, uuid, text, text) to authenticated;
grant execute on function public.project_session_review_finish(uuid, uuid, text, text, bigint, bigint, bigint) to authenticated;
grant execute on function public.project_session_review_undo(uuid, uuid, text, text, bigint) to authenticated;
