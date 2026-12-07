-- Project event ingest (#153). Run with `supabase test db`.
begin;
create extension if not exists pgtap with schema extensions;
select plan(97);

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

-- Second source for same project (replay/conflict isolation).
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

-- Valid insert.
select pg_temp.as_anon();
create temp table in1 on commit drop as
select public.project_ingest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select payload ->> 'credential' from ex1),
  '{
    "schema_version": 1,
    "events": [{
      "event_id": "11111111-1111-4111-8111-111111111111",
      "source_sequence": 1,
      "recorded_at": "2026-12-07T00:00:00.000Z",
      "agent": "codex",
      "payload": {"session_id":"s1","hook_event_name":"SessionStart","cwd":".","note":"hello qk_0123456789abcdef0123456789abcdef0123456789abcdef"}
    }]
  }'::jsonb
) as res;
grant select on in1 to anon, authenticated;

select is((select (res ->> 'schema_version')::int from in1), 1, 'insert returns schema_version 1');
select is((select (res ->> 'project_id')::uuid from in1), (select (payload ->> 'project_id')::uuid from ex1), 'insert returns project_id');
select is((select (res ->> 'source_id')::uuid from in1), (select (payload ->> 'source_id')::uuid from ex1), 'insert returns source_id');
select is(
  (select array_agg(x::text order by x::text) from jsonb_array_elements((select res -> 'acknowledged' from in1)) x),
  array['"11111111-1111-4111-8111-111111111111"'],
  'insert acknowledges event id');
select is(
  (select array_agg(k order by k) from jsonb_object_keys((select res from in1)) k),
  array['acknowledged','project_id','schema_version','source_id'],
  'insert response shape is exact');

-- Stored row exists, masking applied, timestamps/provenance present.
reset role;
select is((select count(*)::int from public.project_events where source_id = (select (payload ->> 'source_id')::uuid from ex1)), 1, 'one row stored');
select is((select agent from public.project_events where event_id = '11111111-1111-4111-8111-111111111111'::uuid), 'codex', 'agent stored');
select is((select source_sequence::bigint from public.project_events where event_id = '11111111-1111-4111-8111-111111111111'::uuid), 1::bigint, 'sequence stored');
select is((select recorded_at from public.project_events where event_id = '11111111-1111-4111-8111-111111111111'::uuid), '2026-12-07T00:00:00.000Z'::timestamptz, 'client recorded_at preserved');
select ok((select received_at from public.project_events where event_id = '11111111-1111-4111-8111-111111111111'::uuid) is not null, 'received_at stored');
select ok((select received_at >= recorded_at from public.project_events where event_id = '11111111-1111-4111-8111-111111111111'::uuid), 'received_at is not before recorded_at');
select is((select payload ->> 'cwd' from public.project_events where event_id = '11111111-1111-4111-8111-111111111111'::uuid), '.', 'payload cwd stored');
select is((select payload ->> 'note' from public.project_events where event_id = '11111111-1111-4111-8111-111111111111'::uuid), 'hello [redacted]', 'qk secret masked in stored payload');
select is((select count(*)::int from public.project_events where payload::text like '%qk_0123456789abcdef%'), 0, 'raw qk not stored');

-- Identical replay is acknowledged, no duplicate row.
select pg_temp.as_anon();
create temp table in1r on commit drop as
select public.project_ingest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select payload ->> 'credential' from ex1),
  '{
    "schema_version": 1,
    "events": [{
      "event_id": "11111111-1111-4111-8111-111111111111",
      "source_sequence": 1,
      "recorded_at": "2026-12-07T00:00:00.000Z",
      "agent": "codex",
      "payload": {"session_id":"s1","hook_event_name":"SessionStart","cwd":".","note":"hello qk_0123456789abcdef0123456789abcdef0123456789abcdef"}
    }]
  }'::jsonb
) as res;
grant select on in1r to anon, authenticated;
select is((select res -> 'acknowledged' ->> 0 from in1r), '11111111-1111-4111-8111-111111111111', 'replay acknowledged');
reset role;
select is((select count(*)::int from public.project_events where source_id = (select (payload ->> 'source_id')::uuid from ex1)), 1, 'replay did not duplicate row');

