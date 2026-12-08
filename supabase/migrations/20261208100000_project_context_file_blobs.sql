-- Bounded redacted source-text admission/read (#189, B1 under #142).
-- Depends on manifest revision metadata (#177) and project/source control plane.
--
-- Security model:
-- - RLS enabled; no direct table grants to anon/authenticated.
-- - SECURITY DEFINER, search_path='', fully qualified objects.
-- - Publish: source credential hash auth, project-row lock (same as revoke/ingest/manifest), revalidate under lock.
-- - Read: auth.uid() owner scope only; no source credential.
-- - Input is untrusted text. Server redacts before persistence; never store raw unredacted content.

create table public.project_context_file_blobs (
  project_id uuid not null references public.projects (id) on delete cascade,
  source_id uuid not null,
  revision_id uuid not null,
  path text not null,
  revision_digest text not null,
  client_content_sha256 text not null,
  stored_sha256 text not null,
  redaction_applied boolean not null,
  size_bytes integer not null,
  content_text text not null,
  admitted_at timestamptz not null default now(),
  primary key (project_id, source_id, revision_id, path),
  constraint project_context_file_blobs_revision_fk
    foreign key (project_id, source_id, revision_id)
    references public.project_context_revisions (project_id, source_id, revision_id)
    on delete cascade,
  constraint project_context_file_blobs_revision_digest_shape
    check (revision_digest ~ '^sha256:[0-9a-f]{64}$'),
  constraint project_context_file_blobs_client_sha_shape
    check (client_content_sha256 ~ '^[0-9a-f]{64}$'),
  constraint project_context_file_blobs_stored_sha_shape
    check (stored_sha256 ~ '^[0-9a-f]{64}$'),
  constraint project_context_file_blobs_size_bytes
    check (size_bytes >= 0 and size_bytes <= 524288),
  constraint project_context_file_blobs_size_matches
    check (size_bytes = octet_length(content_text)),
  constraint project_context_file_blobs_no_nul
    check (position(E'\\000' in content_text) = 0),
  constraint project_context_file_blobs_admitted_at_finite
    check (isfinite(admitted_at))
);

alter table public.project_context_file_blobs enable row level security;
revoke all on public.project_context_file_blobs from anon, authenticated;

-- Quota/project aggregation path; PK already covers point lookups.
create index if not exists project_context_file_blobs_project_id_idx
  on public.project_context_file_blobs (project_id);

create or replace function public.project_context_publish_file(
  p_project_id uuid,
  p_source_id uuid,
  p_credential text,
  p_revision_id uuid,
  p_revision_digest text,
  p_path text,
  p_content_text text,
  p_client_content_sha256 text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_cred_hash text;
  v_source_project uuid;
  v_revoked_at timestamptz;
  v_revision record;
  v_manifest_file jsonb;
  v_file jsonb;
  v_i integer;
  v_file_count integer;
  v_redacted text;
  v_stored_sha256 text;
  v_redaction_applied boolean;
  v_size_bytes integer;
  v_existing record;
  v_project_bytes bigint;
  v_project_rows bigint;
begin
  -- Cheap shape/bounds precheck before lock.
  if p_project_id is null or p_source_id is null or p_revision_id is null then
    raise exception 'invalid request' using errcode = '22023';
  end if;
  if p_credential is null or p_credential !~ '^qp_[0-9a-f]{64}$' then
    raise exception 'invalid project source credential' using errcode = '28000';
  end if;
  if p_revision_digest is null or p_revision_digest !~ '^sha256:[0-9a-f]{64}$' then
    raise exception 'invalid revision_digest' using errcode = '22023';
  end if;
  if p_path is null or jsonb_typeof(to_jsonb(p_path)) <> 'string' then
    raise exception 'invalid path' using errcode = '22023';
  end if;
  -- Reuse manifest path validator for exact shape; it raises 22023 on invalid.
  perform public.project_context_validate_path(p_path);
  perform public.project_context_reject_redacted_path(p_path);
  if public.project_context_sensitive_name(p_path) then
    raise exception 'invalid path' using errcode = '22023';
  end if;
  if p_content_text is null then
    raise exception 'invalid content_text' using errcode = '22023';
  end if;
  if octet_length(p_content_text) > 524288 then
    raise exception 'content_text too large' using errcode = '22023';
  end if;
  if position(E'\\000' in p_content_text) > 0 then
    raise exception 'invalid content_text' using errcode = '22023';
  end if;
  if p_client_content_sha256 is null or p_client_content_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid client_content_sha256' using errcode = '22023';
  end if;
  if encode(extensions.digest(p_content_text, 'sha256'), 'hex') <> p_client_content_sha256 then
    raise exception 'client_content_sha256 mismatch' using errcode = '22023';
  end if;

  -- Credential precheck before lock (same shape as manifest/ingest); then lock + revalidate.
  v_cred_hash := encode(extensions.digest(p_credential, 'sha256'), 'hex');
  select s.project_id, s.revoked_at
  into v_source_project, v_revoked_at
  from public.project_sources s
  where s.id = p_source_id and s.credential_hash = v_cred_hash;
  if v_source_project is null or v_source_project is distinct from p_project_id or v_revoked_at is not null then
    raise exception 'invalid project source credential' using errcode = '28000';
  end if;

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

  select r.project_id, r.source_id, r.revision_id, r.revision_digest, r.manifest
  into v_revision
  from public.project_context_revisions r
  where r.project_id = p_project_id and r.source_id = p_source_id and r.revision_id = p_revision_id;
  if not found then
    raise exception 'revision not found' using errcode = 'P0002';
  end if;
  if v_revision.revision_digest is distinct from p_revision_digest then
    raise exception 'revision digest mismatch' using errcode = 'PT409';
  end if;

  -- Path must be an admitted eligible manifest file (not omission/deleted/non-text).
  v_manifest_file := null;
  v_file_count := jsonb_array_length(v_revision.manifest -> 'files');
  for v_i in 0 .. v_file_count - 1 loop
    v_file := v_revision.manifest -> 'files' -> v_i;
    if jsonb_typeof(v_file -> 'path') = 'string' and v_file ->> 'path' = p_path then
      v_manifest_file := v_file;
      exit;
    end if;
  end loop;
  if v_manifest_file is null then
    raise exception 'path not admitted in manifest' using errcode = '22023';
  end if;
  if jsonb_typeof(v_manifest_file -> 'kind') <> 'string'
     or v_manifest_file ->> 'kind' not in ('tracked','untracked','modified','added','renamed','conflicted','typechange') then
    raise exception 'path not eligible for admission' using errcode = '22023';
  end if;
  if jsonb_typeof(v_manifest_file -> 'text') <> 'boolean' or (v_manifest_file ->> 'text') <> 'true' then
    raise exception 'path not eligible for admission' using errcode = '22023';
  end if;
  if jsonb_typeof(v_manifest_file -> 'size_bytes') <> 'number' then
    raise exception 'invalid manifest' using errcode = '22023';
  end if;

  -- Server-side redaction before persistence. Never store raw unredacted content.
  v_redacted := public.project_redact_text(p_content_text);
  v_stored_sha256 := encode(extensions.digest(v_redacted, 'sha256'), 'hex');
  v_redaction_applied := v_redacted is distinct from p_content_text;
  v_size_bytes := octet_length(v_redacted);
  if v_size_bytes > 524288 then
    raise exception 'stored content too large' using errcode = '22023';
  end if;
  if position(E'\\000' in v_redacted) > 0 then
    raise exception 'invalid content_text' using errcode = '22023';
  end if;

  select b.client_content_sha256, b.stored_sha256
  into v_existing
  from public.project_context_file_blobs b
  where b.project_id = p_project_id and b.source_id = p_source_id
    and b.revision_id = p_revision_id and b.path = p_path;
  if found then
    if v_existing.stored_sha256 = v_stored_sha256 and v_existing.client_content_sha256 = p_client_content_sha256 then
      return jsonb_build_object(
        'schema_version', 1,
        'project_id', p_project_id,
        'source_id', p_source_id,
        'revision_id', p_revision_id,
        'path', p_path,
        'status', 'admitted',
        'duplicate', true,
        'stored_sha256', v_stored_sha256,
        'client_content_sha256', p_client_content_sha256,
        'redaction_applied', v_redaction_applied,
        'size_bytes', v_size_bytes
      );
    end if;
    raise exception 'file admission conflict' using errcode = 'PT409';
  end if;

  select coalesce(sum(b.size_bytes), 0), count(*)
  into v_project_bytes, v_project_rows
  from public.project_context_file_blobs b
  where b.project_id = p_project_id;
  if v_project_rows >= 10000 then
    raise exception 'file quota exceeded' using errcode = '54000';
  end if;
  if v_project_bytes + v_size_bytes > 67108864 then
    raise exception 'file quota exceeded' using errcode = '54000';
  end if;

  insert into public.project_context_file_blobs (
    project_id, source_id, revision_id, path, revision_digest,
    client_content_sha256, stored_sha256, redaction_applied, size_bytes, content_text
  ) values (
    p_project_id, p_source_id, p_revision_id, p_path, p_revision_digest,
    p_client_content_sha256, v_stored_sha256, v_redaction_applied, v_size_bytes, v_redacted
  );

  return jsonb_build_object(
    'schema_version', 1,
    'project_id', p_project_id,
    'source_id', p_source_id,
    'revision_id', p_revision_id,
    'path', p_path,
    'status', 'admitted',
    'duplicate', false,
    'stored_sha256', v_stored_sha256,
    'client_content_sha256', p_client_content_sha256,
    'redaction_applied', v_redaction_applied,
    'size_bytes', v_size_bytes
  );
end;
$$;

create or replace function public.project_context_read_file(
  p_project_id uuid,
  p_source_id uuid,
  p_revision_id uuid,
  p_path text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid;
  v_row record;
  v_out jsonb;
begin
  v_owner := auth.uid();
  if v_owner is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  if p_project_id is null or p_source_id is null or p_revision_id is null then
    raise exception 'invalid request' using errcode = '22023';
  end if;
  if p_path is null or jsonb_typeof(to_jsonb(p_path)) <> 'string' then
    raise exception 'invalid path' using errcode = '22023';
  end if;
  perform public.project_context_validate_path(p_path);

  if not exists (
    select 1 from public.projects p
    where p.id = p_project_id and p.owner_id = v_owner
  ) then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  select b.project_id, b.source_id, b.revision_id, b.revision_digest, b.path,
         b.client_content_sha256, b.stored_sha256, b.redaction_applied,
         b.size_bytes, b.admitted_at, b.content_text
  into v_row
  from public.project_context_file_blobs b
  where b.project_id = p_project_id
    and b.source_id = p_source_id
    and b.revision_id = p_revision_id
    and b.path = p_path;
  if not found then
    raise exception 'file not found' using errcode = 'P0002';
  end if;

  v_out := jsonb_build_object(
    'schema_version', 1,
    'project_id', v_row.project_id,
    'source_id', v_row.source_id,
    'revision_id', v_row.revision_id,
    'revision_digest', v_row.revision_digest,
    'path', v_row.path,
    'client_content_sha256', v_row.client_content_sha256,
    'stored_sha256', v_row.stored_sha256,
    'redaction_applied', v_row.redaction_applied,
    'size_bytes', v_row.size_bytes,
    'admitted_at', v_row.admitted_at,
    'content_text', v_row.content_text
  );
  if octet_length(v_out::text) > 4194304 then
    raise exception 'file read too large' using errcode = '54000';
  end if;
  return v_out;
end;
$$;

revoke execute on function public.project_context_publish_file(uuid, uuid, text, uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.project_context_publish_file(uuid, uuid, text, uuid, text, text, text, text) to anon, authenticated;
revoke execute on function public.project_context_read_file(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.project_context_read_file(uuid, uuid, uuid, text) to authenticated;
