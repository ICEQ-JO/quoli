-- Hosted project connections (#138): owner-scoped projects, hashed one-time setup codes,
-- and hashed source-scoped write credentials for future project ingest.
--
-- This migration adds new objects only. Existing team/class/sync-key/link objects and
-- their grants remain unchanged and confer no project-detail authority.
--
-- Security model:
-- - RLS is enabled on every new table; no direct table grants to anon/authenticated.
-- - Codes and credential hashes are never readable by anon/authenticated roles.
-- - SECURITY DEFINER functions use an empty search_path and fully qualified names.
-- - Owner identity comes from auth.uid(); caller-supplied owner IDs are never trusted.

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  name text not null,
  consent text not null,
  created_at timestamptz not null default now(),
  constraint projects_name_length check (char_length(name) between 1 and 120),
  constraint projects_name_trimmed check (name = btrim(name)),
  constraint projects_name_no_control check (name !~ '[[:cntrl:]]'),
  constraint projects_consent check (consent = 'full-project-v1')
);

create index projects_owner_created_at on public.projects (owner_id, created_at desc);

alter table public.projects enable row level security;
revoke all on public.projects from anon, authenticated;

create table public.project_setup_codes (
  code_hash text primary key,
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  consent text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  constraint project_setup_codes_hash_shape check (code_hash ~ '^[0-9a-f]{64}$'),
  constraint project_setup_codes_consent check (consent = 'full-project-v1'),
  constraint project_setup_codes_expiry check (expires_at > created_at)
);

create index project_setup_codes_project_expires_at
  on public.project_setup_codes (project_id, expires_at desc);
create index project_setup_codes_owner_expires_at
  on public.project_setup_codes (owner_id, expires_at desc);

alter table public.project_setup_codes enable row level security;
revoke all on public.project_setup_codes from anon, authenticated;

create table public.project_sources (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  credential_hash text not null unique,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  last_seen_at timestamptz,
  constraint project_sources_hash_shape check (credential_hash ~ '^[0-9a-f]{64}$'),
  constraint project_sources_revoked_after_created check (
    revoked_at is null or revoked_at >= created_at
  )
);

create index project_sources_project_created_at
  on public.project_sources (project_id, created_at desc);
create index project_sources_project_active
  on public.project_sources (project_id)
  where revoked_at is null;

alter table public.project_sources enable row level security;
revoke all on public.project_sources from anon, authenticated;

-- Creates an owner-scoped hosted project. Returns nonsecret identity only.
create function public.project_create(p_name text, p_consent text)
returns table (project_id uuid, name text, consent text, created_at timestamptz)
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_name text := btrim(coalesce(p_name, ''));
  v_count integer;
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  if p_consent is distinct from 'full-project-v1' then
    raise exception 'accept full project storage before creating a project' using errcode = '22023';
  end if;
  if char_length(v_name) < 1 or char_length(v_name) > 120 then
    raise exception 'project name must be 1 to 120 characters' using errcode = '22023';
  end if;
  if v_name ~ '[[:cntrl:]]' then
    raise exception 'project name contains control characters' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('quoli_project_owner'), hashtext(v_owner::text));
  select count(*) into v_count from public.projects where owner_id = v_owner;
  if v_count >= 20 then
    raise exception 'too many projects for this account; delete one first' using errcode = '54000';
  end if;

  return query
  insert into public.projects (owner_id, name, consent)
  values (v_owner, v_name, p_consent)
  returning public.projects.id, public.projects.name, public.projects.consent, public.projects.created_at;
end;
$$;

