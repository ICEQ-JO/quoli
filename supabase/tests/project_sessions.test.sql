-- Project session index + owner read RPCs (#164). Run with supabase test db.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

-- roles/helpers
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

-- Fixtures (owner A owns p1, owner B owns p2). Users/projects/sources pre-seeded by harness.
-- p1/s1 has pre-migration session s-pre backfilled.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table p1 on commit drop as select '10000000-0000-4000-8000-000000000001'::uuid as project_id;
create temp table s1 on commit drop as select '20000000-0000-4000-8000-000000000001'::uuid as source_id;
grant select on p1 to anon, authenticated;
grant select on s1 to anon, authenticated;

select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
create temp table p2 on commit drop as select * from public.project_create('Beta', 'full-project-v1');
grant select on p2 to anon, authenticated;

-- Second source for same project (A) to test source namespace collision.
reset role;
insert into public.project_sources (id, project_id, credential_hash)
values ('20000000-0000-4000-8000-000000000002', (select project_id from p1), 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

-- Owner B source in p2.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
create temp table codeb on commit drop as
  select public.project_setup_start((select project_id from p2), 'full-project-v1') as payload;
grant select on codeb to anon, authenticated;
select pg_temp.as_anon();
create temp table exb on commit drop as
  select public.project_exchange((select project_id from p2), (select payload ->> 'code' from codeb), 'full-project-v1') as payload;
grant select on exb to anon, authenticated;
reset role;

-- Grants / privileges.
select ok(not has_table_privilege('anon', 'public.project_sessions', 'select'), 'anon no direct select on project_sessions');
select ok(not has_table_privilege('anon', 'public.project_sessions', 'insert'), 'anon no direct insert on project_sessions');
select ok(not has_table_privilege('authenticated', 'public.project_sessions', 'select'), 'authenticated no direct select on project_sessions');
select ok(not has_table_privilege('authenticated', 'public.project_sessions', 'insert'), 'authenticated no direct insert on project_sessions');
select ok(not has_function_privilege('anon', 'public.project_list_sessions(uuid, integer, jsonb)', 'execute'), 'anon cannot list sessions');
select ok(not has_function_privilege('public', 'public.project_list_sessions(uuid, integer, jsonb)', 'execute'), 'public cannot list sessions');
select ok(has_function_privilege('authenticated', 'public.project_list_sessions(uuid, integer, jsonb)', 'execute'), 'authenticated can list sessions');
select ok(not has_function_privilege('anon', 'public.project_read_session_events(uuid, uuid, text, text, integer, jsonb)', 'execute'), 'anon cannot read session events');
select ok(not has_function_privilege('public', 'public.project_read_session_events(uuid, uuid, text, text, integer, jsonb)', 'execute'), 'public cannot read session events');
select ok(has_function_privilege('authenticated', 'public.project_read_session_events(uuid, uuid, text, text, integer, jsonb)', 'execute'), 'authenticated can read session events');
select ok(not has_function_privilege('anon', 'public.project_sessions_apply_event()', 'execute'), 'anon cannot call trigger fn');
select ok(not has_function_privilege('authenticated', 'public.project_sessions_apply_event()', 'execute'), 'authenticated cannot call trigger fn');

-- Direct table access denied.
select pg_temp.as_anon();
select throws_ok('select * from public.project_sessions', '42501', null, 'anon direct table read denied');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select throws_ok('select * from public.project_sessions', '42501', null, 'authenticated direct table read denied');

-- Pre-migration backfill visible.
reset role;
select is((select count(*)::int from public.project_sessions where project_id=(select project_id from p1) and session_id='s-pre'), 1, 'pre-migration session backfilled');
select is((select event_count::int from public.project_sessions where project_id=(select project_id from p1) and session_id='s-pre'), 2, 'backfilled event_count');
select is((select prompt_hint from public.project_sessions where project_id=(select project_id from p1) and session_id='s-pre'), '  first prompt  ', 'backfilled earliest prompt by source_sequence');

-- Trigger projection: out-of-order source_sequence and out-of-order receipt times.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), (select source_id from s1), '31000000-0000-4000-8000-000000000002', 20, '2026-12-07T00:00:20Z', '2026-12-07T02:00:00Z', 'codex', '{"session_id":"s-ooo","hook_event_name":"SessionStart","cwd":"."}'::jsonb),
  ((select project_id from p1), (select source_id from s1), '31000000-0000-4000-8000-000000000001', 10, '2026-12-07T00:00:10Z', '2026-12-07T03:00:00Z', 'codex', '{"session_id":"s-ooo","hook_event_name":"UserPromptSubmit","cwd":".","prompt":"earliest by seq"}'::jsonb),
  ((select project_id from p1), (select source_id from s1), '31000000-0000-4000-8000-000000000003', 30, '2026-12-07T00:00:30Z', '2026-12-07T01:00:00Z', 'codex', '{"session_id":"s-ooo","hook_event_name":"ToolUse","cwd":"."}'::jsonb);

