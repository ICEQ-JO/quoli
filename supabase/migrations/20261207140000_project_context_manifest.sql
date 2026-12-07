-- Project context manifest metadata publish/read (#177, parent #142).
--
-- First durable Slice A only: immutable revision inventory metadata for one
-- source checkout. No file bytes, no blob storage, no hosted lens behavior.
--
-- Security model:
-- - RLS enabled; no direct table grants to anon/authenticated.
-- - Functions are SECURITY DEFINER, search_path='', fully qualified names.
-- - Publish uses source credential hash auth and serializes on the owning
--   project row (same lock order as revoke/ingest).
-- - Read uses auth.uid() owner scope; no source credential authority.
-- - Input is untrusted data: validated, never executed.

create table public.project_context_revisions (
  project_id uuid not null references public.projects (id) on delete cascade,
  source_id uuid not null references public.project_sources (id) on delete cascade,
  revision_id uuid not null default gen_random_uuid(),
  revision_digest text not null,
  root_kind text not null,
  head_commit text,
  worktree_state text not null,
  policy_version text not null,
  manifest jsonb not null,
  file_count integer not null,
  admitted_count integer not null,
  omission_count integer not null,
  total_bytes bigint not null,
  client_recorded_at timestamptz not null,
  client_sequence bigint not null,
  received_at timestamptz not null default now(),
  primary key (project_id, source_id, revision_id),
  constraint project_context_revisions_source_sequence_unique
    unique (project_id, source_id, client_sequence),
  constraint project_context_revisions_digest_shape
    check (revision_digest ~ '^sha256:[0-9a-f]{64}$'),
  constraint project_context_revisions_root_kind
    check (root_kind = 'git-checkout'),
  constraint project_context_revisions_head_commit_shape
    check (head_commit is null or head_commit ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
  constraint project_context_revisions_worktree_state
    check (worktree_state in ('clean', 'dirty', 'unknown')),
  constraint project_context_revisions_policy_version
    check (policy_version = 'project-context-manifest-v1'),
  constraint project_context_revisions_manifest_object
    check (jsonb_typeof(manifest) = 'object'),
  constraint project_context_revisions_file_count
    check (file_count >= 0 and file_count <= 5000),
  constraint project_context_revisions_admitted_count
    check (admitted_count >= 0 and admitted_count <= 5000),
  constraint project_context_revisions_omission_count
    check (omission_count >= 0 and omission_count <= 5000),
  constraint project_context_revisions_counts_match
    check (file_count = admitted_count + omission_count),
  constraint project_context_revisions_total_bytes
    check (total_bytes >= 0 and total_bytes <= 536870912),
  constraint project_context_revisions_client_sequence
    check (client_sequence >= 1 and client_sequence <= 9007199254740991),
  constraint project_context_revisions_client_recorded_at_finite
    check (isfinite(client_recorded_at)),
  constraint project_context_revisions_received_at_finite
    check (isfinite(received_at))
);

create index project_context_revisions_source_latest
  on public.project_context_revisions (project_id, source_id, client_sequence desc);
create index project_context_revisions_project
  on public.project_context_revisions (project_id);

alter table public.project_context_revisions enable row level security;
revoke all on public.project_context_revisions from anon, authenticated;

-- Validate a manifest path (repo-relative POSIX) and return its basename.
-- Rejects control chars, backslash, colon, leading slash, empty/./.. segments.
create function public.project_context_validate_path(p_path text)
returns text language plpgsql immutable set search_path = '' as $$
declare
  v_len integer;
  v_seg text;
  v_parts text[];
  v_basename text;
begin
  if p_path is null or jsonb_typeof(to_jsonb(p_path)) <> 'string' then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
  v_len := char_length(p_path);
  if v_len < 1 or v_len > 512 then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
  if p_path ~ '[\x00-\x1f\x7f\\:]' or p_path like '/%' then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
  v_parts := string_to_array(p_path, '/');
  if array_length(v_parts, 1) is null then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
  foreach v_seg in array v_parts loop
    if v_seg = '' or v_seg = '.' or v_seg = '..' then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
  end loop;
  v_basename := v_parts[array_length(v_parts, 1)];
  return v_basename;
end;
$$;

-- V1 sensitive-name policy (case-insensitive). Applied to admitted paths and old_path.
create function public.project_context_sensitive_name(p_path text)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  v_parts text[];
  v_seg text;
  v_base text;
  v_lower text;
begin
  v_parts := string_to_array(p_path, '/');
  foreach v_seg in array v_parts loop
    if lower(v_seg) = '.git' then
      return true;
    end if;
  end loop;
  v_base := v_parts[array_length(v_parts, 1)];
  v_lower := lower(v_base);
  if v_lower like '.env%' then return true; end if;
  if v_lower like 'id_rsa%' then return true; end if;
  if v_lower like 'id_ed25519%' then return true; end if;
  if v_lower in ('credentials', 'credentials.json', 'secrets', 'secrets.json') then return true; end if;
  if v_lower like '%.pem' or v_lower like '%.key' or v_lower like '%.p12' or v_lower like '%.pfx' then return true; end if;
  return false;
end;
$$;

-- Reject path strings that would be masked by best-effort redaction.
create function public.project_context_reject_redacted_path(p_path text)
returns void language plpgsql immutable set search_path = '' as $$
begin
  if public.project_redact_text(p_path) is distinct from p_path then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
end;
$$;

revoke execute on function public.project_context_validate_path(text) from public, anon, authenticated;
revoke execute on function public.project_context_sensitive_name(text) from public, anon, authenticated;
revoke execute on function public.project_context_reject_redacted_path(text) from public, anon, authenticated;

create function public.project_context_publish_manifest(
  p_project_id uuid,
  p_source_id uuid,
  p_credential text,
  p_manifest jsonb,
  p_client_sequence bigint,
  p_client_recorded_at timestamptz
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_cred_hash text;
  v_source_project uuid;
  v_project_id uuid;
  v_revoked_at timestamptz;
  v_now timestamptz := now();
  v_manifest_text text;
  v_files jsonb;
  v_omissions jsonb;
  v_file jsonb;
  v_omission jsonb;
  v_path text;
  v_old_path text;
  v_kind text;
  v_blob_sha text;
  v_size_bytes integer;
  v_text boolean;
  v_reason text;
  v_prev_path text;
  v_seen_paths text[] := array[]::text[];
  v_file_count integer;
  v_admitted_count integer;
  v_omission_count integer;
  v_total_bytes bigint := 0;
  v_canonical text;
  v_digest text;
  v_files_canon jsonb := '[]'::jsonb;
  v_omissions_canon jsonb := '[]'::jsonb;
  v_i integer;
  v_len integer;
  v_existing record;
  v_inserted record;
  v_source_count integer;
  v_project_count integer;
  v_project_bytes bigint;
begin
  if p_project_id is null or p_source_id is null then
    raise exception 'invalid request' using errcode = '22023';
  end if;
  if p_credential is null or p_credential !~ '^qp_[0-9a-f]{64}$' then
    raise exception 'invalid project source credential' using errcode = '28000';
  end if;
  if p_client_sequence is null or p_client_sequence < 1 or p_client_sequence > 9007199254740991 then
    raise exception 'invalid client_sequence' using errcode = '22023';
  end if;
  if p_client_recorded_at is null or not isfinite(p_client_recorded_at) then
    raise exception 'invalid client_recorded_at' using errcode = '22023';
  end if;
  if p_manifest is null or jsonb_typeof(p_manifest) <> 'object' then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;

  v_manifest_text := p_manifest::text;
  if octet_length(v_manifest_text) > 1048576 then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;

  -- Exact top-level keys.
  if exists (
    select 1 from jsonb_object_keys(p_manifest) as k(key)
    where key not in ('schema_version', 'policy_version', 'root_kind', 'head_commit', 'worktree_state', 'files', 'omissions')
  ) then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
  if not (p_manifest ? 'schema_version' and p_manifest ? 'policy_version' and p_manifest ? 'root_kind'
      and p_manifest ? 'head_commit' and p_manifest ? 'worktree_state' and p_manifest ? 'files' and p_manifest ? 'omissions') then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
  if jsonb_typeof(p_manifest -> 'schema_version') <> 'number' or (p_manifest ->> 'schema_version') <> '1' then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
  if jsonb_typeof(p_manifest -> 'policy_version') <> 'string' or p_manifest ->> 'policy_version' <> 'project-context-manifest-v1' then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
  if jsonb_typeof(p_manifest -> 'root_kind') <> 'string' or p_manifest ->> 'root_kind' <> 'git-checkout' then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
  if not ((p_manifest -> 'head_commit') = 'null'::jsonb
      or (jsonb_typeof(p_manifest -> 'head_commit') = 'string' and p_manifest ->> 'head_commit' ~ '^[0-9a-f]{40}([0-9a-f]{24})?$')) then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
  if jsonb_typeof(p_manifest -> 'worktree_state') <> 'string'
     or p_manifest ->> 'worktree_state' not in ('clean', 'dirty', 'unknown') then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;
  if jsonb_typeof(p_manifest -> 'files') <> 'array' or jsonb_typeof(p_manifest -> 'omissions') <> 'array' then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;

  v_files := p_manifest -> 'files';
  v_omissions := p_manifest -> 'omissions';
  v_admitted_count := jsonb_array_length(v_files);
  v_omission_count := jsonb_array_length(v_omissions);
  v_file_count := v_admitted_count + v_omission_count;
  if v_file_count > 5000 then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;

  -- Validate admitted files (sorted by path, unique).
  v_prev_path := null;
  for v_i in 0 .. v_admitted_count - 1 loop
    v_file := v_files -> v_i;
    if jsonb_typeof(v_file) <> 'object' then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    if exists (
      select 1 from jsonb_object_keys(v_file) as k(key)
      where key not in ('path', 'kind', 'blob_sha', 'size_bytes', 'text', 'old_path')
    ) then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    if not (v_file ? 'path' and v_file ? 'kind' and v_file ? 'blob_sha' and v_file ? 'size_bytes' and v_file ? 'text' and v_file ? 'old_path') then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    if jsonb_typeof(v_file -> 'path') <> 'string' then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    v_path := v_file ->> 'path';
    perform public.project_context_validate_path(v_path);
    perform public.project_context_reject_redacted_path(v_path);
    if public.project_context_sensitive_name(v_path) then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    if v_prev_path is not null and not (v_prev_path < v_path collate "C") then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    v_prev_path := v_path;
    v_seen_paths := array_append(v_seen_paths, v_path);

    if jsonb_typeof(v_file -> 'kind') <> 'string'
       or v_file ->> 'kind' not in ('tracked','untracked','modified','added','deleted','renamed','conflicted','typechange') then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    v_kind := v_file ->> 'kind';

    if not ((v_file -> 'blob_sha') = 'null'::jsonb
        or (jsonb_typeof(v_file -> 'blob_sha') = 'string' and v_file ->> 'blob_sha' ~ '^[0-9a-f]{40}([0-9a-f]{24})?$')) then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    v_blob_sha := case when (v_file -> 'blob_sha') = 'null'::jsonb then null else v_file ->> 'blob_sha' end;

    if jsonb_typeof(v_file -> 'size_bytes') <> 'number' then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    v_size_bytes := (v_file ->> 'size_bytes')::integer;
    if v_size_bytes < 0 or v_size_bytes > 524288 then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    -- ensure integer (no decimal)
    if (v_file ->> 'size_bytes') <> v_size_bytes::text then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;

    if jsonb_typeof(v_file -> 'text') <> 'boolean' then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    v_text := (v_file ->> 'text')::boolean;

    -- old_path rules
    if v_kind = 'renamed' then
      if jsonb_typeof(v_file -> 'old_path') <> 'string' then
        raise exception 'invalid manifest' using errcode = '22023';
      end if;
      v_old_path := v_file ->> 'old_path';
      perform public.project_context_validate_path(v_old_path);
      perform public.project_context_reject_redacted_path(v_old_path);
      if public.project_context_sensitive_name(v_old_path) then
        raise exception 'invalid manifest' using errcode = '22023';
      end if;
    else
      if not ((v_file -> 'old_path') = 'null'::jsonb) then
        raise exception 'invalid manifest' using errcode = '22023';
      end if;
      v_old_path := null;
    end if;

    if v_kind = 'deleted' then
      if v_text <> false or v_size_bytes <> 0 or v_blob_sha is not null then
        raise exception 'invalid manifest' using errcode = '22023';
      end if;
    else
      if v_text <> true then
        raise exception 'invalid manifest' using errcode = '22023';
      end if;
    end if;

    v_total_bytes := v_total_bytes + v_size_bytes;
    if v_total_bytes > 536870912 then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;

    v_files_canon := v_files_canon || jsonb_build_array(jsonb_build_object(
      'blob_sha', v_blob_sha,
      'kind', v_kind,
      'old_path', v_old_path,
      'path', v_path,
      'size_bytes', v_size_bytes,
      'text', v_text
    ));
  end loop;

  -- Validate omissions (sorted by path, unique, disjoint from files).
  v_prev_path := null;
  for v_i in 0 .. v_omission_count - 1 loop
    v_omission := v_omissions -> v_i;
    if jsonb_typeof(v_omission) <> 'object' then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    if exists (
      select 1 from jsonb_object_keys(v_omission) as k(key)
      where key not in ('path', 'reason')
    ) then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    if not (v_omission ? 'path' and v_omission ? 'reason') then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    if jsonb_typeof(v_omission -> 'path') <> 'string' or jsonb_typeof(v_omission -> 'reason') <> 'string' then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    v_path := v_omission ->> 'path';
    perform public.project_context_validate_path(v_path);
    perform public.project_context_reject_redacted_path(v_path);
    v_reason := v_omission ->> 'reason';
    if v_reason not in ('sensitive_name','outside_root','symlink','binary','oversized','unreadable','git_metadata','excluded_policy') then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    if v_prev_path is not null and not (v_prev_path < v_path collate "C") then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    v_prev_path := v_path;
    if v_path = any(v_seen_paths) then
      raise exception 'invalid manifest' using errcode = '22023';
    end if;
    v_omissions_canon := v_omissions_canon || jsonb_build_array(jsonb_build_object(
      'path', v_path,
      'reason', v_reason
    ));
  end loop;

  -- Canonical manifest (jsonb key order is deterministic/sorted).
  v_canonical := jsonb_build_object(
    'files', v_files_canon,
    'head_commit', case when (p_manifest -> 'head_commit') = 'null'::jsonb then null else p_manifest ->> 'head_commit' end,
    'omissions', v_omissions_canon,
    'policy_version', 'project-context-manifest-v1',
    'root_kind', 'git-checkout',
    'schema_version', 1,
    'worktree_state', p_manifest ->> 'worktree_state'
  )::text;
  v_digest := 'sha256:' || encode(extensions.digest(v_canonical, 'sha256'), 'hex');

  -- Auth before taking project lock (same shape as ingest); then lock + revalidate.
  v_cred_hash := encode(extensions.digest(p_credential, 'sha256'), 'hex');
  select s.project_id, s.revoked_at
  into v_source_project, v_revoked_at
  from public.project_sources s
  where s.id = p_source_id and s.credential_hash = v_cred_hash;
  if v_source_project is null or v_source_project is distinct from p_project_id or v_revoked_at is not null then
    raise exception 'invalid project source credential' using errcode = '28000';
  end if;

  -- Serialize with revoke/publish on the owning project row, then revalidate.
  perform 1 from public.projects where id = p_project_id for update;
  if not found then
    raise exception 'invalid project source credential' using errcode = '28000';
  end if;

  select s.project_id, s.revoked_at
  into v_source_project, v_revoked_at
  from public.project_sources s
  where s.id = p_source_id and s.credential_hash = v_cred_hash;
  if v_source_project is null or v_source_project is distinct from p_project_id or v_revoked_at is not null then
    raise exception 'invalid project source credential' using errcode = '28000';
  end if;

  -- Idempotent replay / conflict on same (project, source, client_sequence).
  select r.revision_id, r.revision_digest, r.client_recorded_at, r.manifest
  into v_existing
  from public.project_context_revisions r
  where r.project_id = p_project_id
    and r.source_id = p_source_id
    and r.client_sequence = p_client_sequence
  limit 1;

  if v_existing.revision_id is not null then
    if v_existing.revision_digest = v_digest
       and v_existing.client_recorded_at = p_client_recorded_at
       and v_existing.manifest = v_canonical::jsonb then
      return jsonb_build_object(
        'schema_version', 1,
        'project_id', p_project_id,
        'source_id', p_source_id,
        'revision_id', v_existing.revision_id,
        'revision_digest', v_existing.revision_digest,
        'status', 'inventory_ready',
        'duplicate', true
      );
    end if;
    raise exception 'conflicting manifest revision' using errcode = 'PT409';
  end if;

  -- Capacity (replays do not consume capacity).
  select count(*)::integer into v_source_count
  from public.project_context_revisions r
  where r.project_id = p_project_id and r.source_id = p_source_id;

  select count(*)::integer, coalesce(sum(octet_length(r.manifest::text)), 0)::bigint
  into v_project_count, v_project_bytes
  from public.project_context_revisions r
  where r.project_id = p_project_id;

  if v_source_count >= 200 or v_project_count >= 500 or (v_project_bytes + octet_length(v_canonical)) > 67108864 then
    raise exception 'manifest quota exceeded' using errcode = '54000';
  end if;

  insert into public.project_context_revisions (
    project_id, source_id, revision_digest, root_kind, head_commit,
    worktree_state, policy_version, manifest, file_count, admitted_count,
    omission_count, total_bytes, client_recorded_at, client_sequence, received_at
  ) values (
    p_project_id, p_source_id, v_digest, 'git-checkout',
    case when (p_manifest -> 'head_commit') = 'null'::jsonb then null else p_manifest ->> 'head_commit' end,
    p_manifest ->> 'worktree_state', 'project-context-manifest-v1',
    v_canonical::jsonb, v_file_count, v_admitted_count,
    v_omission_count, v_total_bytes, p_client_recorded_at, p_client_sequence, v_now
  )
  returning revision_id, revision_digest into v_inserted;

  return jsonb_build_object(
    'schema_version', 1,
    'project_id', p_project_id,
    'source_id', p_source_id,
    'revision_id', v_inserted.revision_id,
    'revision_digest', v_inserted.revision_digest,
    'status', 'inventory_ready',
    'duplicate', false
  );
end;
$$;

create function public.project_context_read_manifest(
  p_project_id uuid,
  p_source_id uuid,
  p_revision_id uuid default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project_id uuid;
  v_source_id uuid;
  v_row record;
begin
  if v_owner is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  if p_project_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  select p.id into v_project_id
  from public.projects p
  where p.id = p_project_id and p.owner_id = v_owner;
  if v_project_id is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  if p_source_id is null then
    raise exception 'source not found' using errcode = 'P0002';
  end if;
  select s.id into v_source_id
  from public.project_sources s
  where s.id = p_source_id and s.project_id = p_project_id;
  if v_source_id is null then
    raise exception 'source not found' using errcode = 'P0002';
  end if;

  if p_revision_id is null then
    select r.*
    into v_row
    from public.project_context_revisions r
    where r.project_id = p_project_id and r.source_id = p_source_id
    order by r.client_sequence desc
    limit 1;
  else
    select r.*
    into v_row
    from public.project_context_revisions r
    where r.project_id = p_project_id
      and r.source_id = p_source_id
      and r.revision_id = p_revision_id;
  end if;

  if v_row.revision_id is null then
    return jsonb_build_object(
      'schema_version', 1,
      'project_id', p_project_id,
      'source_id', p_source_id,
      'revision', null,
      'manifest', null
    );
  end if;

  return jsonb_build_object(
    'schema_version', 1,
    'project_id', p_project_id,
    'source_id', p_source_id,
    'revision', jsonb_build_object(
      'revision_id', v_row.revision_id,
      'revision_digest', v_row.revision_digest,
      'status', 'inventory_ready',
      'client_sequence', v_row.client_sequence,
      'client_recorded_at', v_row.client_recorded_at,
      'received_at', v_row.received_at,
      'file_count', v_row.file_count,
      'admitted_count', v_row.admitted_count,
      'omission_count', v_row.omission_count,
      'total_bytes', v_row.total_bytes
    ),
    'manifest', v_row.manifest
  );
end;
$$;

revoke execute on function public.project_context_publish_manifest(uuid, uuid, text, jsonb, bigint, timestamptz) from public, anon, authenticated;
revoke execute on function public.project_context_read_manifest(uuid, uuid, uuid) from public, anon, authenticated;

grant execute on function public.project_context_publish_manifest(uuid, uuid, text, jsonb, bigint, timestamptz) to anon, authenticated;
grant execute on function public.project_context_read_manifest(uuid, uuid, uuid) to authenticated;
