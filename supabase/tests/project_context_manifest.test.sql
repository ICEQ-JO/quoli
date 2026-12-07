-- Project context manifest publish/read (#177). Run with `supabase test db`.
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

insert into auth.users (id, raw_user_meta_data, email) values
  ('00000000-0000-0000-0000-0000000000a1', '{"user_name":"owner-a"}', 'a@example.com'),
  ('00000000-0000-0000-0000-0000000000b2', '{"user_name":"owner-b"}', 'b@example.com')
on conflict (id) do nothing;

create function pg_temp.as_anon() returns void language sql as $$
  select set_config('role', 'anon', true),
         set_config('request.jwt.claims', '{"role":"anon"}', true),
         set_config('request.headers', '{}', true);
$$;
create function pg_temp.as_user(u text) returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true),
         set_config('request.headers', '{}', true);
$$;

-- Tenant A creates a project and exchanges a source.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table p1 on commit drop as select * from public.project_create('Alpha', 'full-project-v1');
grant select on p1 to anon, authenticated;
create temp table code1 on commit drop as
  select public.project_setup_start((select project_id from p1), 'full-project-v1') as payload;
grant select on code1 to anon, authenticated;
select pg_temp.as_anon();
create temp table ex1 on commit drop as
  select public.project_exchange((select project_id from p1), (select payload ->> 'code' from code1), 'full-project-v1') as payload;
grant select on ex1 to anon, authenticated;

-- Second source for same project (explicit source scope).
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table code2 on commit drop as
  select public.project_setup_start((select project_id from p1), 'full-project-v1') as payload;
grant select on code2 to anon, authenticated;
select pg_temp.as_anon();
create temp table ex2 on commit drop as
  select public.project_exchange((select project_id from p1), (select payload ->> 'code' from code2), 'full-project-v1') as payload;
grant select on ex2 to anon, authenticated;

-- Other tenant/project for cross-project rejection.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
create temp table p2 on commit drop as select * from public.project_create('Beta', 'full-project-v1');
grant select on p2 to anon, authenticated;
create temp table codeb on commit drop as
  select public.project_setup_start((select project_id from p2), 'full-project-v1') as payload;
grant select on codeb to anon, authenticated;
select pg_temp.as_anon();
create temp table exb on commit drop as
  select public.project_exchange((select project_id from p2), (select payload ->> 'code' from codeb), 'full-project-v1') as payload;
grant select on exb to anon, authenticated;

-- Publish manifest (source credential auth, anon role like ingest).
select pg_temp.as_anon();
create temp table pub1 on commit drop as
select public.project_context_publish_manifest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select payload ->> 'credential' from ex1),
  '{
    "schema_version": 1,
    "policy_version": "project-context-manifest-v1",
    "root_kind": "git-checkout",
    "head_commit": "0123456789abcdef0123456789abcdef01234567",
    "worktree_state": "clean",
    "files": [
      {"path":"src/a.ts","kind":"tracked","blob_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size_bytes":10,"text":true,"old_path":null},
      {"path":"src/b.ts","kind":"renamed","blob_sha":null,"size_bytes":20,"text":true,"old_path":"src/old.ts"}
    ],
    "omissions": [
      {"path":".env","reason":"sensitive_name"},
      {"path":"assets/logo.png","reason":"binary"}
    ]
  }'::jsonb,
  1::bigint,
  '2026-12-07T00:00:00Z'::timestamptz
) as res;
grant select on pub1 to anon, authenticated;

select is((select res ->> 'schema_version' from pub1), '1', 'publish returns schema_version');
select is((select (res ->> 'project_id')::uuid from pub1), (select (payload ->> 'project_id')::uuid from ex1), 'publish returns project_id');
select is((select (res ->> 'source_id')::uuid from pub1), (select (payload ->> 'source_id')::uuid from ex1), 'publish returns source_id');
select ok((select res ->> 'revision_id' from pub1) ~* '^[0-9a-f-]{36}$', 'publish returns revision_id');
select ok((select res ->> 'revision_digest' from pub1) ~ '^sha256:[0-9a-f]{64}$', 'publish returns digest');
select is((select res ->> 'status' from pub1), 'inventory_ready', 'publish returns inventory_ready');
select is((select (res ->> 'duplicate')::boolean from pub1), false, 'publish not duplicate');
select is(
  (select array_agg(k order by k) from jsonb_object_keys((select res from pub1)) k),
  array['duplicate','project_id','revision_digest','revision_id','schema_version','source_id','status'],
  'publish response shape is exact');