reset role;
select is((select event_count::int from public.project_sessions where project_id=(select project_id from p1) and source_id=(select source_id from s1) and agent='codex' and session_id='s-ooo'), 3, 'ooo session event_count');
select is((select first_received_at from public.project_sessions where project_id=(select project_id from p1) and source_id=(select source_id from s1) and agent='codex' and session_id='s-ooo'), '2026-12-07T01:00:00Z'::timestamptz, 'first_received_at uses min received_at despite insert order');
select is((select last_received_at from public.project_sessions where project_id=(select project_id from p1) and source_id=(select source_id from s1) and agent='codex' and session_id='s-ooo'), '2026-12-07T03:00:00Z'::timestamptz, 'last_received_at uses max received_at');
select is((select prompt_source_sequence::bigint from public.project_sessions where project_id=(select project_id from p1) and source_id=(select source_id from s1) and agent='codex' and session_id='s-ooo'), 10::bigint, 'prompt selected by earliest source_sequence');
select is((select prompt_hint from public.project_sessions where project_id=(select project_id from p1) and source_id=(select source_id from s1) and agent='codex' and session_id='s-ooo'), 'earliest by seq', 'prompt hint matches earliest sequence');

-- Later append with later prompt does not replace earlier prompt; prompt cap enforced.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), (select source_id from s1), '31000000-0000-4000-8000-000000000004', 40, '2026-12-07T00:00:40Z', '2026-12-07T04:00:00Z', 'codex', '{"session_id":"s-ooo","hook_event_name":"UserPromptSubmit","cwd":".","prompt":"later prompt should not win"}'::jsonb);
reset role;
select is((select prompt_hint from public.project_sessions where project_id=(select project_id from p1) and source_id=(select source_id from s1) and agent='codex' and session_id='s-ooo'), 'earliest by seq', 'later prompt does not replace earlier prompt');
select is((select event_count::int from public.project_sessions where project_id=(select project_id from p1) and source_id=(select source_id from s1) and agent='codex' and session_id='s-ooo'), 4, 'append updated count');

-- Prompt cap at 240 chars.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), (select source_id from s1), '31000000-0000-4000-8000-000000000010', 50, '2026-12-07T00:00:50Z', '2026-12-07T05:00:00Z', 'codex', jsonb_build_object('session_id','s-cap','hook_event_name','UserPromptSubmit','cwd','.','prompt',repeat('x',300)));
reset role;
select is((select char_length(prompt_hint) from public.project_sessions where project_id=(select project_id from p1) and session_id='s-cap'), 240, 'prompt hint capped at 240');
select is((select prompt_hint from public.project_sessions where project_id=(select project_id from p1) and session_id='s-cap'), repeat('x',240), 'prompt hint content capped');

-- Same session_id, different agent => different session rows.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), (select source_id from s1), '32000000-0000-4000-8000-000000000001', 60, '2026-12-07T00:01:00Z', '2026-12-07T06:00:00Z', 'claude-code', '{"session_id":"s-shared","hook_event_name":"SessionStart","cwd":"."}'::jsonb),
  ((select project_id from p1), (select source_id from s1), '32000000-0000-4000-8000-000000000002', 61, '2026-12-07T00:01:01Z', '2026-12-07T06:00:01Z', 'codex', '{"session_id":"s-shared","hook_event_name":"SessionStart","cwd":"."}'::jsonb);
reset role;
select is((select count(*)::int from public.project_sessions where project_id=(select project_id from p1) and source_id=(select source_id from s1) and session_id='s-shared'), 2, 'same session_id different agents are separate rows');

