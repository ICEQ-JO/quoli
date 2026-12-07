-- Hosted project connections (#138). Run with `supabase test db`.
-- Concurrency note: true two-session race coverage is not run here. The atomic
-- exchange guarantee is exercised by replay and by the migration's single-statement
-- DELETE ... RETURNING consume path (only one transaction can consume a row).
begin;
create extension if not exists pgtap with schema extensions;
select plan(43);

insert into auth.users (id, raw_user_meta_data, email) values
  ('00000000-0000-0000-0000-0000000000a1', '{"user_name":"owner-a"}', 'a@example.com'),
  ('00000000-0000-0000-0000-0000000000b2', '{"user_name":"owner-b"}', 'b@example.com');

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

-- Tenant A creates a project.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table p1 on commit drop as
  select * from public.project_create('Alpha', 'full-project-v1');
grant select on p1 to anon, authenticated;

select ok((select project_id from p1) is not null, 'project_create returns project id');
select is((select name from p1), 'Alpha', 'project_create returns trimmed name');
select is((select consent from p1), 'full-project-v1', 'project_create records full-project consent');
select throws_ok(
  $$select * from public.project_create('x', 'summary-v1')$$,
  '22023', null, 'project_create rejects missing/wrong consent');
select throws_ok(
  $$select * from public.project_create(E'bad\nname', 'full-project-v1')$$,
  '22023', null, 'project_create rejects control characters');

-- Owner-only list isolation.
select is((select count(*)::int from public.project_list()), 1, 'owner sees own project');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select is((select count(*)::int from public.project_list()), 0, 'other tenant sees no projects');
select throws_ok(
  format($$select public.project_status(%L::uuid)$$, (select project_id from p1)),
  'P0002', null, 'other tenant cannot read project status by id');

-- Setup start is owner-only and returns a one-time code.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table code1 on commit drop as
  select public.project_setup_start((select project_id from p1), 'full-project-v1') as payload;
grant select on code1 to anon, authenticated;
select ok(((select payload ->> 'code' from code1)) ~ '^qc_[0-9a-f]{48}$', 'setup_start returns qc_ code');
select ok(((select payload ->> 'expires_at' from code1)) is not null, 'setup_start returns expiry');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select throws_ok(
  format($$select public.project_setup_start(%L::uuid, 'full-project-v1')$$, (select project_id from p1)),
  'P0002', null, 'other tenant cannot start setup for project');

-- Exchange: wrong project, wrong consent, then success.
select pg_temp.as_anon();
select throws_ok(
  format(
    $$select public.project_exchange('00000000-0000-0000-0000-000000000000'::uuid, %L, 'full-project-v1')$$,
    (select payload ->> 'code' from code1)
  ),
  'P0002', null, 'wrong project does not exchange code');

select throws_ok(
  format(
    $$select public.project_exchange(%L::uuid, %L, 'summary-v1')$$,
    (select project_id from p1),
    (select payload ->> 'code' from code1)
  ),
  '22023', null, 'wrong consent does not exchange code');

create temp table ex1 on commit drop as
  select public.project_exchange(
    (select project_id from p1),
    (select payload ->> 'code' from code1),
    'full-project-v1'
  ) as payload;
grant select on ex1 to anon, authenticated;

select is(((select payload ->> 'project_id' from ex1))::uuid, (select project_id from p1), 'exchange returns project_id');
select ok(((select payload ->> 'source_id' from ex1)) is not null, 'exchange returns source_id');
select is((select payload ->> 'project_name' from ex1), 'Alpha', 'exchange returns project_name');
select ok(((select payload ->> 'credential' from ex1)) ~ '^qp_[0-9a-f]{64}$', 'exchange returns qp_ credential');
select is(
  (select array_agg(k order by k) from jsonb_object_keys((select payload from ex1)) as k),
  array['credential', 'project_id', 'project_name', 'source_id'],
  'exchange returns only the expected keys');

-- Replay fails (atomic one-time consume).
select throws_ok(
  format(
    $$select public.project_exchange(%L::uuid, %L, 'full-project-v1')$$,
    (select project_id from p1),
    (select payload ->> 'code' from code1)
  ),
  'P0002', null, 'replayed exchange fails');

-- Hashed-only persistence (privileged check) and denied direct access.
reset role;
select is(
  (select count(*)::int from public.project_setup_codes
   where code_hash = encode(extensions.digest((select payload ->> 'code' from code1), 'sha256'), 'hex')),
  0,
  'consumed code row is gone (one-time)');
select is(
  (select count(*)::int from public.project_sources
   where credential_hash = encode(extensions.digest((select payload ->> 'credential' from ex1), 'sha256'), 'hex')),
  1,
  'source stores credential hash only');
select is(
  (select count(*)::int from public.project_sources
   where credential_hash = (select payload ->> 'credential' from ex1)),
  0,
  'plaintext credential is not stored');

select pg_temp.as_anon();
select throws_ok('select * from public.projects', '42501', null, 'projects table not directly readable');
select throws_ok('select * from public.project_setup_codes', '42501', null, 'setup codes table not directly readable');
select throws_ok('select * from public.project_sources', '42501', null, 'sources table not directly readable');

-- Cancelled code cannot be exchanged.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table code2 on commit drop as
  select public.project_setup_start((select project_id from p1), 'full-project-v1') as payload;
grant select on code2 to anon, authenticated;
select is(public.project_setup_cancel((select project_id from p1)), 1, 'cancel removes pending code');
select pg_temp.as_anon();
select throws_ok(
  format(
    $$select public.project_exchange(%L::uuid, %L, 'full-project-v1')$$,
    (select project_id from p1),
    (select payload ->> 'code' from code2)
  ),
  'P0002', null, 'cancelled code cannot be exchanged');

-- Expired code cannot be exchanged.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table code3 on commit drop as
  select public.project_setup_start((select project_id from p1), 'full-project-v1') as payload;
grant select on code3 to anon, authenticated;
reset role;
update public.project_setup_codes
set created_at = now() - interval '20 minutes',
    expires_at = now() - interval '1 minute'
where code_hash = encode(extensions.digest((select payload ->> 'code' from code3), 'sha256'), 'hex');
select pg_temp.as_anon();
select throws_ok(
  format(
    $$select public.project_exchange(%L::uuid, %L, 'full-project-v1')$$,
    (select project_id from p1),
    (select payload ->> 'code' from code3)
  ),
  'P0002', null, 'expired code cannot be exchanged');

-- Revocation and status.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is(
  (select (public.project_status((select project_id from p1)) -> 'sources' -> 0 ->> 'state')),
  'connected',
  'new source is reported as connected only');
select ok(
  public.project_source_revoke((select project_id from p1), (select (payload ->> 'source_id')::uuid from ex1)),
  'owner can revoke source');
select is(
  (select (public.project_status((select project_id from p1)) -> 'sources' -> 0 ->> 'state')),
  'revoked',
  'revoked source is reported revoked');
select ok(
  not public.project_source_revoke((select project_id from p1), (select (payload ->> 'source_id')::uuid from ex1)),
  'revoking again is a no-op');
select is((select active_source_count::int from public.project_list() where project_id = (select project_id from p1)), 0,
  'project list shows no active sources after revoke');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select throws_ok(
  format(
    $$select public.project_source_revoke(%L::uuid, %L::uuid)$$,
    (select project_id from p1),
    (select payload ->> 'source_id' from ex1)
  ),
  'P0002', null, 'other tenant cannot revoke source');
select throws_ok(
  format($$select public.project_setup_cancel(%L::uuid)$$, (select project_id from p1)),
  'P0002', null, 'other tenant cannot cancel setup');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select throws_ok(
  $$select public.project_status('00000000-0000-0000-0000-000000000000'::uuid)$$,
  'P0002', null, 'owner gets not found for missing project');
select throws_ok(
  format($$select public.project_source_revoke(%L::uuid, '00000000-0000-0000-0000-000000000000'::uuid)$$, (select project_id from p1)),
  'P0002', null, 'owner gets not found for missing source');

-- Anonymous cannot use owner RPCs.
select pg_temp.as_anon();
select throws_ok($$select * from public.project_create('X', 'full-project-v1')$$, '42501', null, 'anon cannot create project');
select throws_ok(
  format($$select public.project_setup_start(%L::uuid, 'full-project-v1')$$, (select project_id from p1)),
  '42501', null, 'anon cannot start setup');
select throws_ok(
  $$select * from public.project_list()$$,
  '42501', null, 'anon cannot list projects');
select throws_ok(
  format($$select public.project_status(%L::uuid)$$, (select project_id from p1)),
  '42501', null, 'anon cannot read project status');
select throws_ok(
  format($$select public.project_setup_cancel(%L::uuid)$$, (select project_id from p1)),
  '42501', null, 'anon cannot cancel setup');
select throws_ok(
  format($$select public.project_source_revoke(%L::uuid, %L::uuid)$$, (select project_id from p1), (select payload ->> 'source_id' from ex1)),
  '42501', null, 'anon cannot revoke source');

reset role;
select * from finish();
rollback;
