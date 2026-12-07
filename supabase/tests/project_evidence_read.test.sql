-- Bounded owner-only stored project evidence reads (#159). Run with supabase test db.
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

-- Tenant A owns project P1 with two sources (one will be revoked). Tenant B owns P2.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table p1 on commit drop as select * from public.project_create('Alpha', 'full-project-v1');
create temp table p_empty on commit drop as select * from public.project_create('Empty', 'full-project-v1');
grant select on p1 to anon, authenticated;
grant select on p_empty to anon, authenticated;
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

-- Seed events directly (privileged) to control ties/received_at precisely.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  -- same received_at, different source/event to test stable tie-breakers
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), '10000000-0000-4000-8000-000000000001', 1,  '2026-12-07T00:00:01.000Z', '2026-12-07T01:00:00.000001+00', 'codex',       '{"session_id":"s1","hook_event_name":"Start","cwd":".","note":"hello [redacted]"}'::jsonb),
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex2), '10000000-0000-4000-8000-000000000002', 1,  '2026-12-07T00:00:01.000Z', '2026-12-07T01:00:00.000001+00', 'claude-code', '{"session_id":"s2","hook_event_name":"Start","cwd":"."}'::jsonb),
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), '10000000-0000-4000-8000-000000000003', 2,  '2026-12-07T00:00:02.000Z', '2026-12-07T01:00:00.000001+00', 'codex',       '{"session_id":"s1","hook_event_name":"Edit","cwd":"."}'::jsonb),
  -- sparse sequence, different received_at
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), '10000000-0000-4000-8000-000000000010', 10, '2026-12-07T00:00:10.000Z', '2026-12-07T02:00:00.123456+00', 'opencode',    '{"session_id":"s3","hook_event_name":"Tool","cwd":"."}'::jsonb),
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex2), '10000000-0000-4000-8000-000000000011', 5,  '2026-12-07T00:00:11.000Z', '2026-12-07T00:30:00.000000+00', 'pi',          '{"session_id":"s4","hook_event_name":"Stop","cwd":"."}'::jsonb),
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex2), '10000000-0000-4000-8000-000000000012', 6,  '2026-12-07T00:00:12.000Z', '2026-12-07T02:00:00.654321+00', 'claude-code', '{"session_id":"s2","hook_event_name":"Stop","cwd":"."}'::jsonb);

-- Revoke source 2 after its events were stored (history must remain readable).
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select public.project_source_revoke((select project_id from p1), (select (payload->>'source_id')::uuid from ex2));

-- Grants/privileges.
select ok(
  not has_function_privilege('anon', 'public.project_read_events(uuid, integer, jsonb)', 'execute'),
  'anon cannot execute project_read_events');
select ok(
  not has_function_privilege('public', 'public.project_read_events(uuid, integer, jsonb)', 'execute'),
  'public cannot execute project_read_events');
select ok(
  has_function_privilege('authenticated', 'public.project_read_events(uuid, integer, jsonb)', 'execute'),
  'authenticated can execute project_read_events');
select ok(
  not has_table_privilege('anon', 'public.project_events', 'select'),
  'anon has no direct select on project_events');
select ok(
  not has_table_privilege('authenticated', 'public.project_events', 'select'),
  'authenticated has no direct select on project_events');

-- Direct table access denied.
select pg_temp.as_anon();
select throws_ok('select * from public.project_events', '42501', null, 'anon direct table read denied');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select throws_ok('select * from public.project_events', '42501', null, 'authenticated direct table read denied');

-- Anon call rejected (execute already revoked; permission denied is the boundary).
select pg_temp.as_anon();
select throws_ok(
  format($$select public.project_read_events(%L::uuid)$$, (select project_id from p1)),
  '42501', null, 'anon read rejected');

-- Cross-tenant and missing project fail generically.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select throws_ok(
  format($$select public.project_read_events(%L::uuid)$$, (select project_id from p1)),
  'P0002', 'project not found', 'other owner gets generic not found');
select throws_ok(
  $$select public.project_read_events('00000000-0000-0000-0000-000000000099'::uuid)$$,
  'P0002', 'project not found', 'missing project gets generic not found');

-- Forged credential is not an auth mechanism (function takes no credential and anon cannot call).
select pg_temp.as_anon();
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, null)$$, (select project_id from p1)),
  '42501', null, 'credentialless anon cannot read even with known project id');

-- Owner reads own project: first page.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table page1 on commit drop as
select public.project_read_events((select project_id from p1), 2, null) as res;
grant select on page1 to anon, authenticated;

