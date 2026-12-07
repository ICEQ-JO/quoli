-- Scoped idempotent project event receiver (#153, parent #140).
--
-- Adds a source-scoped append path for redacted project evidence batches.
-- Existing project grant objects and policies remain unchanged. No read API.
--
-- Security model:
-- - RLS enabled; no direct table grants to anon/authenticated.
-- - project_ingest is SECURITY DEFINER, search_path='', fully qualified names.
-- - Credential is verified by SHA-256 hash against project_sources; raw
--   credentials/secrets are never stored, logged, or returned in errors.
-- - All source input is untrusted data; it is validated and never executed.
-- - Ingest and revoke serialize on the owning project row lock.

create table public.project_events (
  project_id uuid not null references public.projects (id) on delete cascade,
  source_id uuid not null references public.project_sources (id) on delete cascade,
  event_id uuid not null,
  source_sequence bigint not null,
  recorded_at timestamptz not null,
  received_at timestamptz not null default now(),
  agent text not null,
  payload jsonb not null,
  primary key (source_id, event_id),
  constraint project_events_source_sequence_unique unique (source_id, source_sequence),
  constraint project_events_sequence_positive check (source_sequence > 0 and source_sequence <= 9007199254740991),
  constraint project_events_agent check (agent in ('claude-code', 'codex', 'opencode', 'pi')),
  constraint project_events_payload_object check (jsonb_typeof(payload) = 'object')
);

create index project_events_project_received_at
  on public.project_events (project_id, received_at desc);

alter table public.project_events enable row level security;
revoke all on public.project_events from anon, authenticated;

-- Best-effort server-side masking of common secret shapes. Mirrors
-- server/redact.ts patterns (qk/qp/qc included). Returns [redacted] so
-- replacement does not corrupt JSON structure.
create function public.project_redact_text(value text)
returns text language sql immutable strict parallel safe set search_path = '' as $$
  select regexp_replace(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          regexp_replace(
            regexp_replace(value,
              'qk_[0-9a-f]{48}|qp_[0-9a-f]{64}|qc_[0-9a-f]{48}',
              '[redacted]', 'g'),
            'sk-[A-Za-z0-9_-]{20,}',
            '[redacted]', 'g'),
          '(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}',
          '[redacted]', 'g'),
        'AKIA[0-9A-Z]{16}',
        '[redacted]', 'g'),
      'xox[abprs]-[A-Za-z0-9-]{10,}',
      '[redacted]', 'g'),
    '-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----',
    '[redacted]', 'g');
$$;

