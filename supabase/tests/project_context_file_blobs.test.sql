-- Synthetic regression for project source-text admission/read (B1, #189).
begin;
select no_plan();
set search_path = public, extensions;

select has_table('public', 'project_context_file_blobs', 'file blobs table exists');
select ok((select relrowsecurity from pg_class where oid = to_regclass('public.project_context_file_blobs')), 'file blobs RLS enabled');

select is(
  (select count(*)::int from information_schema.role_table_grants
   where table_schema='public' and table_name='project_context_file_blobs'
     and grantee in ('anon','authenticated') and privilege_type in ('SELECT','INSERT','UPDATE','DELETE')),
  0, 'no direct file blob table grants');

select has_function('public', 'project_context_publish_file', array['uuid','uuid','text','uuid','text','text','text','text']);
select has_function('public', 'project_context_read_file', array['uuid','uuid','uuid','text']);

select ok(has_function_privilege('anon', 'public.project_context_publish_file(uuid,uuid,text,uuid,text,text,text,text)', 'EXECUTE'), 'anon can execute publish_file');
select ok(has_function_privilege('authenticated', 'public.project_context_publish_file(uuid,uuid,text,uuid,text,text,text,text)', 'EXECUTE'), 'authenticated can execute publish_file');
select ok(not has_function_privilege('anon', 'public.project_context_read_file(uuid,uuid,uuid,text)', 'EXECUTE'), 'anon cannot execute read_file');
select ok(has_function_privilege('authenticated', 'public.project_context_read_file(uuid,uuid,uuid,text)', 'EXECUTE'), 'authenticated can execute read_file');

create temporary table t_ctx (
  project_a uuid, project_b uuid, source_a uuid, source_b uuid, rev_a uuid, rev_empty uuid, cred_a text, cred_b text, digest_a text, digest_empty text
) on commit drop;

do $$
declare
  v_project_a uuid; v_project_b uuid; v_code text; v_payload jsonb; v_source_a uuid; v_source_b uuid; v_cred_a text; v_cred_b text;
  v_manifest jsonb; v_pub jsonb; v_rev_a uuid; v_rev_empty uuid; v_digest_a text; v_digest_empty text;
begin
  perform set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}', false);
  v_project_a := (select project_id from public.project_create('A','full-project-v1'));
  select public.project_setup_start(v_project_a,'full-project-v1')->>'code' into v_code;
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  select public.project_exchange(v_project_a, v_code, 'full-project-v1') into v_payload;
  v_source_a := (v_payload->>'source_id')::uuid; v_cred_a := v_payload->>'credential';

  perform set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000b2","role":"authenticated"}', false);
  v_project_b := (select project_id from public.project_create('B','full-project-v1'));
  select public.project_setup_start(v_project_b,'full-project-v1')->>'code' into v_code;
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  select public.project_exchange(v_project_b, v_code, 'full-project-v1') into v_payload;
  v_source_b := (v_payload->>'source_id')::uuid; v_cred_b := v_payload->>'credential';

  v_manifest := jsonb_build_object(
    'schema_version',1,'policy_version','project-context-manifest-v1','root_kind','git-checkout',
    'head_commit',null,'worktree_state','unknown',
    'files', jsonb_build_array(
      jsonb_build_object('path','src/a.ts','kind','tracked','blob_sha',null,'size_bytes',12,'text',true,'old_path',null),
      jsonb_build_object('path','src/empty.txt','kind','added','blob_sha',null,'size_bytes',0,'text',true,'old_path',null),
      jsonb_build_object('path','src/secret.ts','kind','modified','blob_sha',null,'size_bytes',30,'text',true,'old_path',null)
    ),
    'omissions', jsonb_build_array(jsonb_build_object('path','.env','reason','sensitive_name'))
  );

  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  select public.project_context_publish_manifest(v_project_a, v_source_a, v_cred_a, v_manifest, 1::bigint, '2026-12-07T00:00:00Z'::timestamptz) into v_pub;
  v_rev_a := (v_pub->>'revision_id')::uuid; v_digest_a := v_pub->>'revision_digest';

  select public.project_context_publish_manifest(v_project_a, v_source_a, v_cred_a,
    jsonb_build_object('schema_version',1,'policy_version','project-context-manifest-v1','root_kind','git-checkout','head_commit',null,'worktree_state','unknown','files','[]'::jsonb,'omissions','[]'::jsonb),
    2::bigint, '2026-12-07T00:00:01Z'::timestamptz) into v_pub;
  v_rev_empty := (v_pub->>'revision_id')::uuid; v_digest_empty := v_pub->>'revision_digest';

  -- second project manifest
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  perform public.project_context_publish_manifest(v_project_b, v_source_b, v_cred_b, v_manifest, 1::bigint, '2026-12-07T00:00:00Z'::timestamptz);

  insert into t_ctx values (v_project_a, v_project_b, v_source_a, v_source_b, v_rev_a, v_rev_empty, v_cred_a, v_cred_b, v_digest_a, v_digest_empty);