select is((select (res ->> 'schema_version')::int from page1), 1, 'response schema_version is 1');
select is((select (res ->> 'project_id')::uuid from page1), (select project_id from p1), 'response project_id matches');
select is(
  (select array_agg(k order by k) from jsonb_object_keys((select res from page1)) k),
  array['events','next_cursor','project_id','schema_version'],
  'top-level response shape is exact');
select is((select jsonb_typeof(res -> 'events') from page1), 'array', 'events is array');
select is((select jsonb_array_length(res -> 'events') from page1), 2, 'first page respects limit');
select ok((select (res -> 'next_cursor') is not null and jsonb_typeof(res -> 'next_cursor') = 'object' from page1), 'next_cursor present when more rows exist');
select is(
  (select array_agg(k order by k) from jsonb_object_keys((select res -> 'next_cursor' from page1)) k),
  array['event_id','received_at','source_id'],
  'next_cursor shape is exact');

-- Exact event field shape.
select is(
  (select array_agg(k order by k) from jsonb_object_keys((select res -> 'events' -> 0 from page1)) k),
  array['agent','event_id','payload','project_id','received_at','recorded_at','source_id','source_sequence'],
  'event field shape is exact');

-- Deterministic order: received_at desc, source_id desc, event_id desc.
-- tied received_at 2026-12-07T01:00:00.000001Z: rows are (s2, ...0002), (s1, ...0003), (s1, ...0001) depending on uuid desc.
-- ex2 source_id and ex1 source_id are random UUIDs; order must follow actual UUID desc.
-- We assert by reading expected order via same ORDER BY.
reset role;
create temp table expected on commit drop as
select event_id::text as event_id
from public.project_events
where project_id = (select project_id from p1)
order by received_at desc, source_id desc, event_id desc;
grant select on expected to anon, authenticated;

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is(
  (select res -> 'events' -> 0 ->> 'event_id' from page1),
  (select event_id from expected limit 1 offset 0),
  'page 1 row 1 follows stable order');
select is(
  (select res -> 'events' -> 1 ->> 'event_id' from page1),
  (select event_id from expected limit 1 offset 1),
  'page 1 row 2 follows stable order');

-- Provenance/masking preserved.
select is(
  (select res -> 'events' -> 0 ->> 'project_id' from page1),
  (select project_id::text from p1),
  'event project_id preserved');
select ok((select (res -> 'events' -> 0 ->> 'recorded_at') is not null from page1), 'recorded_at present');
select ok((select (res -> 'events' -> 0 ->> 'received_at') is not null from page1), 'received_at present');
select is(
  (select count(*)::int
   from jsonb_array_elements((public.project_read_events((select project_id from p1), 5, null) -> 'events')) e
   where e::text like '%qk_0123456789abcdef%'),
  0,
  'read path does not expose raw secret');
select is(
  (select count(*)::int
   from jsonb_array_elements((public.project_read_events((select project_id from p1), 5, null) -> 'events')) e
   where e -> 'payload' ->> 'note' = 'hello [redacted]'),
  1,
  'masked payload value preserved as stored');

-- Revoked source history is still readable.
select ok(
  exists (
    select 1
    from jsonb_array_elements((public.project_read_events((select project_id from p1), 5, null) -> 'events')) e
    where (e ->> 'source_id')::uuid = (select (payload->>'source_id')::uuid from ex2)
  ),
  'revoked source retained history is readable by owner');

-- Empty project returns empty page.
create temp table empty_page on commit drop as
select public.project_read_events((select project_id from p_empty), 5, null) as res;
grant select on empty_page to anon, authenticated;
select is((select jsonb_array_length(res -> 'events') from empty_page), 0, 'empty project returns empty events');
select is((select res -> 'next_cursor' from empty_page), 'null'::jsonb, 'empty project has null next_cursor');

-- Page through all rows: no duplicates, no skips, stable dataset covered once.
create temp table page2 on commit drop as
select public.project_read_events(
  (select project_id from p1), 2,
  (select res -> 'next_cursor' from page1)
) as res;
grant select on page2 to anon, authenticated;
create temp table page3 on commit drop as
select public.project_read_events(
  (select project_id from p1), 2,
  (select res -> 'next_cursor' from page2)
) as res;
grant select on page3 to anon, authenticated;
select is((select jsonb_array_length(res -> 'events') from page2), 2, 'page 2 has 2 rows');
select is((select jsonb_array_length(res -> 'events') from page3), 2, 'page 3 has 2 rows');
select is((select res -> 'next_cursor' from page3), 'null'::jsonb, 'last non-empty page has null next_cursor (client stops)');

select is(
  (
    select count(*)::int from (
      select e ->> 'event_id' as id from jsonb_array_elements((select res -> 'events' from page1)) e
      union all select e ->> 'event_id' from jsonb_array_elements((select res -> 'events' from page2)) e
      union all select e ->> 'event_id' from jsonb_array_elements((select res -> 'events' from page3)) e
    ) ids
  ),
  6,
  'traversal visits every row exactly once by count');