-- Same agent+session_id, different source => different session rows.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), '20000000-0000-4000-8000-000000000002', '33000000-0000-4000-8000-000000000001', 1, '2026-12-07T00:02:00Z', '2026-12-07T07:00:00Z', 'codex', '{"session_id":"s-shared","hook_event_name":"SessionStart","cwd":"."}'::jsonb);
reset role;
select is((select count(*)::int from public.project_sessions where project_id=(select project_id from p1) and session_id='s-shared' and agent='codex'), 2, 'same session_id+agent different sources are separate rows');

-- Session list: owner only, shape, order.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select throws_ok(
  format($$select public.project_list_sessions(%L::uuid)$$, (select project_id from p1)),
  'P0002', 'project not found', 'other owner cannot list sessions');
select throws_ok(
  $$select public.project_list_sessions('00000000-0000-0000-0000-000000000099'::uuid)$$,
  'P0002', 'project not found', 'missing project generic not found');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table list1 on commit drop as
select public.project_list_sessions((select project_id from p1), 2, null) as res;
grant select on list1 to anon, authenticated;
select is((select (res ->> 'schema_version')::int from list1), 1, 'list schema_version');
select is((select (res ->> 'project_id')::uuid from list1), (select project_id from p1), 'list project_id');
select is((select array_agg(k order by k) from jsonb_object_keys((select res from list1)) k), array['next_cursor','project_id','schema_version','sessions'], 'list top-level shape');
select is((select jsonb_array_length(res -> 'sessions') from list1), 2, 'list respects limit');
select ok((select (res -> 'next_cursor') is not null from list1), 'list has next_cursor');
select is((select array_agg(k order by k) from jsonb_object_keys((select res -> 'next_cursor' from list1)) k), array['agent','last_received_at','session_id','source_id'], 'list cursor shape');
select is((select array_agg(k order by k) from jsonb_object_keys((select res -> 'sessions' -> 0 from list1)) k), array['agent','event_count','first_received_at','last_received_at','project_id','prompt_hint','session_id','source_id'], 'session row shape');

-- List order: last_received_at desc, source_id desc, agent desc, session_id desc.
reset role;
create temp table expected_sessions on commit drop as
select source_id::text, agent, session_id
from public.project_sessions
where project_id = (select project_id from p1)
order by last_received_at desc, source_id desc, agent desc, session_id desc;
grant select on expected_sessions to anon, authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is((select res -> 'sessions' -> 0 ->> 'session_id' from list1), (select session_id from expected_sessions limit 1 offset 0), 'list row 1 ordered');
select is((select res -> 'sessions' -> 1 ->> 'session_id' from list1), (select session_id from expected_sessions limit 1 offset 1), 'list row 2 ordered');

-- Page through list with cursor (no duplicates / full coverage). Stop when next_cursor is null.
create temp table list2 on commit drop as
select public.project_list_sessions((select project_id from p1), 2, (select res -> 'next_cursor' from list1)) as res;
create temp table list3 on commit drop as
select public.project_list_sessions((select project_id from p1), 2, (select res -> 'next_cursor' from list2)) as res;
grant select on list2 to anon, authenticated;
grant select on list3 to anon, authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is((select res -> 'next_cursor' from list3), 'null'::jsonb, 'list last page null cursor');
select is(
  (select count(*)::int from (
    select (e->>'source_id')||'|'||(e->>'agent')||'|'||(e->>'session_id') as k from jsonb_array_elements((select res -> 'sessions' from list1)) e
    union all select (e->>'source_id')||'|'||(e->>'agent')||'|'||(e->>'session_id') from jsonb_array_elements((select res -> 'sessions' from list2)) e
    union all select (e->>'source_id')||'|'||(e->>'agent')||'|'||(e->>'session_id') from jsonb_array_elements((select res -> 'sessions' from list3)) e
  ) ids),
  (select jsonb_array_length(public.project_list_sessions((select project_id from p1), 50, null) -> 'sessions')),
  'list pagination covers all sessions');
select is(
  (select count(distinct k)::int from (
    select (e->>'source_id')||'|'||(e->>'agent')||'|'||(e->>'session_id') as k from jsonb_array_elements((select res -> 'sessions' from list1)) e
    union all select (e->>'source_id')||'|'||(e->>'agent')||'|'||(e->>'session_id') from jsonb_array_elements((select res -> 'sessions' from list2)) e
    union all select (e->>'source_id')||'|'||(e->>'agent')||'|'||(e->>'session_id') from jsonb_array_elements((select res -> 'sessions' from list3)) e
  ) ids),
  (select jsonb_array_length(public.project_list_sessions((select project_id from p1), 50, null) -> 'sessions')),
  'list pagination no duplicates');

