-- Durable owner-only project session review state (#166). Run with supabase test db.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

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

-- Tenant A owns project P1 with two sources (one revoked later). Tenant B owns P2.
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

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table code2 on commit drop as
  select public.project_setup_start((select project_id from p1), 'full-project-v1') as payload;
grant select on code2 to anon, authenticated;
select pg_temp.as_anon();
create temp table ex2 on commit drop as
  select public.project_exchange((select project_id from p1), (select payload ->> 'code' from code2), 'full-project-v1') as payload;
grant select on ex2 to anon, authenticated;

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

-- Seed events for session identities.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), '10000000-0000-4000-8000-000000000001', 1, '2026-12-07T00:00:01Z', '2026-12-07T01:00:00Z', 'codex',       '{"session_id":"s1","hook_event_name":"Start","cwd":"."}'::jsonb),
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), '10000000-0000-4000-8000-000000000002', 10,'2026-12-07T00:00:02Z', '2026-12-07T01:00:01Z', 'codex',       '{"session_id":"s1","hook_event_name":"Stop","cwd":"."}'::jsonb),
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), '10000000-0000-4000-8000-000000000003', 2, '2026-12-07T00:00:03Z', '2026-12-07T01:00:02Z', 'claude-code', '{"session_id":"s1","hook_event_name":"Start","cwd":"."}'::jsonb), -- same session_id different agent
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex2), '10000000-0000-4000-8000-000000000004', 1, '2026-12-07T00:00:04Z', '2026-12-07T01:00:03Z', 'codex',       '{"session_id":"s1","hook_event_name":"Start","cwd":"."}'::jsonb), -- same session_id different source
  ((select project_id from p2), (select (payload->>'source_id')::uuid from exb), '10000000-0000-4000-8000-000000000005', 1, '2026-12-07T00:00:05Z', '2026-12-07T01:00:04Z', 'codex',       '{"session_id":"s1","hook_event_name":"Start","cwd":"."}'::jsonb);

-- Grants/privileges.
select ok(not has_function_privilege('anon', 'public.project_session_review_get(uuid, uuid, text, text)', 'execute'), 'anon cannot execute get');
select ok(not has_function_privilege('public', 'public.project_session_review_get(uuid, uuid, text, text)', 'execute'), 'public cannot execute get');
select ok(has_function_privilege('authenticated', 'public.project_session_review_get(uuid, uuid, text, text)', 'execute'), 'authenticated can execute get');
select ok(not has_function_privilege('anon', 'public.project_session_review_finish(uuid, uuid, text, text, bigint, bigint, bigint)', 'execute'), 'anon cannot execute finish');
select ok(not has_function_privilege('public', 'public.project_session_review_finish(uuid, uuid, text, text, bigint, bigint, bigint)', 'execute'), 'public cannot execute finish');
select ok(has_function_privilege('authenticated', 'public.project_session_review_finish(uuid, uuid, text, text, bigint, bigint, bigint)', 'execute'), 'authenticated can execute finish');
select ok(not has_function_privilege('anon', 'public.project_session_review_undo(uuid, uuid, text, text, bigint)', 'execute'), 'anon cannot execute undo');
select ok(not has_function_privilege('public', 'public.project_session_review_undo(uuid, uuid, text, text, bigint)', 'execute'), 'public cannot execute undo');
select ok(has_function_privilege('authenticated', 'public.project_session_review_undo(uuid, uuid, text, text, bigint)', 'execute'), 'authenticated can execute undo');
select ok(not has_table_privilege('anon', 'public.project_session_reviews', 'select'), 'anon no direct select');
select ok(not has_table_privilege('authenticated', 'public.project_session_reviews', 'select'), 'authenticated no direct select');
select ok(not has_table_privilege('anon', 'public.project_session_reviews', 'insert'), 'anon no direct insert');
select ok(not has_table_privilege('authenticated', 'public.project_session_reviews', 'update'), 'authenticated no direct update');

-- Direct table access denied.
select pg_temp.as_anon();
select throws_ok('select * from public.project_session_reviews', '42501', null, 'anon direct table read denied');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select throws_ok('select * from public.project_session_reviews', '42501', null, 'authenticated direct table read denied');