select is(
  (
    select count(*)::int from (
      select e ->> 'event_id' as id from jsonb_array_elements((select res -> 'events' from page1)) e
      union all select e ->> 'event_id' from jsonb_array_elements((select res -> 'events' from page2)) e
      union all select e ->> 'event_id' from jsonb_array_elements((select res -> 'events' from page3)) e
    ) ids group by () having count(*) = count(distinct id)
  ),
  6,
  'traversal has no duplicate event ids');
select is(
  (
    select array_agg(id order by ord) from (
      select e ->> 'event_id' as id, row_number() over () as ord from (
        select e, 1 as page, ord from jsonb_array_elements((select res -> 'events' from page1)) with ordinality as t(e, ord)
        union all select e, 2 as page, ord from jsonb_array_elements((select res -> 'events' from page2)) with ordinality as t(e, ord)
        union all select e, 3 as page, ord from jsonb_array_elements((select res -> 'events' from page3)) with ordinality as t(e, ord)
      ) s order by page, ord
    ) ordered
  ),
  (select array_agg(event_id order by rn) from (select event_id, row_number() over () rn from expected) t),
  'traversal order matches expected stable order');

-- Cursor round-trip preserves precision (cursor uses returned received_at value).
select is(
  (select (res -> 'events' -> (jsonb_array_length(res -> 'events') - 1) ->> 'received_at') from page1),
  (select (res -> 'next_cursor' ->> 'received_at') from page1),
  'next_cursor received_at matches last returned row');
select is(
  (select (res -> 'events' -> (jsonb_array_length(res -> 'events') - 1) ->> 'event_id') from page1),
  (select (res -> 'next_cursor' ->> 'event_id') from page1),
  'next_cursor event_id matches last returned row');
select is(
  (select (res -> 'events' -> (jsonb_array_length(res -> 'events') - 1) ->> 'source_id') from page1),
  (select (res -> 'next_cursor' ->> 'source_id') from page1),
  'next_cursor source_id matches last returned row');
select ok(
  (select (res -> 'next_cursor' ->> 'received_at') from page1) ~ '\.\d{6}[+-]',
  'next_cursor preserves microsecond precision');

-- Malformed/partial cursor and bad limits.
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":"2026-12-07T01:00:00Z","source_id":"10000000-0000-4000-8000-000000000001"}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'partial cursor rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":"2026-12-07T01:00:00Z","source_id":"10000000-0000-4000-8000-000000000001","event_id":"10000000-0000-4000-8000-000000000002","extra":1}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'cursor with extra key rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '[]'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'array cursor rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '"x"'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'string cursor rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":null,"source_id":"10000000-0000-4000-8000-000000000001","event_id":"10000000-0000-4000-8000-000000000002"}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'null cursor field rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":"not-a-time","source_id":"10000000-0000-4000-8000-000000000001","event_id":"10000000-0000-4000-8000-000000000002"}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'bad timestamp cursor rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":"2026-12-07 01:00:00","source_id":"10000000-0000-4000-8000-000000000001","event_id":"10000000-0000-4000-8000-000000000002"}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'timestamp without timezone rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":"2026-12-07T01:00:00Z","source_id":"not-a-uuid","event_id":"10000000-0000-4000-8000-000000000002"}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'bad source_id cursor rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":"2026-12-07T01:00:00Z","source_id":"10000000-0000-4000-8000-000000000001","event_id":"nope"}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'bad event_id cursor rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 0, null)$$, (select project_id from p1)),
  '22023', null, 'limit 0 rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, -1, null)$$, (select project_id from p1)),
  '22023', null, 'negative limit rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 6, null)$$, (select project_id from p1)),
  '22023', null, 'limit above max rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, null, null)$$, (select project_id from p1)),
  '22023', null, 'null limit rejected');

-- Ties: rows sharing received_at are all returned and ordered by source_id desc, event_id desc.
select is(
  (
    select count(*)::int
    from jsonb_array_elements((public.project_read_events((select project_id from p1), 5, null) -> 'events')) e
    where (e ->> 'received_at')::timestamptz = '2026-12-07T01:00:00.000001+00'::timestamptz
  ),
  3,
  'all tied-timestamp rows are returned');