-- Fresh refresh after append sees moved/updated session (stable-dataset, not watermark).
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), (select source_id from s1), '34000000-0000-4000-8000-000000000001', 70, '2026-12-07T00:03:00Z', '2026-12-07T09:00:00Z', 'codex', '{"session_id":"s-pre","hook_event_name":"ToolUse","cwd":"."}'::jsonb);
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is(
  (public.project_list_sessions((select project_id from p1), 1, null) -> 'sessions' -> 0 ->> 'session_id'),
  's-pre', 'fresh refresh sees updated session moved to top');
select is(
  ((public.project_list_sessions((select project_id from p1), 50, null) -> 'sessions') @? '$[*] ? (@.session_id == "s-pre").event_count')::text,
  'true', 'fresh refresh result contains s-pre');

-- Cursor validation (list).
select throws_ok(format($$select public.project_list_sessions(%L::uuid, 2, '{"bad":1}'::jsonb)$$, (select project_id from p1)), '22023', null, 'list cursor missing keys rejected');
select throws_ok(format($$select public.project_list_sessions(%L::uuid, 2, '[]'::jsonb)$$, (select project_id from p1)), '22023', null, 'list cursor array rejected');
select throws_ok(format($$select public.project_list_sessions(%L::uuid, 2, '{"last_received_at":"2026-12-07T01:00:00Z","source_id":"20000000-0000-4000-8000-000000000001","agent":"codex","session_id":"s-pre","x":1}'::jsonb)$$, (select project_id from p1)), '22023', null, 'list cursor extra key rejected');
select throws_ok(format($$select public.project_list_sessions(%L::uuid, 2, '{"last_received_at":1,"source_id":"20000000-0000-4000-8000-000000000001","agent":"codex","session_id":"s-pre"}'::jsonb)$$, (select project_id from p1)), '22023', null, 'list cursor bad timestamp type rejected');
select throws_ok(format($$select public.project_list_sessions(%L::uuid, 2, '{"last_received_at":"not-time","source_id":"20000000-0000-4000-8000-000000000001","agent":"codex","session_id":"s-pre"}'::jsonb)$$, (select project_id from p1)), '22023', null, 'list cursor bad timestamp rejected');
select throws_ok(format($$select public.project_list_sessions(%L::uuid, 2, '{"last_received_at":"2026-12-07T01:00:00Z","source_id":"nope","agent":"codex","session_id":"s-pre"}'::jsonb)$$, (select project_id from p1)), '22023', null, 'list cursor bad source_id rejected');
select throws_ok(format($$select public.project_list_sessions(%L::uuid, 2, '{"last_received_at":"2026-12-07T01:00:00Z","source_id":"20000000-0000-4000-8000-000000000001","agent":"evil","session_id":"s-pre"}'::jsonb)$$, (select project_id from p1)), '22023', null, 'list cursor bad agent rejected');
select throws_ok(format($$select public.project_list_sessions(%L::uuid, 2, '{"last_received_at":"2026-12-07T01:00:00Z","source_id":"20000000-0000-4000-8000-000000000001","agent":"codex","session_id":""}'::jsonb)$$, (select project_id from p1)), '22023', null, 'list cursor bad session_id rejected');
select throws_ok(format($$select public.project_list_sessions(%L::uuid, 0, null)$$, (select project_id from p1)), '22023', null, 'list limit 0 rejected');
select throws_ok(format($$select public.project_list_sessions(%L::uuid, 51, null)$$, (select project_id from p1)), '22023', null, 'list limit 51 rejected');

select throws_ok(format($$select public.project_list_sessions(%L::uuid, 2, 'null'::jsonb)$$, (select project_id from p1)), '22023', null, 'list json null cursor rejected');
select throws_ok(format($$select public.project_list_sessions(%L::uuid, null, null)$$, (select project_id from p1)), '22023', null, 'list null limit rejected');

-- Anon call rejected.
select pg_temp.as_anon();
select throws_ok(format($$select public.project_list_sessions(%L::uuid)$$, (select project_id from p1)), '42501', null, 'anon list rejected');

-- Session event read: owner/shape/order/scoping.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select throws_ok(
  format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre')$$, (select project_id from p1), (select source_id from s1)),
  'P0002', 'project not found', 'other owner cannot read session events');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table se1 on commit drop as