-- Idempotent replay (same sequence + same manifest + same recorded instant).
select pg_temp.as_anon();
create temp table pub1r on commit drop as
select public.project_context_publish_manifest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select payload ->> 'credential' from ex1),
  '{
    "schema_version": 1,
    "policy_version": "project-context-manifest-v1",
    "root_kind": "git-checkout",
    "head_commit": "0123456789abcdef0123456789abcdef01234567",
    "worktree_state": "clean",
    "files": [
      {"path":"src/a.ts","kind":"tracked","blob_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size_bytes":10,"text":true,"old_path":null},
      {"path":"src/b.ts","kind":"renamed","blob_sha":null,"size_bytes":20,"text":true,"old_path":"src/old.ts"}
    ],
    "omissions": [
      {"path":".env","reason":"sensitive_name"},
      {"path":"assets/logo.png","reason":"binary"}
    ]
  }'::jsonb,
  1::bigint,
  '2026-12-07T00:00:00Z'::timestamptz
) as res;
grant select on pub1r to anon, authenticated;
select is((select (res ->> 'duplicate')::boolean from pub1r), true, 'replay marked duplicate');
select is((select res ->> 'revision_id' from pub1r), (select res ->> 'revision_id' from pub1), 'replay returns original revision_id');
select is((select res ->> 'revision_digest' from pub1r), (select res ->> 'revision_digest' from pub1), 'replay returns same digest');

reset role;
select is((select count(*)::int from public.project_context_revisions where source_id = (select (payload ->> 'source_id')::uuid from ex1)), 1, 'replay did not insert row');