-- Anon calls rejected.
select pg_temp.as_anon();
select throws_ok(
  format($$select public.project_session_review_get(%L::uuid,%L::uuid,'codex','s1')$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '42501', null, 'anon get rejected');
select throws_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',0,2,10)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '42501', null, 'anon finish rejected');
select throws_ok(
  format($$select public.project_session_review_undo(%L::uuid,%L::uuid,'codex','s1',1)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '42501', null, 'anon undo rejected');

-- Wrong owner / missing / foreign source fail generically.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select throws_ok(
  format($$select public.project_session_review_get(%L::uuid,%L::uuid,'codex','s1')$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  'P0002', 'project not found', 'other owner get generic not found');
select throws_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',0,2,10)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  'P0002', 'project not found', 'other owner finish generic not found');
select throws_ok(
  format($$select public.project_session_review_undo(%L::uuid,%L::uuid,'codex','s1',1)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  'P0002', 'project not found', 'other owner undo generic not found');
select throws_ok(
  $$select public.project_session_review_get('00000000-0000-0000-0000-000000000099'::uuid,'00000000-0000-0000-0000-000000000088'::uuid,'codex','s1')$$,
  'P0002', 'project not found', 'missing project generic not found');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select throws_ok(
  format($$select public.project_session_review_get(%L::uuid,%L::uuid,'codex','s1')$$, (select project_id from p1), (select (payload->>'source_id')::uuid from exb)),
  'P0002', 'project not found', 'foreign source generic not found');

-- Malformed inputs.
select throws_ok(
  format($$select public.project_session_review_get(%L::uuid,%L::uuid,'bad','s1')$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '22023', 'invalid agent', 'bad agent rejected');
select throws_ok(
  format($$select public.project_session_review_get(%L::uuid,%L::uuid,'codex','')$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '22023', 'invalid session_id', 'empty session_id rejected');
select throws_ok(
  format($$select public.project_session_review_get(%L::uuid,%L::uuid,'codex',%L)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1), repeat('x',257)),
  '22023', 'invalid session_id', 'long session_id rejected');
select throws_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',-1,2,10)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '22023', 'invalid expected state version', 'negative state version rejected');
select throws_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',0,0,10)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '22023', 'invalid expected event count', 'zero expected count rejected');
select throws_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',0,2,0)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '22023', 'invalid expected max source sequence', 'zero expected max seq rejected');
select throws_ok(
  format($$select public.project_session_review_undo(%L::uuid,%L::uuid,'codex','s1',0)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '22023', 'invalid expected state version', 'undo version 0 rejected');

-- Initial read: no review row, version 0, current revision reflects events.
select is(
  (public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1') ->> 'state_version')::bigint,
  0::bigint, 'initial state version is 0');
select is(
  (public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1') ->> 'current_event_count')::bigint,
  2::bigint, 'current event count matches session');
select is(
  (public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1') ->> 'current_max_source_sequence')::bigint,
  10::bigint, 'current max source sequence matches session');
select is(
  (public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1') ->> 'is_reviewed')::boolean,
  false, 'initial state not reviewed');
select is(
  (public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1') -> 'reviewed_at'),
  'null'::jsonb, 'initial reviewed_at null');

-- Unknown session cannot be finished.
select throws_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','nope',0,1,1)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  'P0002', 'session not found', 'unknown session cannot be finished');

-- Finish with stale evidence snapshot rejected.
select throws_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',0,1,1)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '40001', 'stale evidence revision', 'stale evidence snapshot rejected');

-- Finish success.
create temp table fin1 on commit drop as
select public.project_session_review_finish((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1', 0, 2, 10) as res;
grant select on fin1 to anon, authenticated;
select is((select (res->>'state_version')::bigint from fin1), 1::bigint, 'finish increments version to 1');
select is((select (res->>'is_reviewed')::boolean from fin1), true, 'finish marks reviewed');
select is((select (res->>'reviewed_event_count')::bigint from fin1), 2::bigint, 'finish stores event count');
select is((select (res->>'reviewed_max_source_sequence')::bigint from fin1), 10::bigint, 'finish stores max source sequence');
select ok((select (res->>'reviewed_at') is not null from fin1), 'finish stores reviewed_at');

-- Stale state version rejected after finish.
select throws_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',0,2,10)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '40001', 'stale review state', 'stale state version rejected on finish');

-- Undo with wrong version rejected.
select throws_ok(
  format($$select public.project_session_review_undo(%L::uuid,%L::uuid,'codex','s1',2)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '40001', 'stale review state', 'stale state version rejected on undo');

-- Undo success: tombstone, version increments.
create temp table undo1 on commit drop as
select public.project_session_review_undo((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1', 1) as res;
grant select on undo1 to anon, authenticated;
select is((select (res->>'state_version')::bigint from undo1), 2::bigint, 'undo increments version to 2');
select is((select (res->>'is_reviewed')::boolean from undo1), false, 'undo marks not reviewed');
select is((select res->'reviewed_event_count' from undo1), 'null'::jsonb, 'undo clears reviewed event count');
select is((select res->'reviewed_max_source_sequence' from undo1), 'null'::jsonb, 'undo clears reviewed max seq');
select is((select res->'reviewed_at' from undo1), 'null'::jsonb, 'undo clears reviewed_at');

-- ABA: version 0 not accepted after undo tombstone exists.
select throws_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',0,2,10)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '40001', 'stale review state', 'ABA: version 0 rejected after undo');
-- Finish works with version 2.
select lives_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',2,2,10)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  'finish works after undo with current version');

-- Higher-sequence append reopens review.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), '10000000-0000-4000-8000-000000000010', 11, '2026-12-07T00:00:10Z', '2026-12-07T02:00:00Z', 'codex', '{"session_id":"s1","hook_event_name":"Late","cwd":"."}'::jsonb);
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1')->>'is_reviewed')::boolean, false, 'higher-sequence append reopens review');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1')->>'current_event_count')::bigint, 3::bigint, 'current count includes appended event');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1')->>'current_max_source_sequence')::bigint, 11::bigint, 'current max includes appended event');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1')->>'state_version')::bigint, 3::bigint, 'state version unchanged by append');

-- Finish at new revision, then lower-sequence append reopens review.
select lives_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',3,3,11)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  'finish at new revision');
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), '10000000-0000-4000-8000-000000000011', 5, '2026-12-07T00:00:05Z', '2026-12-07T03:00:00Z', 'codex', '{"session_id":"s1","hook_event_name":"LateLower","cwd":"."}'::jsonb);
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1')->>'is_reviewed')::boolean, false, 'lower-sequence append reopens review');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1')->>'current_event_count')::bigint, 4::bigint, 'lower-sequence append changes count');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1')->>'current_max_source_sequence')::bigint, 11::bigint, 'lower-sequence append keeps max');

-- Finish after lower-seq append for stable state.
select lives_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',4,4,11)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  'finish after lower-seq append');

-- source+agent+same-sessionid collisions do not merge.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex2), 'codex', 's1')->>'state_version')::bigint, 0::bigint, 'different source same session_id/agent has independent state');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'claude-code', 's1')->>'state_version')::bigint, 0::bigint, 'different agent same source/session_id has independent state');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select is((public.project_session_review_get((select project_id from p2), (select (payload->>'source_id')::uuid from exb), 'codex', 's1')->>'current_event_count')::bigint, 1::bigint, 'other project/session identity independent');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
-- finish one identity does not affect others
select lives_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'codex','s1',0,1,1)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex2)),
  'finish different source identity');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'codex', 's1')->>'is_reviewed')::boolean, true, 'original identity still reviewed');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'claude-code', 's1')->>'is_reviewed')::boolean, false, 'different agent identity unaffected');