select public.project_read_session_events((select project_id from p1), (select source_id from s1), 'codex', 's-ooo', 2, null) as res;
grant select on se1 to anon, authenticated;
select is((select (res ->> 'schema_version')::int from se1), 1, 'session events schema_version');
select is((select (res ->> 'project_id')::uuid from se1), (select project_id from p1), 'session events project_id');
select is((select (res ->> 'source_id')::uuid from se1), (select source_id from s1), 'session events source_id');
select is((select res ->> 'agent' from se1), 'codex', 'session events agent');
select is((select res ->> 'session_id' from se1), 's-ooo', 'session events session_id');
select is((select array_agg(k order by k) from jsonb_object_keys((select res from se1)) k), array['agent','events','next_cursor','project_id','schema_version','session_id','source_id'], 'session events top-level shape');
select is((select array_agg(k order by k) from jsonb_object_keys((select res -> 'events' -> 0 from se1)) k), array['agent','event_id','payload','project_id','received_at','recorded_at','source_id','source_sequence'], 'session event row shape same as #159');
select is((select jsonb_array_length(res -> 'events') from se1), 2, 'session events respects limit');
select ok((select (res -> 'next_cursor') is not null from se1), 'session events has next_cursor');
select is((select array_agg(k order by k) from jsonb_object_keys((select res -> 'next_cursor' from se1)) k), array['event_id','source_sequence'], 'session events cursor shape');

-- Ordered by source_sequence asc, event_id asc.
select is((select (res -> 'events' -> 0 ->> 'source_sequence')::bigint from se1), 10::bigint, 'session events first row seq 10');
select is((select (res -> 'events' -> 1 ->> 'source_sequence')::bigint from se1), 20::bigint, 'session events second row seq 20');

-- Cursor page continues.
create temp table se2 on commit drop as
select public.project_read_session_events((select project_id from p1), (select source_id from s1), 'codex', 's-ooo', 2, (select res -> 'next_cursor' from se1)) as res;
grant select on se2 to anon, authenticated;
select is((select (res -> 'events' -> 0 ->> 'source_sequence')::bigint from se2), 30::bigint, 'session events page 2 starts at seq 30');
select is((select jsonb_array_length(res -> 'events') from se2), 2, 'session events page 2 size');
select is((select res -> 'next_cursor' from se2), 'null'::jsonb, 'session events last page null cursor');

-- Full traversal no dupes / no skips.
select is(
  (select count(*)::int from (
    select e->>'event_id' as id from jsonb_array_elements((select res -> 'events' from se1)) e
    union all select e->>'event_id' from jsonb_array_elements((select res -> 'events' from se2)) e
  ) ids),
  4, 'session traversal count');
select is(
  (select count(distinct id)::int from (
    select e->>'event_id' as id from jsonb_array_elements((select res -> 'events' from se1)) e
    union all select e->>'event_id' from jsonb_array_elements((select res -> 'events' from se2)) e
  ) ids),
  4, 'session traversal distinct');

-- Session scoping: does not return other agent/source/session events.
select is(
  (select jsonb_array_length(public.project_read_session_events((select project_id from p1), (select source_id from s1), 'claude-code', 's-shared', 5, null) -> 'events')),
  1, 'session read scoped to agent');
select is(
  (select jsonb_array_length(public.project_read_session_events((select project_id from p1), '20000000-0000-4000-8000-000000000002'::uuid, 'codex', 's-shared', 5, null) -> 'events')),
  1, 'session read scoped to source');
select is(
  (select jsonb_array_length(public.project_read_session_events((select project_id from p1), (select source_id from s1), 'codex', 's-pre', 5, null) -> 'events')),
  3, 'session read scoped to session_id only');

-- Unknown/missing session returns empty page (generic, no existence leak).
select is((select jsonb_array_length(public.project_read_session_events((select project_id from p1), (select source_id from s1), 'codex', 'nope', 5, null) -> 'events')), 0, 'unknown session returns empty events');
select is((select public.project_read_session_events((select project_id from p1), (select source_id from s1), 'codex', 'nope', 5, null) -> 'next_cursor'), 'null'::jsonb, 'unknown session null cursor');