-- Recursively redact string values only; keys and JSON structure are preserved.
create function public.project_redact_json(value jsonb)
returns jsonb language sql immutable strict parallel safe set search_path = '' as $$
  select case jsonb_typeof(value)
    when 'string' then to_jsonb(public.project_redact_text(value #>> '{}'))
    when 'array' then coalesce((
      select jsonb_agg(public.project_redact_json(elem))
      from jsonb_array_elements(value) as elem
    ), '[]'::jsonb)
    when 'object' then coalesce((
      select jsonb_object_agg(key, public.project_redact_json(val))
      from jsonb_each(value) as e(key, val)
    ), '{}'::jsonb)
    else value
  end;
$$;

-- Accepts a source-authorized batch of redacted project evidence. Whole batch is
-- atomic: all events are validated before any append. Replays of identical
-- normalized records are acknowledged; conflicting ID/sequence reuse is rejected.
create function public.project_ingest(
  p_project_id uuid,
  p_source_id uuid,
  p_credential text,
  p_batch jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_cred_hash text;
  v_source_project uuid;
  v_project_id uuid;
  v_batch_text text;
  v_event jsonb;
  v_events jsonb;
  v_event_id uuid;
  v_seq bigint;
  v_recorded_at timestamptz;
  v_agent text;
  v_payload jsonb;
  v_redacted jsonb;
  v_seq_text text;
  v_now timestamptz := now();
  v_seen_ids uuid[] := array[]::uuid[];
  v_seen_seqs bigint[] := array[]::bigint[];
  v_event_ids uuid[] := array[]::uuid[];
  v_seqs bigint[] := array[]::bigint[];
  v_recorded_ats timestamptz[] := array[]::timestamptz[];
  v_agents text[] := array[]::text[];
  v_payloads jsonb[] := array[]::jsonb[];
  v_ack uuid[] := array[]::uuid[];
  v_existing record;
  v_by_seq record;
  v_i integer;
  v_len integer;
begin
  if p_project_id is null or p_source_id is null then
    raise exception 'invalid request' using errcode = '22023';
  end if;
  if p_credential is null or p_credential !~ '^qp_[0-9a-f]{64}$' then
    raise exception 'invalid project source credential' using errcode = '28000';
  end if;
  if p_batch is null or jsonb_typeof(p_batch) is distinct from 'object' then
    raise exception 'invalid batch' using errcode = '22023';
  end if;

  -- Conservative server bound before deep validation (jsonb::text adds whitespace).
  v_batch_text := p_batch::text;
  if octet_length(v_batch_text) > 1048576 then
    raise exception 'batch too large' using errcode = '22023';
  end if;

  -- Top-level shape: only schema_version and events, both required.
  if not (p_batch ? 'schema_version' and p_batch ? 'events') then
    raise exception 'invalid batch' using errcode = '22023';
  end if;
  if not (select bool_and(key in ('schema_version', 'events'))
          from jsonb_object_keys(p_batch) as t(key)) then
    raise exception 'invalid batch' using errcode = '22023';
  end if;
  if jsonb_typeof(p_batch -> 'schema_version') is distinct from 'number'
     or (p_batch ->> 'schema_version') is distinct from '1' then
    raise exception 'unsupported schema version' using errcode = '22023';
  end if;
  if jsonb_typeof(p_batch -> 'events') is distinct from 'array' then
    raise exception 'invalid batch' using errcode = '22023';
  end if;
  v_events := p_batch -> 'events';
  v_len := jsonb_array_length(v_events);
  if v_len < 1 or v_len > 100 then
    raise exception 'invalid batch size' using errcode = '22023';
  end if;

  -- Authenticate before taking the project lock.
  v_cred_hash := encode(extensions.digest(p_credential, 'sha256'), 'hex');
  select s.project_id into v_source_project
  from public.project_sources s
  where s.id = p_source_id
    and s.project_id = p_project_id
    and s.credential_hash = v_cred_hash
    and s.revoked_at is null;
  if v_source_project is null then
    raise exception 'invalid project source credential' using errcode = '28000';
  end if;

  -- Serialize with revoke/exchange on the owning project row, then revalidate.
  select p.id into v_project_id
  from public.projects p
  where p.id = p_project_id
  for update;
  if v_project_id is null then
    raise exception 'invalid project source credential' using errcode = '28000';
  end if;

  select s.project_id into v_source_project
  from public.project_sources s
  where s.id = p_source_id
    and s.project_id = p_project_id
    and s.credential_hash = v_cred_hash
    and s.revoked_at is null;
  if v_source_project is null then
    raise exception 'invalid project source credential' using errcode = '28000';
  end if;

  -- Validate all events before any append/conflict check.
  for v_i in 0 .. v_len - 1 loop
    v_event := v_events -> v_i;
    if jsonb_typeof(v_event) is distinct from 'object' then
      raise exception 'invalid event' using errcode = '22023';
    end if;
    if not (select bool_and(key in ('event_id', 'source_sequence', 'recorded_at', 'agent', 'payload'))
            from jsonb_object_keys(v_event) as t(key)) then
      raise exception 'invalid event' using errcode = '22023';
    end if;
    if not (v_event ? 'event_id' and v_event ? 'source_sequence' and v_event ? 'recorded_at'
            and v_event ? 'agent' and v_event ? 'payload') then
      raise exception 'invalid event' using errcode = '22023';
    end if;

    if jsonb_typeof(v_event -> 'event_id') is distinct from 'string'
       or (v_event ->> 'event_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'invalid event_id' using errcode = '22023';
    end if;
    v_event_id := (v_event ->> 'event_id')::uuid;

    if jsonb_typeof(v_event -> 'source_sequence') is distinct from 'number' then
      raise exception 'invalid source_sequence' using errcode = '22023';
    end if;
    v_seq_text := (v_event -> 'source_sequence')::text;
    if v_seq_text !~ '^[1-9][0-9]*$' then
      raise exception 'invalid source_sequence' using errcode = '22023';
    end if;
    if (v_seq_text::numeric) > 9007199254740991::numeric then
      raise exception 'invalid source_sequence' using errcode = '22023';
    end if;
    v_seq := v_seq_text::bigint;

    if jsonb_typeof(v_event -> 'recorded_at') is distinct from 'string' then
      raise exception 'invalid recorded_at' using errcode = '22023';
    end if;
    -- Require full ISO timestamp with explicit Z or numeric offset; reject bare/local/garbage forms.
    if (v_event ->> 'recorded_at') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$' then
      raise exception 'invalid recorded_at' using errcode = '22023';
    end if;
    begin
      v_recorded_at := (v_event ->> 'recorded_at')::timestamptz;
      -- Reject Postgres normalization (24:00:00, leap second) by round-tripping the local datetime.
      if to_char(substring((v_event ->> 'recorded_at') from 1 for 19)::timestamp, 'YYYY-MM-DD"T"HH24:MI:SS')
         <> substring((v_event ->> 'recorded_at') from 1 for 19) then
        raise exception 'invalid recorded_at';
      end if;
    exception when others then
      raise exception 'invalid recorded_at' using errcode = '22023';
    end;

    if jsonb_typeof(v_event -> 'agent') is distinct from 'string'
       or (v_event ->> 'agent') not in ('claude-code', 'codex', 'opencode', 'pi') then
      raise exception 'invalid agent' using errcode = '22023';
    end if;
    v_agent := v_event ->> 'agent';

    v_payload := v_event -> 'payload';
    if jsonb_typeof(v_payload) is distinct from 'object' then
      raise exception 'invalid payload' using errcode = '22023';
    end if;
    if octet_length(v_payload::text) > 524288 then
      raise exception 'payload too large' using errcode = '22023';
    end if;
    if jsonb_typeof(v_payload -> 'session_id') is distinct from 'string'
       or char_length(v_payload ->> 'session_id') < 1
       or char_length(v_payload ->> 'session_id') > 256 then
      raise exception 'invalid payload' using errcode = '22023';
    end if;
    if jsonb_typeof(v_payload -> 'hook_event_name') is distinct from 'string'
       or char_length(v_payload ->> 'hook_event_name') < 1
       or char_length(v_payload ->> 'hook_event_name') > 80 then
      raise exception 'invalid payload' using errcode = '22023';
    end if;
    if jsonb_typeof(v_payload -> 'cwd') is distinct from 'string'
       or (v_payload ->> 'cwd') is distinct from '.' then
      raise exception 'invalid payload' using errcode = '22023';
    end if;
    if v_payload ? 'transcript_path' or v_payload ? 'agent_transcript_path' then
      raise exception 'invalid payload' using errcode = '22023';
    end if;

    if v_event_id = any(v_seen_ids) or v_seq = any(v_seen_seqs) then
      raise exception 'duplicate event in batch' using errcode = '22023';
    end if;
    v_seen_ids := array_append(v_seen_ids, v_event_id);
    v_seen_seqs := array_append(v_seen_seqs, v_seq);

    -- Normalize/redact before conflict comparison and persistence.
    v_redacted := public.project_redact_json(v_payload);
    v_event_ids := array_append(v_event_ids, v_event_id);
    v_seqs := array_append(v_seqs, v_seq);
    v_recorded_ats := array_append(v_recorded_ats, v_recorded_at);
    v_agents := array_append(v_agents, v_agent);
    v_payloads := array_append(v_payloads, v_redacted);
  end loop;

  -- Conflict checks and inserts after full validation.
  for v_i in 1 .. array_length(v_event_ids, 1) loop
    v_event_id := v_event_ids[v_i];
    v_seq := v_seqs[v_i];
    v_recorded_at := v_recorded_ats[v_i];
    v_agent := v_agents[v_i];
    v_redacted := v_payloads[v_i];

    v_existing := null;
    v_by_seq := null;
    select event_id, source_sequence, recorded_at, agent, payload
    into v_existing
    from public.project_events
    where source_id = p_source_id and event_id = v_event_id;

    select event_id, source_sequence, recorded_at, agent, payload
    into v_by_seq
    from public.project_events
    where source_id = p_source_id and source_sequence = v_seq;

    if v_existing.event_id is not null and v_by_seq.event_id is not null
       and v_existing.event_id <> v_by_seq.event_id then
      raise exception 'conflicting event' using errcode = '22023';
    end if;

    if v_existing.event_id is not null then
      if v_existing.source_sequence <> v_seq
         or v_existing.recorded_at <> v_recorded_at
         or v_existing.agent <> v_agent
         or v_existing.payload <> v_redacted then
        raise exception 'conflicting event' using errcode = '22023';
      end if;
      -- identical replay by event_id
    elsif v_by_seq.event_id is not null then
      raise exception 'conflicting event' using errcode = '22023';
    else
      insert into public.project_events (
        project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload
      ) values (
        p_project_id, p_source_id, v_event_id, v_seq, v_recorded_at, v_now, v_agent, v_redacted
      );
    end if;

    v_ack := array_append(v_ack, v_event_id);
  end loop;

  update public.project_sources
  set last_seen_at = v_now
  where id = p_source_id and project_id = p_project_id;

  return jsonb_build_object(
    'schema_version', 1,
    'project_id', p_project_id,
    'source_id', p_source_id,
    'acknowledged', to_jsonb(v_ack)
  );
end;
$$;

revoke execute on function public.project_redact_text(text) from public, anon, authenticated;
revoke execute on function public.project_redact_json(jsonb) from public, anon, authenticated;
revoke execute on function public.project_ingest(uuid, uuid, text, jsonb) from public, anon, authenticated;

grant execute on function public.project_ingest(uuid, uuid, text, jsonb) to anon, authenticated;