end $$;

-- Publish happy path + server redaction + envelope.
select is(
  (select public.project_context_publish_file(project_a, source_a, cred_a, rev_a, digest_a, 'src/secret.ts', 'token=sk-aaaaaaaaaaaaaaaaaaaa', encode(extensions.digest('token=sk-aaaaaaaaaaaaaaaaaaaa','sha256'),'hex')) ->> 'status'
   from t_ctx), 'admitted', 'publish admitted');

select is(
  (select public.project_context_publish_file(project_a, source_a, cred_a, rev_a, digest_a, 'src/secret.ts', 'token=sk-aaaaaaaaaaaaaaaaaaaa', encode(extensions.digest('token=sk-aaaaaaaaaaaaaaaaaaaa','sha256'),'hex')) ->> 'duplicate'
   from t_ctx), 'true', 'exact duplicate replay');

select is(
  (select redaction_applied from public.project_context_file_blobs b join t_ctx t on b.project_id=t.project_a and b.revision_id=t.rev_a where b.path='src/secret.ts'),
  true, 'redaction_applied true when masked');

select ok(
  (select content_text not like '%sk-aaaaaaaaaaaaaaaaaaaa%' and content_text like '%[redacted]%'
   from public.project_context_file_blobs b join t_ctx t on b.project_id=t.project_a and b.revision_id=t.rev_a where b.path='src/secret.ts'),
  'raw secret not stored; redacted stored');

select is(
  (select stored_sha256 from public.project_context_file_blobs b join t_ctx t on b.project_id=t.project_a and b.revision_id=t.rev_a where b.path='src/secret.ts'),
  (select encode(extensions.digest(content_text,'sha256'),'hex') from public.project_context_file_blobs b join t_ctx t on b.project_id=t.project_a and b.revision_id=t.rev_a where b.path='src/secret.ts'),
  'stored_sha256 matches stored bytes');

select is(
  (select client_content_sha256 from public.project_context_file_blobs b join t_ctx t on b.project_id=t.project_a and b.revision_id=t.rev_a where b.path='src/secret.ts'),
  (select encode(extensions.digest('token=sk-aaaaaaaaaaaaaaaaaaaa','sha256'),'hex')),
  'client hash preserved as received');

-- Empty text valid.
select is(
  (select public.project_context_publish_file(project_a, source_a, cred_a, rev_a, digest_a, 'src/empty.txt', '', encode(extensions.digest('','sha256'),'hex')) ->> 'status'
   from t_ctx), 'admitted', 'empty text admitted');
select is(
  (select size_bytes from public.project_context_file_blobs b join t_ctx t on b.project_id=t.project_a and b.revision_id=t.rev_a where b.path='src/empty.txt'),
  0, 'empty stored size zero');

-- Owner read envelope.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}', true);
select is(
  (select (public.project_context_read_file(project_a, source_a, rev_a, 'src/empty.txt') ->> 'size_bytes')::int from t_ctx),
  0, 'owner read returns content');
select is(
  (select public.project_context_read_file(project_a, source_a, rev_a, 'src/empty.txt') ->> 'content_text' from t_ctx),
  '', 'owner read empty content');