-- Revoked source history remains readable.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), '20000000-0000-4000-8000-000000000002', '35000000-0000-4000-8000-000000000001', 2, '2026-12-07T00:04:00Z', '2026-12-07T08:00:00Z', 'codex', '{"session_id":"s-rev","hook_event_name":"SessionStart","cwd":"."}'::jsonb);
update public.project_sources set revoked_at = now() where id = '20000000-0000-4000-8000-000000000002';
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select ok(exists (
  select 1 from jsonb_array_elements((public.project_list_sessions((select project_id from p1), 50, null) -> 'sessions')) s
  where s ->> 'session_id' = 's-rev' and s ->> 'source_id' = '20000000-0000-4000-8000-000000000002'
), 'revoked source session still listed');
select is((select jsonb_array_length(public.project_read_session_events((select project_id from p1), '20000000-0000-4000-8000-000000000002'::uuid, 'codex', 's-rev', 5, null) -> 'events')), 1, 'revoked source session events still readable');

-- Malformed params/cursors for session read.
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'bad','s-pre',5,null)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'bad agent rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','',5,null)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'empty session_id rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',0,null)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'limit 0 rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',6,null)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'limit 6 rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',5,'[]'::jsonb)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'session cursor array rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',5,'{"source_sequence":1}'::jsonb)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'session cursor missing event_id rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',5,'null'::jsonb)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'session json null cursor rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',5,'{"source_sequence":1,"event_id":"31000000-0000-4000-8000-000000000001","x":1}'::jsonb)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'session cursor extra key rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',5,'{"source_sequence":"1","event_id":"31000000-0000-4000-8000-000000000001"}'::jsonb)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'session cursor string sequence rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',5,'{"source_sequence":-1,"event_id":"31000000-0000-4000-8000-000000000001"}'::jsonb)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'session cursor negative sequence rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',5,'{"source_sequence":1.5,"event_id":"31000000-0000-4000-8000-000000000001"}'::jsonb)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'session cursor float sequence rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',5,'{"source_sequence":9007199254740992,"event_id":"31000000-0000-4000-8000-000000000001"}'::jsonb)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'session cursor sequence above JS safe integer rejected');
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',5,'{"source_sequence":1,"event_id":"nope"}'::jsonb)$$, (select project_id from p1), (select source_id from s1)), '22023', null, 'session cursor bad event_id rejected');

-- Anon rejected.
select pg_temp.as_anon();
select throws_ok(format($$select public.project_read_session_events(%L::uuid,%L::uuid,'codex','s-pre',5,null)$$, (select project_id from p1), (select source_id from s1)), '42501', null, 'anon session read rejected');

-- Tie ordering for session list: same last_received_at.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), (select source_id from s1), '36000000-0000-4000-8000-000000000001', 80, '2026-12-07T00:05:00Z', '2026-12-07T10:00:00.000001Z', 'codex', '{"session_id":"s-tie-a","hook_event_name":"SessionStart","cwd":"."}'::jsonb),
  ((select project_id from p1), '20000000-0000-4000-8000-000000000002', '36000000-0000-4000-8000-000000000002', 3, '2026-12-07T00:05:00Z', '2026-12-07T10:00:00.000001Z', 'codex', '{"session_id":"s-tie-b","hook_event_name":"SessionStart","cwd":"."}'::jsonb);
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is(
  (select count(*)::int from jsonb_array_elements((public.project_list_sessions((select project_id from p1), 50, null) -> 'sessions')) s
   where (s->>'last_received_at')::timestamptz = '2026-12-07T10:00:00.000001Z'::timestamptz),
  2, 'tied sessions both returned');
reset role;
create temp table tie_expected on commit drop as
select source_id::text as source_id, agent, session_id
from public.project_sessions
where project_id=(select project_id from p1) and last_received_at='2026-12-07T10:00:00.000001Z'::timestamptz
order by last_received_at desc, source_id desc, agent desc, session_id desc;
grant select on tie_expected to anon, authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is(
  (select array_agg(s->>'session_id' order by ord) from jsonb_array_elements((public.project_list_sessions((select project_id from p1), 50, null) -> 'sessions')) with ordinality as t(s,ord)
   where (s->>'last_received_at')::timestamptz='2026-12-07T10:00:00.000001Z'::timestamptz),
  (select array_agg(session_id order by rn) from (select session_id, row_number() over() rn from tie_expected) x),
  'tied sessions ordered by keyset tie breakers');

select * from finish();
rollback;