-- Mints a short-lived one-use setup code for an owner-owned project.
-- The plaintext code is returned once; only its SHA-256 hash is stored.
create function public.project_setup_start(p_project_id uuid, p_consent text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project public.projects;
  v_code text;
  v_expires timestamptz := now() + interval '10 minutes';
  v_pending integer;
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  if p_consent is distinct from 'full-project-v1' then
    raise exception 'accept full project storage before connecting' using errcode = '22023';
  end if;
  select * into v_project
  from public.projects
  where id = p_project_id and owner_id = v_owner
  for update;
  if v_project.id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  if v_project.consent is distinct from p_consent then
    raise exception 'project consent does not match' using errcode = '22023';
  end if;

  delete from public.project_setup_codes
  where project_id = p_project_id and expires_at < now();

  select count(*) into v_pending
  from public.project_setup_codes
  where project_id = p_project_id and expires_at >= now();
  if v_pending >= 3 then
    raise exception 'too many pending setup codes for this project; wait or cancel one'
      using errcode = '54000';
  end if;

  select count(*) into v_pending
  from public.project_sources
  where project_id = p_project_id and revoked_at is null;
  if v_pending >= 25 then
    raise exception 'too many connected sources for this project; revoke one first'
      using errcode = '54000';
  end if;

  v_code := 'qc_' || encode(extensions.gen_random_bytes(24), 'hex');
  insert into public.project_setup_codes (code_hash, project_id, owner_id, consent, expires_at)
  values (
    encode(extensions.digest(v_code, 'sha256'), 'hex'),
    p_project_id,
    v_owner,
    p_consent,
    v_expires
  );
  return jsonb_build_object('code', v_code, 'expires_at', v_expires);
end;
$$;

-- Cancels pending setup codes for an owner-owned project.
create function public.project_setup_cancel(p_project_id uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project_id uuid;
  v_count integer;
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  select id into v_project_id
  from public.projects
  where id = p_project_id and owner_id = v_owner
  for update;
  if v_project_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  delete from public.project_setup_codes
  where project_id = p_project_id and owner_id = v_owner and expires_at >= now();
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Exchanges a one-time setup code for a source-scoped write credential.
-- The code conveys the approved write grant; no account login is required.
-- Returns exactly one JSON object: {project_id, source_id, project_name, credential}.
create function public.project_exchange(p_project_id uuid, p_code text, p_consent text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_code_hash text;
  v_match record;
  v_code_row record;
  v_project_name text;
  v_credential text;
  v_source_id uuid;
  v_active_sources integer;
begin
  if p_consent is distinct from 'full-project-v1' then
    raise exception 'accept full project storage before connecting' using errcode = '22023';
  end if;
  if p_project_id is null or p_code is null or p_code !~ '^qc_[0-9a-f]{48}$' then
    raise exception 'setup code is invalid, expired, or was already used' using errcode = 'P0002';
  end if;

  v_code_hash := encode(extensions.digest(p_code, 'sha256'), 'hex');

  -- Verify a live matching code before taking a project lock, so anonymous callers
  -- with wrong/guessed codes cannot lock unrelated projects.
  select project_id, owner_id
  into v_match
  from public.project_setup_codes
  where code_hash = v_code_hash
    and project_id = p_project_id
    and consent = p_consent
    and expires_at >= now();
  if v_match.project_id is null then
    raise exception 'setup code is invalid, expired, or was already used' using errcode = 'P0002';
  end if;

  -- Serialize source admission/cap checks on the owning project row.
  select p.name into v_project_name
  from public.projects p
  where p.id = v_match.project_id
    and p.owner_id = v_match.owner_id
  for update;
  if v_project_name is null then
    raise exception 'setup code is invalid, expired, or was already used' using errcode = 'P0002';
  end if;

  delete from public.project_setup_codes
  where code_hash = v_code_hash
    and project_id = p_project_id
    and consent = p_consent
    and expires_at >= now()
  returning project_id, owner_id into v_code_row;

  if v_code_row.project_id is null then
    raise exception 'setup code is invalid, expired, or was already used' using errcode = 'P0002';
  end if;

  select count(*) into v_active_sources
  from public.project_sources
  where project_id = v_code_row.project_id and revoked_at is null;
  if v_active_sources >= 25 then
    raise exception 'too many connected sources for this project; revoke one first'
      using errcode = '54000';
  end if;

  select count(*) into v_active_sources
  from public.project_sources
  where project_id = v_code_row.project_id;
  if v_active_sources >= 100 then
    raise exception 'too many source records for this project; contact support'
      using errcode = '54000';
  end if;

  v_credential := 'qp_' || encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.project_sources (project_id, credential_hash)
  values (v_code_row.project_id, encode(extensions.digest(v_credential, 'sha256'), 'hex'))
  returning id into v_source_id;

  return jsonb_build_object(
    'project_id', v_code_row.project_id,
    'source_id', v_source_id,
    'project_name', v_project_name,
    'credential', v_credential
  );
end;
$$;

-- Revokes a source's future ingest authority. Owner only; no evidence deletion.
create function public.project_source_revoke(p_project_id uuid, p_source_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project_id uuid;
  v_revoked boolean;
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  select id into v_project_id
  from public.projects
  where id = p_project_id and owner_id = v_owner
  for update;
  if v_project_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  update public.project_sources
  set revoked_at = now()
  where id = p_source_id
    and project_id = p_project_id
    and revoked_at is null;
  v_revoked := found;
  if not v_revoked then
    if not exists (
      select 1 from public.project_sources where id = p_source_id and project_id = p_project_id
    ) then
      raise exception 'source not found' using errcode = 'P0002';
    end if;
  end if;
  return v_revoked;
end;
$$;

-- Lists owner projects with nonsecret source connection states.
create function public.project_list()
returns table (
  project_id uuid,
  name text,
  created_at timestamptz,
  source_count bigint,
  active_source_count bigint,
  last_source_connected_at timestamptz
)
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  return query
  select
    p.id as project_id,
    p.name,
    p.created_at,
    count(s.id) as source_count,
    count(s.id) filter (where s.revoked_at is null) as active_source_count,
    max(s.created_at) as last_source_connected_at
  from public.projects p
  left join public.project_sources s on s.project_id = p.id
  where p.owner_id = auth.uid()
  group by p.id, p.name, p.created_at
  order by p.created_at desc;
end;
$$;

-- Shows owner-visible nonsecret project status and source states.
-- State is "connected" or "revoked"; capture readiness is reported elsewhere later.
create function public.project_status(p_project_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project record;
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  select p.id, p.name, p.created_at
  into v_project
  from public.projects p
  where p.id = p_project_id and p.owner_id = v_owner;
  if v_project.id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  return jsonb_build_object(
    'project_id', v_project.id,
    'name', v_project.name,
    'created_at', v_project.created_at,
    'sources', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'source_id', s.id,
          'state', case when s.revoked_at is null then 'connected' else 'revoked' end,
          'created_at', s.created_at,
          'revoked_at', s.revoked_at,
          'last_seen_at', s.last_seen_at
        )
        order by s.created_at desc
      )
      from public.project_sources s
      where s.project_id = v_project.id
    ), '[]'::jsonb)
  );
end;
$$;

revoke execute on function public.project_create(text, text) from public, anon;
revoke execute on function public.project_setup_start(uuid, text) from public, anon;
revoke execute on function public.project_setup_cancel(uuid) from public, anon;
revoke execute on function public.project_exchange(uuid, text, text) from public, anon;
revoke execute on function public.project_source_revoke(uuid, uuid) from public, anon;
revoke execute on function public.project_list() from public, anon;
revoke execute on function public.project_status(uuid) from public, anon;

grant execute on function public.project_create(text, text) to authenticated;
grant execute on function public.project_setup_start(uuid, text) to authenticated;
grant execute on function public.project_setup_cancel(uuid) to authenticated;
grant execute on function public.project_exchange(uuid, text, text) to anon, authenticated;
grant execute on function public.project_source_revoke(uuid, uuid) to authenticated;
grant execute on function public.project_list() to authenticated;
grant execute on function public.project_status(uuid) to authenticated;