-- Reordered retry: batch with two events, replay in reverse order.
select pg_temp.as_anon();
select public.project_ingest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select payload ->> 'credential' from ex1),
  '{
    "schema_version": 1,
    "events": [
      {"event_id":"22222222-2222-4222-8222-222222222222","source_sequence":2,"recorded_at":"2026-12-07T00:00:01.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"ToolUse","cwd":"."}},
      {"event_id":"33333333-3333-4333-8333-333333333333","source_sequence":3,"recorded_at":"2026-12-07T00:00:02.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"ToolUse","cwd":"."}}
    ]
  }'::jsonb
);
create temp table reorder on commit drop as
select public.project_ingest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select payload ->> 'credential' from ex1),
  '{
    "schema_version": 1,
    "events": [
      {"event_id":"33333333-3333-4333-8333-333333333333","source_sequence":3,"recorded_at":"2026-12-07T00:00:02.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"ToolUse","cwd":"."}},
      {"event_id":"22222222-2222-4222-8222-222222222222","source_sequence":2,"recorded_at":"2026-12-07T00:00:01.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"ToolUse","cwd":"."}}
    ]
  }'::jsonb
) as res;
grant select on reorder to anon, authenticated;
select is((select jsonb_array_length(res -> 'acknowledged') from reorder), 2, 'reordered retry acknowledges both');
reset role;
select is((select count(*)::int from public.project_events where source_id = (select (payload ->> 'source_id')::uuid from ex1)), 3, 'reordered retry did not duplicate rows');

-- last_seen_at updated after acceptance.
select ok((select last_seen_at is not null from public.project_sources where id = (select (payload ->> 'source_id')::uuid from ex1)), 'last_seen_at updated after acceptance');

-- Whole-batch rollback on late invalid record.
select pg_temp.as_anon();
select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,%L,
      '{"schema_version":1,"events":[
        {"event_id":"44444444-4444-4444-8444-444444444444","source_sequence":4,"recorded_at":"2026-12-07T00:00:04.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":"."}},
        {"event_id":"not-a-uuid","source_sequence":5,"recorded_at":"2026-12-07T00:00:05.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":"."}}
      ]}'::jsonb)
  $q$, (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'late invalid record rejects batch');
reset role;
select is((select count(*)::int from public.project_events where source_id = (select (payload ->> 'source_id')::uuid from ex1) and event_id = '44444444-4444-4444-8444-444444444444'::uuid), 0, 'late invalid record did not append earlier event');

-- Whole-batch rollback on late conflicting record (conflict with existing DB row).
select pg_temp.as_anon();
select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,%L,
      '{"schema_version":1,"events":[
        {"event_id":"55555555-5555-4555-8555-555555555555","source_sequence":5,"recorded_at":"2026-12-07T00:00:05.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":"."}},
        {"event_id":"22222222-2222-4222-8222-222222222222","source_sequence":2,"recorded_at":"2026-12-07T00:00:01.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"DIFFERENT","cwd":"."}}
      ]}'::jsonb)
  $q$, (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'late conflict rejects batch');
reset role;
select is((select count(*)::int from public.project_events where source_id = (select (payload ->> 'source_id')::uuid from ex1) and event_id = '55555555-5555-4555-8555-555555555555'::uuid), 0, 'late conflict did not append earlier event');

-- Conflicting reuse: same event_id, different sequence.
select pg_temp.as_anon();
select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,%L,
      '{"schema_version":1,"events":[{"event_id":"11111111-1111-4111-8111-111111111111","source_sequence":99,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)
  $q$, (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'same event_id different sequence conflicts');

-- Conflicting reuse: same sequence, different event_id.
select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,%L,
      '{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","source_sequence":1,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)
  $q$, (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'same sequence different event_id conflicts');

-- Conflicting reuse: same ids but different payload.
select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,%L,
      '{"schema_version":1,"events":[{"event_id":"11111111-1111-4111-8111-111111111111","source_sequence":1,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":".","note":"different"}}]}'::jsonb)
  $q$, (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'same ids different payload conflicts');

-- Duplicate within batch.
select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,%L,
      '{"schema_version":1,"events":[
        {"event_id":"66666666-6666-4666-8666-666666666666","source_sequence":6,"recorded_at":"2026-12-07T00:00:06.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":"."}},
        {"event_id":"66666666-6666-4666-8666-666666666666","source_sequence":7,"recorded_at":"2026-12-07T00:00:07.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":"."}}
      ]}'::jsonb)
  $q$, (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'duplicate event_id within batch rejected');