select ok(
  (select (public.project_context_read_file(project_a, source_a, rev_a, 'src/secret.ts') ? 'revision_digest')
   and (public.project_context_read_file(project_a, source_a, rev_a, 'src/secret.ts') ? 'client_content_sha256')
   and (public.project_context_read_file(project_a, source_a, rev_a, 'src/secret.ts') ? 'stored_sha256')
   and (public.project_context_read_file(project_a, source_a, rev_a, 'src/secret.ts') ? 'redaction_applied')
   and (public.project_context_read_file(project_a, source_a, rev_a, 'src/secret.ts') ? 'admitted_at')
   from t_ctx), 'read envelope has required keys');

-- Owner isolation / generic missing.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000b2","role":"authenticated"}', true);
select throws_like(
  (select format('select public.project_context_read_file(%L::uuid,%L::uuid,%L::uuid,%L)', project_a, source_a, rev_a, 'src/secret.ts') from t_ctx),
  '%project not found%', 'foreign owner gets generic not found');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}', true);
select throws_like(
  (select format('select public.project_context_read_file(%L::uuid,%L::uuid,%L::uuid,%L)', project_a, source_a, rev_a, 'src/nope.ts') from t_ctx),
  '%file not found%', 'missing file generic');

-- Auth/validation failures.
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_like(
  (select format('select public.project_context_publish_file(%L::uuid,%L::uuid,%L,%L::uuid,%L,%L,%L,%L)', project_a, source_a, 'qp_0000000000000000000000000000000000000000000000000000000000000000', rev_a, digest_a, 'src/a.ts', 'x', encode(extensions.digest('x','sha256'),'hex')) from t_ctx),
  '%invalid project source credential%', 'bad credential rejected');

select throws_like(
  (select format('select public.project_context_publish_file(%L::uuid,%L::uuid,%L,%L::uuid,%L,%L,%L,%L)', project_a, source_a, cred_a, rev_a, digest_a, '.env', 'x', encode(extensions.digest('x','sha256'),'hex')) from t_ctx),
  '%invalid path%', 'sensitive/omitted path rejected');

select throws_like(
  (select format('select public.project_context_publish_file(%L::uuid,%L::uuid,%L,%L::uuid,%L,%L,%L,%L)', project_a, source_a, cred_a, rev_a, digest_a, 'src/a.ts', 'x', 'bad') from t_ctx),
  '%invalid client_content_sha256%', 'bad hash shape rejected');

select throws_like(
  (select format('select public.project_context_publish_file(%L::uuid,%L::uuid,%L,%L::uuid,%L,%L,%L,%L)', project_a, source_a, cred_a, rev_a, digest_a, 'src/a.ts', 'x', encode(extensions.digest('y','sha256'),'hex')) from t_ctx),
  '%client_content_sha256 mismatch%', 'hash mismatch rejected');

select throws_like(
  (select format('select public.project_context_publish_file(%L::uuid,%L::uuid,%L,%L::uuid,%L,%L,%L,%L)', project_a, source_a, cred_a, rev_a, 'sha256:0000000000000000000000000000000000000000000000000000000000000000', 'src/a.ts', 'x', encode(extensions.digest('x','sha256'),'hex')) from t_ctx),
  '%revision digest mismatch%', 'well-formed digest mismatch PT409 path');

select throws_like(
  (select format('select public.project_context_publish_file(%L::uuid,%L::uuid,%L,%L::uuid,%L,%L,%L,%L)', project_a, source_a, cred_a, '00000000-0000-0000-0000-000000000099'::uuid, digest_a, 'src/a.ts', 'x', encode(extensions.digest('x','sha256'),'hex')) from t_ctx),
  '%revision not found%', 'missing revision P0002');

-- Immutable conflict on different stored bytes.
select is(
  (select public.project_context_publish_file(project_a, source_a, cred_a, rev_a, digest_a, 'src/a.ts', 'hello', encode(extensions.digest('hello','sha256'),'hex')) ->> 'duplicate'
   from t_ctx), 'false', 'first admit a.ts');
select throws_like(
  (select format('select public.project_context_publish_file(%L::uuid,%L::uuid,%L,%L::uuid,%L,%L,%L,%L)', project_a, source_a, cred_a, rev_a, digest_a, 'src/a.ts', 'changed', encode(extensions.digest('changed','sha256'),'hex')) from t_ctx),
  '%file admission conflict%', 'different stored bytes conflict');