-- Owner can read manifest (latest = null revision_id).
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table read1 on commit drop as
select public.project_context_read_manifest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1)
) as res;
grant select on read1 to anon, authenticated;
select is((select (res #>> '{revision,revision_id}') from read1), (select res ->> 'revision_id' from pub1), 'read returns latest revision');
select is((select (res #>> '{revision,status}') from read1), 'inventory_ready', 'read returns status');
select is((select (res #>> '{revision,client_sequence}')::bigint from read1), 1::bigint, 'read returns client_sequence');
select is((select (res #>> '{revision,file_count}')::int from read1), 4, 'file_count includes files+omissions');
select is((select (res #>> '{revision,admitted_count}')::int from read1), 2, 'admitted_count');
select is((select (res #>> '{revision,omission_count}')::int from read1), 2, 'omission_count');
select is((select (res #>> '{revision,total_bytes}')::bigint from read1), 30::bigint, 'total_bytes sums admitted only');
select is((select res #> '{manifest,files,0,path}' from read1), '"src/a.ts"'::jsonb, 'manifest files stored');
select is((select res #> '{manifest,omissions,0,path}' from read1), '".env"'::jsonb, 'sensitive omission path stored');
select is((select res #> '{manifest,omissions,0,reason}' from read1), '"sensitive_name"'::jsonb, 'sensitive omission reason stored');
select is(
  (select array_agg(k order by k) from jsonb_object_keys((select res #> '{manifest,omissions,0}' from read1)) k),
  array['path','reason'],
  'sensitive omission has no hash/content fields');
select is(
  (select array_agg(k order by k) from jsonb_object_keys((select res #> '{revision}' from read1)) k),
  array['admitted_count','client_recorded_at','client_sequence','file_count','omission_count','received_at','revision_digest','revision_id','status','total_bytes'],
  'revision response shape is exact');

-- Read by explicit revision_id.
create temp table read1id on commit drop as
select public.project_context_read_manifest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select res ->> 'revision_id' from pub1)::uuid
) as res;
grant select on read1id to anon, authenticated;
select is((select (res #>> '{revision,revision_id}') from read1id), (select res ->> 'revision_id' from pub1), 'read by revision_id');

-- No rows returns null revision/manifest.
create temp table read_empty on commit drop as
select public.project_context_read_manifest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex2)
) as res;
grant select on read_empty to anon, authenticated;
select is((select res #> '{revision}' from read_empty), 'null'::jsonb, 'no rows => null revision');
select is((select res #> '{manifest}' from read_empty), 'null'::jsonb, 'no rows => null manifest');

-- Auth isolation: foreign owner cannot read, anon cannot execute read.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select throws_ok(
  $$select public.project_context_read_manifest((select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1))$$,
  'P0002', 'project not found', 'foreign owner cannot read manifest');
select pg_temp.as_anon();
select ok(not has_function_privilege('anon', 'public.project_context_read_manifest(uuid, uuid, uuid)', 'execute'), 'anon cannot read manifest');

-- Wrong credential / wrong source / wrong project rejected (generic 28000).
select pg_temp.as_anon();
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,'qp_0000000000000000000000000000000000000000000000000000000000000000','{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}'::jsonb,2::bigint,'2026-12-07T00:00:01Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1)),
  '28000', 'invalid project source credential', 'wrong credential rejected');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}'::jsonb,2::bigint,'2026-12-07T00:00:01Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex2)),
  '28000', 'invalid project source credential', 'other source credential rejected');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}'::jsonb,2::bigint,'2026-12-07T00:00:01Z'::timestamptz)$$,
    (select payload ->> 'project_id' from exb), (select payload ->> 'source_id' from exb), (select payload ->> 'credential' from ex1)),
  '28000', 'invalid project source credential', 'cross-project credential rejected');

-- Same-sequence conflict (changed manifest) => PT409, no mutation.
select pg_temp.as_anon();
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"dirty","files":[],"omissions":[]}'::jsonb,1::bigint,'2026-12-07T00:00:00Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  'PT409', 'conflicting manifest revision', 'same sequence changed manifest conflicts');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":"0123456789abcdef0123456789abcdef01234567","worktree_state":"clean","files":[{"path":"src/a.ts","kind":"tracked","blob_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size_bytes":10,"text":true,"old_path":null},{"path":"src/b.ts","kind":"renamed","blob_sha":null,"size_bytes":20,"text":true,"old_path":"src/old.ts"}],"omissions":[{"path":".env","reason":"sensitive_name"},{"path":"assets/logo.png","reason":"binary"}]}'::jsonb,1::bigint,'2026-12-07T00:00:01Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  'PT409', 'conflicting manifest revision', 'same sequence changed recorded_at conflicts');
reset role;
select is((select count(*)::int from public.project_context_revisions where source_id = (select (payload ->> 'source_id')::uuid from ex1)), 1, 'conflict did not mutate');
create temp table m1 on commit drop as
  select manifest from public.project_context_revisions where source_id = (select (payload ->> 'source_id')::uuid from ex1) and client_sequence = 1;
grant select on m1 to anon, authenticated;

-- New sequence with identical content is a new row (recapture).
select pg_temp.as_anon();
create temp table pub1_seq2 on commit drop as
select public.project_context_publish_manifest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select payload ->> 'credential' from ex1),
  (select manifest from m1),
  2::bigint,
  '2026-12-07T00:00:02Z'::timestamptz
) as res;
grant select on pub1_seq2 to anon, authenticated;
select is((select (res ->> 'duplicate')::boolean from pub1_seq2), false, 'identical-content recapture is new row');
select isnt((select res ->> 'revision_id' from pub1_seq2), (select res ->> 'revision_id' from pub1), 'recapture gets new revision_id');
select is((select res ->> 'revision_digest' from pub1_seq2), (select res ->> 'revision_digest' from pub1), 'recapture keeps same digest');

-- Publish seq 4 (skip 3) then late seq 3: latest uses source sequence, not arrival time.
create temp table pub1_seq4 on commit drop as
select public.project_context_publish_manifest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select payload ->> 'credential' from ex1),
  '{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"dirty","files":[],"omissions":[]}'::jsonb,
  4::bigint,
  '2026-12-07T00:00:04Z'::timestamptz
) as res;
grant select on pub1_seq4 to anon, authenticated;
create temp table pub1_seq3_late on commit drop as
select public.project_context_publish_manifest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select payload ->> 'credential' from ex1),
  '{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}'::jsonb,
  3::bigint,
  '2026-12-07T00:00:03Z'::timestamptz
) as res;
grant select on pub1_seq3_late to anon, authenticated;
select is((select (res ->> 'duplicate')::boolean from pub1_seq3_late), false, 'late older sequence accepted as new row');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table read_latest on commit drop as
select public.project_context_read_manifest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1)
) as res;
grant select on read_latest to anon, authenticated;
select is((select (res #>> '{revision,client_sequence}')::bigint from read_latest), 4::bigint, 'latest uses source sequence not arrival time');
select is((select res #>> '{revision,revision_id}' from read_latest), (select res ->> 'revision_id' from pub1_seq4), 'latest is seq 4 row');

-- Explicit source scope: source 2 independent; no cross-source read leakage.
select pg_temp.as_anon();
create temp table pub2 on commit drop as
select public.project_context_publish_manifest(
  (select (payload ->> 'project_id')::uuid from ex2),
  (select (payload ->> 'source_id')::uuid from ex2),
  (select payload ->> 'credential' from ex2),
  '{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}'::jsonb,
  1::bigint,
  '2026-12-07T00:00:00Z'::timestamptz
) as res;
grant select on pub2 to anon, authenticated;
select is((select (res ->> 'duplicate')::boolean from pub2), false, 'source 2 publish ok');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is(
  (select (res #>> '{revision,revision_id}') from (select public.project_context_read_manifest((select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex2)) as res) t),
  (select res ->> 'revision_id' from pub2),
  'read is scoped to source 2');
select is(
  (select (res #>> '{revision,client_sequence}')::bigint from (select public.project_context_read_manifest((select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1)) as res) t),
  4::bigint,
  'source 1 latest unaffected by source 2');

-- Revoke blocks publish.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select lives_ok(
  format($$select public.project_source_revoke(%L::uuid,%L::uuid)$$,
    (select project_id from p1), (select (payload ->> 'source_id')::uuid from ex2)),
  'owner can revoke source 2');
select pg_temp.as_anon();
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}'::jsonb,2::bigint,'2026-12-07T00:00:05Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex2), (select payload ->> 'source_id' from ex2), (select payload ->> 'credential' from ex2)),
  '28000', 'invalid project source credential', 'revoked source cannot publish');

-- Revoked source history remains readable by owner.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is(
  (select (res #>> '{revision,revision_id}') from (select public.project_context_read_manifest((select (payload ->> 'project_id')::uuid from ex2), (select (payload ->> 'source_id')::uuid from ex2)) as res) t),
  (select res ->> 'revision_id' from pub2),
  'revoked source history still readable by owner');

-- Validation: bad manifest shapes.
select pg_temp.as_anon();
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'[]'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'manifest must be object');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":2,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'schema_version must be 1');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"wrong","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'policy_version fixed');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[],"extra":1}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'extra top-level key rejected');

-- Sort/duplicate/path validation.
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"b.ts","kind":"tracked","blob_sha":null,"size_bytes":1,"text":true,"old_path":null},{"path":"a.ts","kind":"tracked","blob_sha":null,"size_bytes":1,"text":true,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'files must be sorted');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"a.ts","kind":"tracked","blob_sha":null,"size_bytes":1,"text":true,"old_path":null},{"path":"a.ts","kind":"tracked","blob_sha":null,"size_bytes":1,"text":true,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'duplicate file paths rejected');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"a.ts","kind":"tracked","blob_sha":null,"size_bytes":1,"text":true,"old_path":null}],"omissions":[{"path":"a.ts","reason":"binary"}]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'path cannot appear in files and omissions');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"../x.ts","kind":"tracked","blob_sha":null,"size_bytes":1,"text":true,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'path traversal rejected');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"/abs.ts","kind":"tracked","blob_sha":null,"size_bytes":1,"text":true,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'absolute path rejected');

-- Sensitive names cannot be admitted in files/old_path.
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":".env","kind":"tracked","blob_sha":null,"size_bytes":1,"text":true,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'sensitive file path rejected');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"src/a.ts","kind":"renamed","blob_sha":null,"size_bytes":1,"text":true,"old_path":"id_rsa"}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'sensitive old_path rejected');

-- Secret-shaped path rejected by redaction guard.
select throws_ok(
  format($q$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,%L::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$q$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1),
    '{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"src/sk-abcdefghijklmnopqrstuvwxyz123456.txt","kind":"tracked","blob_sha":null,"size_bytes":1,"text":true,"old_path":null}],"omissions":[]}'),
  '22023', 'invalid manifest', 'secret-shaped path rejected');

-- size_bytes validation: overflow/fraction/exponent/null/wrongtype => 22023.
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"a.ts","kind":"tracked","blob_sha":null,"size_bytes":999999999999999999999,"text":true,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'size_bytes overflow rejected');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"a.ts","kind":"tracked","blob_sha":null,"size_bytes":1.5,"text":true,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'size_bytes fraction rejected');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"a.ts","kind":"tracked","blob_sha":null,"size_bytes":-1,"text":true,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'size_bytes negative rejected');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"a.ts","kind":"tracked","blob_sha":null,"size_bytes":null,"text":true,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'size_bytes null rejected');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"a.ts","kind":"tracked","blob_sha":null,"size_bytes":"1","text":true,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'size_bytes wrong type rejected');

-- Deleted entry must be text=false,size=0,blob_sha=null.
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"gone.ts","kind":"deleted","blob_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size_bytes":0,"text":false,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'deleted entry cannot carry blob_sha');
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"gone.ts","kind":"deleted","blob_sha":null,"size_bytes":1,"text":false,"old_path":null}],"omissions":[]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'deleted entry must have size 0');

-- Omission sort order enforced.
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[{"path":"b.bin","reason":"binary"},{"path":"a.bin","reason":"binary"}]}'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '22023', 'invalid manifest', 'omissions must be sorted');

-- Capacity: source cap 200 (direct insert to reach limit, then publish fails).
reset role;
insert into public.project_context_revisions (
  project_id, source_id, revision_digest, root_kind, head_commit, worktree_state, policy_version,
  manifest, file_count, admitted_count, omission_count, total_bytes, client_recorded_at, client_sequence, received_at
)
select
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  'sha256:' || md5(g::text) || md5((g+1000)::text),
  'git-checkout', null, 'unknown', 'project-context-manifest-v1',
  '{"files":[],"head_commit":null,"omissions":[],"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","schema_version":1,"worktree_state":"unknown"}'::jsonb,
  0,0,0,0,'2026-12-07T00:00:00Z'::timestamptz, g, now()
from generate_series(100, 299) as g;

select pg_temp.as_anon();
select throws_ok(
  format($$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}'::jsonb,500::bigint,'2026-12-07T00:00:10Z'::timestamptz)$$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1)),
  '54000', 'manifest quota exceeded', 'source capacity cap enforced');

-- 1MiB manifest bound rejected.
select pg_temp.as_anon();
select throws_ok(
  format($q$select public.project_context_publish_manifest(%L::uuid,%L::uuid,%L,%L::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)$q$,
    (select payload ->> 'project_id' from ex1), (select payload ->> 'source_id' from ex1), (select payload ->> 'credential' from ex1),
    jsonb_build_object('schema_version',1,'policy_version','project-context-manifest-v1','root_kind','git-checkout','head_commit',null,'worktree_state','unknown','files','[]'::jsonb,'omissions','[]'::jsonb,'pad',repeat('x',1100000))),
  '22023', 'invalid manifest', 'manifest over 1MiB rejected');

-- Composite project/source FK mismatch denied.
reset role;
select throws_ok(
  format($$insert into public.project_context_revisions (project_id,source_id,revision_digest,root_kind,head_commit,worktree_state,policy_version,manifest,file_count,admitted_count,omission_count,total_bytes,client_recorded_at,client_sequence,received_at) values (%L::uuid,%L::uuid,'sha256:'||md5('x')||md5('y'),'git-checkout',null,'unknown','project-context-manifest-v1','{"files":[],"head_commit":null,"omissions":[],"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","schema_version":1,"worktree_state":"unknown"}'::jsonb,0,0,0,0,now(),999,now())$$,
    (select project_id from p1), (select (payload ->> 'source_id')::uuid from exb)),
  '23503', null, 'composite project/source FK rejects mismatch');

-- Numeric-form digest/roundtrip integrity (jsonb-normalized integer value preserved).
select pg_temp.as_anon();
create temp table pub_num on commit drop as
select public.project_context_publish_manifest(
  (select (payload ->> 'project_id')::uuid from exb),
  (select (payload ->> 'source_id')::uuid from exb),
  (select payload ->> 'credential' from exb),
  '{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[{"path":"a.ts","kind":"tracked","blob_sha":null,"size_bytes":10,"text":true,"old_path":null}],"omissions":[]}'::jsonb,
  1::bigint,
  '2026-12-07T00:00:50Z'::timestamptz
) as res;
grant select on pub_num to anon, authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
create temp table read_num on commit drop as
select public.project_context_read_manifest(
  (select (payload ->> 'project_id')::uuid from exb),
  (select (payload ->> 'source_id')::uuid from exb),
  (select res ->> 'revision_id' from pub_num)::uuid
) as res;
grant select on read_num to anon, authenticated;
select is((select (res #>> '{manifest,files,0,size_bytes}')::int from read_num), 10, 'numeric form roundtrips as integer value');
select is((select (res #>> '{revision,total_bytes}')::bigint from read_num), 10::bigint, 'total_bytes matches normalized value');
select is((select (res #>> '{revision,revision_digest}') from read_num), (select res ->> 'revision_digest' from pub_num), 'digest roundtrip stable');

-- Direct table access denied.
reset role;
select pg_temp.as_anon();
select throws_ok($$select count(*) from public.project_context_revisions$$, '42501', null, 'anon cannot read revisions table');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select throws_ok($$select count(*) from public.project_context_revisions$$, '42501', null, 'authenticated cannot read revisions table');

select * from finish();
rollback;