-- Secret masking covers common patterns and traverses nested values.
select pg_temp.as_anon();
select public.project_ingest(
  (select (payload ->> 'project_id')::uuid from ex2),
  (select (payload ->> 'source_id')::uuid from ex2),
  (select payload ->> 'credential' from ex2),
  $json${
    "schema_version": 1,
    "events": [{
      "event_id": "77777777-7777-4777-8777-777777777777",
      "source_sequence": 1,
      "recorded_at": "2026-12-07T00:00:00.000Z",
      "agent": "claude-code",
      "payload": {
        "session_id":"s-mask","hook_event_name":"SessionStart","cwd":".",
        "qp":"qp_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "qc":"qc_0123456789abcdef0123456789abcdef0123456789abcdef",
        "sk":"sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ",
        "gh":"ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ",
        "aws":"AKIAIOSFODNN7EXAMPLE",
        "slack":"xoxb-123456789012-abcdefghijkl",
        "nested":{"arr":["token sk-SECRETSECRETSECRETSECRET", "ok"]}
      }
    }]
  }$json$::jsonb
);
reset role;
select ok((select payload::text not like '%qp_0123456789abcdef%' from public.project_events where event_id = '77777777-7777-4777-8777-777777777777'::uuid), 'qp masked');
select ok((select payload::text not like '%qc_0123456789abcdef%' from public.project_events where event_id = '77777777-7777-4777-8777-777777777777'::uuid), 'qc masked');
select ok((select payload::text not like '%sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ%' from public.project_events where event_id = '77777777-7777-4777-8777-777777777777'::uuid), 'sk masked');
select ok((select payload::text not like '%ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ%' from public.project_events where event_id = '77777777-7777-4777-8777-777777777777'::uuid), 'github token masked');
select ok((select payload::text not like '%AKIAIOSFODNN7EXAMPLE%' from public.project_events where event_id = '77777777-7777-4777-8777-777777777777'::uuid), 'aws key masked');
select ok((select payload::text not like '%xoxb-123456789012%' from public.project_events where event_id = '77777777-7777-4777-8777-777777777777'::uuid), 'slack token masked');
select is((select payload #>> '{nested,arr,0}' from public.project_events where event_id = '77777777-7777-4777-8777-777777777777'::uuid), 'token [redacted]', 'nested string masked');
select is((select payload #>> '{nested,arr,1}' from public.project_events where event_id = '77777777-7777-4777-8777-777777777777'::uuid), 'ok', 'non-secret nested string preserved');

-- Replay with already-redacted payload is acknowledged (normalized compare).
select pg_temp.as_anon();
create temp table in_mask_replay on commit drop as
select public.project_ingest(
  (select (payload ->> 'project_id')::uuid from ex2),
  (select (payload ->> 'source_id')::uuid from ex2),
  (select payload ->> 'credential' from ex2),
  $json${
    "schema_version": 1,
    "events": [{
      "event_id": "77777777-7777-4777-8777-777777777777",
      "source_sequence": 1,
      "recorded_at": "2026-12-07T00:00:00.000Z",
      "agent": "claude-code",
      "payload": {
        "session_id":"s-mask","hook_event_name":"SessionStart","cwd":".",
        "qp":"[redacted]",
        "qc":"[redacted]",
        "sk":"[redacted]",
        "gh":"[redacted]",
        "aws":"[redacted]",
        "slack":"[redacted]",
        "nested":{"arr":["token [redacted]", "ok"]}
      }
    }]
  }$json$::jsonb
) as res;
grant select on in_mask_replay to anon, authenticated;
select is((select res -> 'acknowledged' ->> 0 from in_mask_replay), '77777777-7777-4777-8777-777777777777', 'redacted replay acknowledged');

-- Credential / auth rejection.
select pg_temp.as_anon();
select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,'qp_0000000000000000000000000000000000000000000000000000000000000000',
      '{"schema_version":1,"events":[{"event_id":"88888888-8888-4888-8888-888888888888","source_sequence":8,"recorded_at":"2026-12-07T00:00:08.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)
  $q$, (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1)),
  '28000', null, 'wrong credential rejected');

select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,%L,
      '{"schema_version":1,"events":[{"event_id":"88888888-8888-4888-8888-888888888888","source_sequence":8,"recorded_at":"2026-12-07T00:00:08.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)
  $q$, (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from exb)),
  '28000', null, 'credential from other project rejected');

select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,%L,
      '{"schema_version":1,"events":[{"event_id":"88888888-8888-4888-8888-888888888888","source_sequence":8,"recorded_at":"2026-12-07T00:00:08.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)
  $q$, (select project_id from p2), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '28000', null, 'cross-project source rejected');

-- Legacy qk credential shape rejected.
select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,'qk_0123456789abcdef0123456789abcdef0123456789abcdef',
      '{"schema_version":1,"events":[{"event_id":"88888888-8888-4888-8888-888888888888","source_sequence":8,"recorded_at":"2026-12-07T00:00:08.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)
  $q$, (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1)),
  '28000', null, 'legacy qk credential rejected');