-- Revoked source history remains reviewable.
select ok(public.project_source_revoke((select project_id from p1), (select (payload->>'source_id')::uuid from ex2)), 'revoke source for history test');
select lives_ok(
  format($$select public.project_session_review_get(%L::uuid,%L::uuid,'codex','s1')$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex2)),
  'revoked source history readable');
select lives_ok(
  format($$select public.project_session_review_undo(%L::uuid,%L::uuid,'codex','s1',1)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex2)),
  'revoked source review mutable by owner');

-- Transaction rollback leaves no partial state change.
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'claude-code', 's1')->>'state_version')::bigint, 0::bigint, 'pre-rollback version 0');
savepoint before_finish;
select lives_ok(
  format($$select public.project_session_review_finish(%L::uuid,%L::uuid,'claude-code','s1',0,1,2)$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  'finish inside savepoint');
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'claude-code', 's1')->>'state_version')::bigint, 1::bigint, 'version inside savepoint');
rollback to savepoint before_finish;
select is((public.project_session_review_get((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), 'claude-code', 's1')->>'state_version')::bigint, 0::bigint, 'rollback leaves no partial state');

-- Retained event rows unchanged by review mutations.
reset role;
select is((select count(*)::bigint from public.project_events where project_id = (select project_id from p1)), 6::bigint, 'event history row count unchanged');
select is((select count(*)::bigint from public.project_events where project_id = (select project_id from p1) and payload->>'session_id' = 's1' and agent='codex' and source_id=(select (payload->>'source_id')::uuid from ex1)), 4::bigint, 'reviewed session events unchanged');

-- source credential / service role has no RPC access (execute revoked; no service_role grant here).
select pg_temp.as_anon();
select throws_ok(
  format($$select public.project_session_review_get(%L::uuid,%L::uuid,'codex','s1')$$, (select project_id from p1), (select (payload->>'source_id')::uuid from ex1)),
  '42501', null, 'source credential context (anon/no grant) cannot read review state');

select * from finish();
rollback;