reset role;
create temp table tied_expected on commit drop as
select array_agg(event_id::text order by source_id desc, event_id desc) as ids
from public.project_events
where project_id = (select project_id from p1) and received_at = '2026-12-07T01:00:00.000001+00'::timestamptz;
grant select on tied_expected to anon, authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is(
  (
    select array_agg(e ->> 'event_id' order by ord)
    from jsonb_array_elements((public.project_read_events((select project_id from p1), 5, null) -> 'events')) with ordinality as t(e, ord)
    where (e ->> 'received_at')::timestamptz = '2026-12-07T01:00:00.000001+00'::timestamptz
  ),
  (select ids from tied_expected),
  'tied rows ordered by source_id desc then event_id desc');

-- Sparse sequences do not affect page completeness (sequence 10 and 5 present across full traversal).
select ok(
  exists (
    select 1 from jsonb_array_elements((public.project_read_events((select project_id from p1), 5, null) -> 'events')) e
    where (e ->> 'source_sequence')::bigint = 10
  ),
  'sparse sequence 10 is returned');
select ok(
  exists (
    select 1 from (
      select e from jsonb_array_elements((select res -> 'events' from page1)) e
      union all select e from jsonb_array_elements((select res -> 'events' from page2)) e
      union all select e from jsonb_array_elements((select res -> 'events' from page3)) e
    ) all_events
    where (e ->> 'source_sequence')::bigint = 5
  ),
  'sparse sequence 5 is returned');

-- New append is visible on a fresh traversal from the newest page.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ((select project_id from p1), (select (payload->>'source_id')::uuid from ex1), '10000000-0000-4000-8000-000000000099', 99, '2026-12-07T03:00:00.000Z', '2026-12-07T03:00:00.000000+00', 'codex', '{"session_id":"s-new","hook_event_name":"Late","cwd":"."}'::jsonb);
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select ok(
  exists (
    select 1 from jsonb_array_elements((public.project_read_events((select project_id from p1), 5, null) -> 'events')) e
    where e ->> 'event_id' = '10000000-0000-4000-8000-000000000099'
  ),
  'fresh traversal sees newly appended row');
select is(
  (public.project_read_events((select project_id from p1), 1, null) -> 'events' -> 0 ->> 'event_id'),
  '10000000-0000-4000-8000-000000000099',
  'newest row appears first on fresh read');

-- Bounded near-max payload response.
reset role;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload)
select
  (select project_id from p1),
  (select (payload->>'source_id')::uuid from ex1),
  ('20000000-0000-4000-8000-0000000000' || lpad(gs::text, 2, '0'))::uuid,
  100 + gs,
  '2026-12-07T04:00:00.000Z'::timestamptz,
  ('2026-12-07T04:00:0' || gs || '.000000+00')::timestamptz,
  'codex',
  jsonb_build_object('session_id', 'big', 'hook_event_name', 'Big', 'cwd', '.', 'blob', repeat('a', 500000))
from generate_series(1, 5) gs;

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select is(jsonb_array_length(public.project_read_events((select project_id from p1), 5, null) -> 'events'), 5, 'max page returns 5 events');
select ok(octet_length((public.project_read_events((select project_id from p1), 5, null))::text) < 4194304, 'max page is below 4MiB encoded');
select ok(octet_length((public.project_read_events((select project_id from p1), 5, null))::text) > 2000000, 'near-max page exercises large payloads');

-- Cursor with unknown field type / null cursor object rejected.
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":"2026-12-07T01:00:00Z","source_id":null,"event_id":"10000000-0000-4000-8000-000000000002"}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'null source_id rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":"2026-12-07T01:00:00Z","source_id":"10000000-0000-4000-8000-000000000001","event_id":null}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'null event_id rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":"2026-12-07T01:00:00.000000+00garbage","source_id":"10000000-0000-4000-8000-000000000001","event_id":"10000000-0000-4000-8000-000000000002"}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'timestamp with trailing garbage rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, 'null'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'json null cursor rejected');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":123,"source_id":"10000000-0000-4000-8000-000000000001","event_id":"10000000-0000-4000-8000-000000000002"}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'numeric received_at cursor rejected');
select lives_ok(
  format($$select public.project_read_events(%L::uuid, 1, null)$$, (select project_id from p1)),
  'limit 1 is accepted');
select is(jsonb_array_length(public.project_read_events((select project_id from p1), 1, null) -> 'events'), 1, 'limit 1 returns one row');
select throws_ok(
  $$select public.project_read_events(null, 5, null)$$,
  'P0002', 'project not found', 'null project_id rejected generically');
select throws_ok(
  format($$select public.project_read_events(%L::uuid, 5, '{"received_at":"2026-12-07T01:00:60Z","source_id":"10000000-0000-4000-8000-000000000001","event_id":"10000000-0000-4000-8000-000000000002"}'::jsonb)$$, (select project_id from p1)),
  '22023', null, 'normalized invalid timestamp rejected');

select * from finish();
rollback;