-- Revoked source rejected.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table code_rev on commit drop as
  select public.project_setup_start((select project_id from p1), 'full-project-v1') as payload;
grant select on code_rev to anon, authenticated;
select pg_temp.as_anon();
create temp table ex_rev on commit drop as
  select public.project_exchange((select project_id from p1), (select payload ->> 'code' from code_rev), 'full-project-v1') as payload;
grant select on ex_rev to anon, authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select public.project_source_revoke((select (payload ->> 'project_id')::uuid from ex_rev), (select (payload ->> 'source_id')::uuid from ex_rev));
select pg_temp.as_anon();
select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,%L,
      '{"schema_version":1,"events":[{"event_id":"99999999-9999-4999-8999-999999999999","source_sequence":1,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)
  $q$, (select (payload ->> 'project_id')::uuid from ex_rev), (select (payload ->> 'source_id')::uuid from ex_rev), (select payload ->> 'credential' from ex_rev)),
  '28000', null, 'revoked source rejected');

-- No direct table access.
select throws_ok('select * from public.project_events', '42501', null, 'project_events table not directly readable');

-- Schema/types/bounds validation.
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":2,"events":[]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'unsupported schema version rejected');

select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'empty events rejected');

select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab","source_sequence":1,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"/tmp"}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'cwd not dot rejected');

select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac","source_sequence":1,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":".","transcript_path":"/tmp/t"}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'transcript_path pointer rejected');

select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaad","source_sequence":0,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'non-positive sequence rejected');

select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaae","source_sequence":9007199254740992,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'unsafe sequence rejected');

select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaf","source_sequence":1,"recorded_at":"not-a-time","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'invalid recorded_at rejected');

select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab0","source_sequence":1,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"bad","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'unknown agent rejected');

select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"extra":true,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab1","source_sequence":1,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'extra top-level key rejected');

select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,
    jsonb_build_object('schema_version',1,'events',jsonb_build_array(jsonb_build_object('event_id','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab2','source_sequence',1,'recorded_at','2026-12-07T00:00:00.000Z','agent','codex','payload',jsonb_build_object('session_id',repeat('x',257),'hook_event_name','SessionStart','cwd','.')))))$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'oversized session_id rejected');

select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,
    jsonb_build_object('schema_version',1,'events',jsonb_build_array(jsonb_build_object('event_id','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab3','source_sequence',1,'recorded_at','2026-12-07T00:00:00.000Z','agent','codex','payload',jsonb_build_object('session_id','s','hook_event_name',repeat('h',81),'cwd','.')))))$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'oversized hook_event_name rejected');

select throws_ok(
  format($q$
    select public.project_ingest(%L::uuid,%L::uuid,%L,
      jsonb_build_object('schema_version',1,'events',(
        select jsonb_agg(jsonb_build_object(
          'event_id', ('00000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,
          'source_sequence', i,
          'recorded_at', '2026-12-07T00:00:00.000Z',
          'agent', 'codex',
          'payload', jsonb_build_object('session_id','s','hook_event_name','SessionStart','cwd','.')
        )) from generate_series(1,101) i
      )))
  $q$, (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'over 100 events rejected');

select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,
    jsonb_build_object('schema_version',1,'events',jsonb_build_array(jsonb_build_object('event_id','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','source_sequence',1,'recorded_at','2026-12-07T00:00:00.000Z','agent','codex','payload',jsonb_build_object('session_id','s','hook_event_name','SessionStart','cwd','.','big',repeat('x',600000))))))$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'oversized payload rejected');

-- Missing required top-level fields / null / wrong types (regression #153).
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0c0","source_sequence":90,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'missing schema_version rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'missing events rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'empty batch object rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":null,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0c1","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'null schema_version rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":null}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'null events rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":"1","events":[]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'string schema_version rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":{}}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'object events rejected');

-- Missing/wrong/null event fields.
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'missing event_id rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0c2","recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'missing source_sequence rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0c3","source_sequence":91,"agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'missing recorded_at rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0c4","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'missing agent rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0c5","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex"}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'missing payload rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[null]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'null event element rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":null,"source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'null event_id rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0c6","source_sequence":null,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'null source_sequence rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0c7","source_sequence":"1","recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'string source_sequence rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0c8","source_sequence":91,"recorded_at":null,"agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'null recorded_at rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0c9","source_sequence":91,"recorded_at":1765065600000,"agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'numeric recorded_at rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0ca","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":null,"payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'null agent rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0cb","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":null}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'null payload rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0cc","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":[]}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'array payload rejected');