-- Different received content redacting to identical stored bytes conflicts (no silent discard).
select is(
  (select public.project_context_publish_file(project_b, source_b, cred_b, (select revision_id from public.project_context_revisions where project_id=project_b limit 1), (select revision_digest from public.project_context_revisions where project_id=project_b limit 1), 'src/secret.ts', 'token=sk-aaaaaaaaaaaaaaaaaaaa', encode(extensions.digest('token=sk-aaaaaaaaaaaaaaaaaaaa','sha256'),'hex')) ->> 'status'
   from t_ctx), 'admitted', 'project B seed admit');
select throws_like(
  (select format($fmt$select public.project_context_publish_file(%L::uuid,%L::uuid,%L,%L::uuid,%L,%L,%L,%L)$fmt$,
    project_b, source_b, cred_b,
    (select revision_id from public.project_context_revisions where project_id=project_b limit 1),
    (select revision_digest from public.project_context_revisions where project_id=project_b limit 1),
    'src/secret.ts', 'token=sk-bbbbbbbbbbbbbbbbbbbb', encode(extensions.digest('token=sk-bbbbbbbbbbbbbbbbbbbb','sha256'),'hex')) from t_ctx),
  '%file admission conflict%', 'different client content same stored bytes conflicts');

-- Revoked source cannot publish.
do $$
declare t record; v_code text;
begin
  select * into t from t_ctx;
  perform set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}', false);
  perform public.project_source_revoke(t.project_a, t.source_a);
end $$;
select throws_like(
  (select format('select public.project_context_publish_file(%L::uuid,%L::uuid,%L,%L::uuid,%L,%L,%L,%L)', project_a, source_a, cred_a, rev_a, digest_a, 'src/a.ts', 'after-revoke', encode(extensions.digest('after-revoke','sha256'),'hex')) from t_ctx),
  '%invalid project source credential%', 'revoked source cannot publish');

-- Revoked source but owner can still read retained admitted data.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}', true);
select is(
  (select (public.project_context_read_file(project_a, source_a, rev_a, 'src/a.ts') ->> 'content_text') from t_ctx),
  'hello', 'owner can read retained data after revoke');


-- Wrong project/source binding
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_like(
  (select format('select public.project_context_publish_file(%L::uuid,%L::uuid,%L,%L::uuid,%L,%L,%L,%L)', project_b, source_a, cred_a, rev_a, digest_a, 'src/a.ts', 'x', encode(extensions.digest('x','sha256'),'hex')) from t_ctx),
  '%invalid project source credential%', 'wrong project binding rejected');

-- Oversize received content (>512KiB)
select throws_like(
  (select format('select public.project_context_publish_file(%L::uuid,%L::uuid,%L,%L::uuid,%L,%L,%L,%L)', project_b, source_b, cred_b,
    (select revision_id from public.project_context_revisions where project_id=project_b limit 1),
    (select revision_digest from public.project_context_revisions where project_id=project_b limit 1),
    'src/a.ts', repeat('a',524289), encode(extensions.digest(repeat('a',524289),'sha256'),'hex')) from t_ctx),
  '%content_text too large%', 'oversize content rejected');

-- Exact 512KiB boundary accepted
select is(
  (select (public.project_context_publish_file(project_b, source_b, cred_b,
    (select revision_id from public.project_context_revisions where project_id=project_b limit 1),
    (select revision_digest from public.project_context_revisions where project_id=project_b limit 1),
    'src/a.ts', repeat('b',524288), encode(extensions.digest(repeat('b',524288),'sha256'),'hex')) ->> 'size_bytes')::int from t_ctx),
  524288, '512KiB boundary accepted');

-- Ineligible deleted path (manifest would need it; use synthetic manifest row)
-- Missing/foreign read
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}', true);
select throws_like(
  (select format('select public.project_context_read_file(%L::uuid,%L::uuid,%L::uuid,%L)', project_a, source_a, '00000000-0000-0000-0000-000000000099'::uuid, 'src/a.ts') from t_ctx),
  '%file not found%', 'missing revision read generic');

select * from finish();
rollback;