-- Missing/wrong/null required payload fields (probe case: empty payload).
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0cd","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'empty payload object rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0ce","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'missing session_id rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0cf","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'missing hook_event_name rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0d0","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart"}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'missing cwd rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0d1","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":null,"hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'null session_id rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0d2","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":null,"cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'null hook_event_name rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0d3","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":null}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'null cwd rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0d4","source_sequence":91,"recorded_at":"2026-12-07T00:00:00.000Z","agent":"codex","payload":{"session_id":1,"hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'non-string session_id rejected');

-- recorded_at must include explicit timezone and be a real timestamp.
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0d5","source_sequence":91,"recorded_at":"2026-12-07T00:00:00","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'recorded_at without timezone rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0d6","source_sequence":91,"recorded_at":"2026-12-07T00:00:00Zgarbage","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'recorded_at trailing garbage rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0d7","source_sequence":91,"recorded_at":"2026-12-07T00:00:00 UTC","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'recorded_at zone name rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0d8","source_sequence":91,"recorded_at":"2026-12-07T00:00:00+0000","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'recorded_at offset without colon rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0d9","source_sequence":91,"recorded_at":"2026-12-07T24:00:00Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'recorded_at hour-24 overflow rejected');
select throws_ok(
  format($q$select public.project_ingest(%L::uuid,%L::uuid,%L,'{"schema_version":1,"events":[{"event_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa0da","source_sequence":91,"recorded_at":"2026-12-07T00:00:60Z","agent":"codex","payload":{"session_id":"s","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)$q$,
    (select (payload ->> 'project_id')::uuid from ex1), (select (payload ->> 'source_id')::uuid from ex1), (select payload ->> 'credential' from ex1)),
  '22023', null, 'recorded_at leap-second overflow rejected');

-- Valid explicit offset is accepted and stored as the same instant; replay is equal under a different session timezone.
select pg_temp.as_anon();
set local timezone = 'Pacific/Auckland';
create temp table tz1 on commit drop as
select public.project_ingest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select payload ->> 'credential' from ex1),
  '{"schema_version":1,"events":[{"event_id":"bbbbbbbb-0000-4000-8000-000000000001","source_sequence":50,"recorded_at":"2026-12-07T05:30:00+05:30","agent":"codex","payload":{"session_id":"s-tz","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb
) as res;
grant select on tz1 to anon, authenticated;
select is((select res -> 'acknowledged' ->> 0 from tz1), 'bbbbbbbb-0000-4000-8000-000000000001', 'offset recorded_at accepted');
reset role;
select is((select recorded_at from public.project_events where event_id = 'bbbbbbbb-0000-4000-8000-000000000001'::uuid), '2026-12-07T00:00:00.000Z'::timestamptz, 'offset recorded_at normalized to same instant');
select pg_temp.as_anon();
set local timezone = 'America/Los_Angeles';
create temp table tz2 on commit drop as
select public.project_ingest(
  (select (payload ->> 'project_id')::uuid from ex1),
  (select (payload ->> 'source_id')::uuid from ex1),
  (select payload ->> 'credential' from ex1),
  '{"schema_version":1,"events":[{"event_id":"bbbbbbbb-0000-4000-8000-000000000001","source_sequence":50,"recorded_at":"2026-12-07T05:30:00+05:30","agent":"codex","payload":{"session_id":"s-tz","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb
) as res;
grant select on tz2 to anon, authenticated;
select is((select res -> 'acknowledged' ->> 0 from tz2), 'bbbbbbbb-0000-4000-8000-000000000001', 'offset replay under different timezone acknowledged');
reset role;
select is((select count(*)::int from public.project_events where event_id = 'bbbbbbbb-0000-4000-8000-000000000001'::uuid), 1, 'offset replay did not duplicate row');
select is((select recorded_at from public.project_events where event_id = 'bbbbbbbb-0000-4000-8000-000000000001'::uuid), '2026-12-07T00:00:00.000Z'::timestamptz, 'offset recorded_at unchanged after timezone-varied replay');

-- No partial row from any rejected attempt above.
reset role;
select is((select count(*)::int from public.project_events where source_id = (select (payload ->> 'source_id')::uuid from ex1)), 4, 'rejected attempts left no extra rows');
select is((select count(*)::int from public.project_events where source_id = (select (payload ->> 'source_id')::uuid from ex_rev)), 0, 'revoked-source attempt stored nothing');

select * from finish();
rollback;
