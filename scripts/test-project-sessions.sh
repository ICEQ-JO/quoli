#!/usr/bin/env bash
set -euo pipefail

CONTAINER="${QUOLI_PG_CONTAINER:-quoli-saas-review-db}"
DEFAULT_DB="quoli_project_test_$(date +%s)_$$"
DB="${QUOLI_TEST_DB:-$DEFAULT_DB}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATION_GRANTS="$ROOT/supabase/migrations/20261207090000_project_connections.sql"
MIGRATION_INGEST="$ROOT/supabase/migrations/20261207100000_project_ingest.sql"
MIGRATION_READ="$ROOT/supabase/migrations/20261207110000_project_evidence_read.sql"
MIGRATION_SESSIONS="$ROOT/supabase/migrations/20261207120000_project_sessions.sql"
PGTAP="$ROOT/supabase/tests/project_sessions.test.sql"
PSQL_TIMEOUT="${QUOLI_PSQL_TIMEOUT:-30}"
STATEMENT_TIMEOUT_MS="${QUOLI_STATEMENT_TIMEOUT_MS:-30000}"
LOCK_TIMEOUT_MS="${QUOLI_LOCK_TIMEOUT_MS:-5000}"

require() { command -v "$1" >/dev/null || { echo "missing required command: $1" >&2; exit 1; }; }
require docker
require timeout
require python3

# Validate before ANY docker/SQL mutation.
if [[ ! "$DB" =~ ^quoli_project_test_[a-z0-9_]+$ ]]; then
  echo "invalid QUOLI_TEST_DB: must match ^quoli_project_test_[a-z0-9_]+$ (synthetic disposable DB only)" >&2
  exit 1
fi
if [ "${#DB}" -gt 63 ]; then
  echo "invalid QUOLI_TEST_DB: PostgreSQL identifier length must be <= 63" >&2
  exit 1
fi

docker inspect "$CONTAINER" >/dev/null 2>&1 || { echo "missing postgres container: $CONTAINER" >&2; exit 1; }
for f in "$MIGRATION_GRANTS" "$MIGRATION_INGEST" "$MIGRATION_READ" "$MIGRATION_SESSIONS" "$PGTAP"; do
  [ -f "$f" ] || { echo "missing file: $f" >&2; exit 1; }
done

psql_admin() {
  timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
    psql -U postgres -v ON_ERROR_STOP=1 -q -t -A "$@"
}
psql_db() {
  timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
    psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A "$@"
}
psql_db_no_stop() {
  timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
    psql -U postgres -d "$DB" -v ON_ERROR_STOP=0 -q -t -A "$@"
}

created_db=0
PGTAP_OUT=""
TMP_DIR=""
CHILD_PIDS=()
cleanup() {
  for pid in "${CHILD_PIDS[@]+"${CHILD_PIDS[@]}"}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi
  if [ -n "$PGTAP_OUT" ] && [ -f "$PGTAP_OUT" ]; then rm -f "$PGTAP_OUT"; fi
  if [ "$created_db" -eq 1 ]; then
    timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
      psql -U postgres -v ON_ERROR_STOP=0 -q -t -A -c "drop database if exists \"$DB\";" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "== create disposable database =="
exists=$(psql_admin -c "select 1 from pg_database where datname='$DB';")
[ -z "$exists" ] || { echo "test database already exists: $DB" >&2; exit 1; }
psql_admin -c "create database \"$DB\";" >/dev/null
created_db=1

echo "== bootstrap =="
cat <<'SQL' | psql_db >/dev/null
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon noinherit; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated noinherit; end if;
end $$;
create schema if not exists auth;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists pgtap with schema extensions;
grant usage on schema public, auth, extensions to anon, authenticated;
create table if not exists auth.users (id uuid primary key, raw_user_meta_data jsonb, email text);
create or replace function auth.uid() returns uuid language sql stable as $$
  select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
$$;
SQL

echo "== apply grants + ingest + read migrations =="
psql_db --single-transaction < "$MIGRATION_GRANTS" >/dev/null
psql_db --single-transaction < "$MIGRATION_INGEST" >/dev/null
psql_db --single-transaction < "$MIGRATION_READ" >/dev/null

echo "== seed pre-migration history (must be backfilled) =="
psql_db >/dev/null <<'SQL'
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a1','a@example.com'),
  ('00000000-0000-0000-0000-0000000000b2','b@example.com');
insert into public.projects (id, owner_id, name, consent) values
  ('10000000-0000-4000-8000-000000000001','00000000-0000-0000-0000-0000000000a1','Pre','full-project-v1');
insert into public.project_sources (id, project_id, credential_hash) values
  ('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values
  ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001',2,'2026-12-07T00:00:02Z','2026-12-07T01:00:02Z','codex','{"session_id":"s-pre","hook_event_name":"SessionStart","cwd":"."}'::jsonb),
  ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000002',1,'2026-12-07T00:00:01Z','2026-12-07T01:00:01Z','codex','{"session_id":"s-pre","hook_event_name":"UserPromptSubmit","cwd":".","prompt":"  first prompt  "}'::jsonb);
SQL

echo "== apply sessions migration (backfills pre-migration history) =="
psql_db --single-transaction < "$MIGRATION_SESSIONS" >/dev/null

echo "== verify pre-migration backfill =="
PRE_COUNT=$(psql_db -c "select count(*) from public.project_sessions where project_id='10000000-0000-4000-8000-000000000001' and session_id='s-pre';")
PRE_EVENTS=$(psql_db -c "select event_count from public.project_sessions where project_id='10000000-0000-4000-8000-000000000001' and session_id='s-pre';")
PRE_HINT=$(psql_db -c "select prompt_hint from public.project_sessions where project_id='10000000-0000-4000-8000-000000000001' and session_id='s-pre';")
[ "$PRE_COUNT" = "1" ] || { echo "expected 1 backfilled session row, got $PRE_COUNT" >&2; exit 1; }
[ "$PRE_EVENTS" = "2" ] || { echo "expected backfilled event_count=2, got $PRE_EVENTS" >&2; exit 1; }
[ "$PRE_HINT" = "  first prompt  " ] || { echo "expected backfilled prompt hint, got '$PRE_HINT'" >&2; exit 1; }

echo "== pgTAP =="
PGTAP_OUT="$(mktemp)"
TMP_DIR="$(mktemp -d)"

EXPECTED_PGTAP_PLAN=98
PGTAP_STATUS=0
( printf "set search_path=public,extensions;\n"; cat "$PGTAP" ) | psql_db_no_stop > "$PGTAP_OUT" 2>&1 || PGTAP_STATUS=$?
PGTAP_OKS=$( (grep -E "^ok [0-9]+ -" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_NOT_OKS=$( (grep -E "^not ok [0-9]+ -" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_FAILS=$( (grep -E "^ERROR:" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_BAIL=$( (grep -E "Bail out!" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_PLAN_MISS=$( (grep -E "# Looks like you planned" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_PLAN_LINES=$( (grep -E "^1\.\.[0-9]+$" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_PLAN=$( (grep -E "^1\.\.[0-9]+$" "$PGTAP_OUT" | tail -n 1 | sed 's/^1\.\.//') || true )
echo "pgtap_plan=${PGTAP_PLAN:-none} expected=$EXPECTED_PGTAP_PLAN plan_lines=$PGTAP_PLAN_LINES oks=$PGTAP_OKS not_ok=$PGTAP_NOT_OKS errors=$PGTAP_FAILS bail=$PGTAP_BAIL plan_mismatch=$PGTAP_PLAN_MISS psql_status=$PGTAP_STATUS"
[ "$PGTAP_NOT_OKS" -eq 0 ] || { echo "unexpected pgTAP failures" >&2; tail -60 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_FAILS" -eq 0 ] || { echo "unexpected SQL errors during pgTAP" >&2; tail -60 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_BAIL" -eq 0 ] || { echo "pgTAP bailed out" >&2; tail -60 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_PLAN_MISS" -eq 0 ] || { echo "pgTAP plan mismatch" >&2; tail -60 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_STATUS" -eq 0 ] || { echo "pgTAP psql exited nonzero" >&2; tail -60 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_PLAN_LINES" -eq 1 ] || { echo "expected exactly one TAP plan line" >&2; tail -60 "$PGTAP_OUT" >&2; exit 1; }
[ -n "$PGTAP_PLAN" ] || { echo "missing TAP plan (truncated/no finish)" >&2; tail -60 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_PLAN" = "$EXPECTED_PGTAP_PLAN" ] || { echo "pgTAP plan does not match expected ($PGTAP_PLAN != $EXPECTED_PGTAP_PLAN)" >&2; tail -60 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_OKS" -eq "$PGTAP_PLAN" ] || { echo "pgTAP ok count does not match plan ($PGTAP_OKS != $PGTAP_PLAN)" >&2; tail -60 "$PGTAP_OUT" >&2; exit 1; }

echo "== pgTAP harness self-check (failure canary) =="
CANARY_OUT="$(mktemp)"
CANARY_STATUS=0
printf "set search_path=public,extensions;\nselect no_plan();\nselect ok(true,'passes 1');\nselect ok(true,'passes 2');\n" | psql_db_no_stop > "$CANARY_OUT" 2>&1 || CANARY_STATUS=$?
CANARY_OKS=$( (grep -E "^ok [0-9]+ -" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_PLAN_LINES=$( (grep -E "^1\.\.[0-9]+$" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_PLAN=$( (grep -E "^1\.\.[0-9]+$" "$CANARY_OUT" | tail -n 1 | sed 's/^1\.\.//') || true )
CANARY_PLAN_MISS=$( (grep -E "# Looks like you planned" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_FAILS=$( (grep -E "^ERROR:" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
rm -f "$CANARY_OUT"
if [ "$CANARY_OKS" != "2" ] || [ "$CANARY_PLAN_LINES" != "0" ] || [ -n "$CANARY_PLAN" ] || [ "$CANARY_PLAN_MISS" != "0" ] || [ "$CANARY_FAILS" != "0" ] || [ "$CANARY_STATUS" != "0" ]; then
  echo "canary setup unexpected (oks=$CANARY_OKS plan_lines=$CANARY_PLAN_LINES plan=${CANARY_PLAN:-none} plan_mismatch=$CANARY_PLAN_MISS errors=$CANARY_FAILS status=$CANARY_STATUS)" >&2
  exit 1
fi
echo "canary_missing_finish=detected"

CANARY2_OUT="$(mktemp)"
CANARY2_STATUS=0
printf "set search_path=public,extensions;\nselect plan(1);\nselect no_such_function();\n" | psql_db_no_stop > "$CANARY2_OUT" 2>&1 || CANARY2_STATUS=$?
CANARY2_FAILS=$( (grep -E "^ERROR:" "$CANARY2_OUT" || true) | wc -l | tr -d ' ' )
rm -f "$CANARY2_OUT"
[ "$CANARY2_STATUS" -ne 0 ] || [ "$CANARY2_FAILS" -gt 0 ] || { echo "harness self-check failed to detect SQL error case" >&2; exit 1; }
echo "canary_sql_error=detected"

echo "== reader nonzero-without-ERROR canary =="
set +e
( exit 7 ) > "$TMP_DIR/canary_reader.out" 2>&1
CANARY_R_STATUS=$?
set -e
CANARY_R_ERRS=$( (grep -E "^ERROR:" "$TMP_DIR/canary_reader.out" || true) | wc -l | tr -d ' ' )
[ "$CANARY_R_STATUS" -ne 0 ] || { echo "reader canary should be nonzero" >&2; exit 1; }
[ "$CANARY_R_ERRS" -eq 0 ] || { echo "reader canary should have no ERROR text" >&2; exit 1; }
if [ "$CANARY_R_STATUS" -eq 0 ] && [ "$CANARY_R_ERRS" -eq 0 ]; then echo "reader canary detection failed" >&2; exit 1; fi
echo "canary_reader_nonzero_no_error=detected"

assert_eq() {
  local label="$1" got="$2" want="$3"
  if [ "$got" != "$want" ]; then
    echo "assertion failed: $label (got=$got want=$want)" >&2
    exit 1
  fi
}
run_sql() { printf "%s\n" "$1" | psql_db; }

echo "== actual ingest replay keeps session counts unchanged =="
PROJECT=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select project_id from public.project_create('ReplayCount','full-project-v1');" | tail -n 1)
CODE=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECT'::uuid,'full-project-v1')->>'code';" | tail -n 1)
PAYLOAD=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_exchange('$PROJECT'::uuid,'$CODE','full-project-v1')::text;" | tail -n 1)
SOURCE=$(python3 - "$PAYLOAD" <<'PY'
import json,sys
print(json.loads(sys.argv[1])['source_id'])
PY
)
CRED=$(python3 - "$PAYLOAD" <<'PY'
import json,sys
print(json.loads(sys.argv[1])['credential'])
PY
)
BATCH='{"schema_version":1,"events":[{"event_id":"90000000-0000-4000-8000-000000000001","source_sequence":1,"recorded_at":"2026-12-07T00:00:00Z","agent":"codex","payload":{"session_id":"s-replay","hook_event_name":"UserPromptSubmit","cwd":".","prompt":"hello"}},{"event_id":"90000000-0000-4000-8000-000000000002","source_sequence":2,"recorded_at":"2026-12-07T00:00:01Z","agent":"codex","payload":{"session_id":"s-replay","hook_event_name":"SessionStart","cwd":"."}}]}'
run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_ingest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED', '$BATCH'::jsonb)::text;" >/dev/null
COUNT1=$(run_sql "select event_count from public.project_sessions where project_id='$PROJECT'::uuid and source_id='$SOURCE'::uuid and agent='codex' and session_id='s-replay';")
EVENTS1=$(run_sql "select count(*) from public.project_events where source_id='$SOURCE'::uuid;")
assert_eq "ingest created session count" "$COUNT1" "2"
assert_eq "ingest created events" "$EVENTS1" "2"

run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_ingest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED', '$BATCH'::jsonb)::text;" >/dev/null
COUNT2=$(run_sql "select event_count from public.project_sessions where project_id='$PROJECT'::uuid and source_id='$SOURCE'::uuid and agent='codex' and session_id='s-replay';")
EVENTS2=$(run_sql "select count(*) from public.project_events where source_id='$SOURCE'::uuid;")
assert_eq "replay kept session count unchanged" "$COUNT2" "2"
assert_eq "replay kept event rows unchanged" "$EVENTS2" "2"

echo "== transaction rollback leaves no partial session metadata =="
BEFORE=$(run_sql "select count(*) from public.project_sessions where project_id='10000000-0000-4000-8000-000000000001' and session_id='s-rollback';")
set +e
psql_db_no_stop >/dev/null 2>&1 <<'SQL'
begin;
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload)
values ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000009999',999,'2026-12-07T00:00:00Z','2026-12-07T01:00:00Z','codex','{"session_id":"s-rollback","hook_event_name":"SessionStart","cwd":"."}'::jsonb);
-- force rollback
rollback;
SQL
RB_STATUS=$?
set -e
[ "$RB_STATUS" -eq 0 ] || { echo "rollback test psql failed unexpectedly" >&2; exit 1; }
AFTER=$(run_sql "select count(*) from public.project_sessions where project_id='10000000-0000-4000-8000-000000000001' and session_id='s-rollback';")
AFTER_EVENTS=$(run_sql "select count(*) from public.project_events where event_id='30000000-0000-4000-8000-000000009999';")
assert_eq "rollback left no session row" "$AFTER" "$BEFORE"
assert_eq "rollback left no event row" "$AFTER_EVENTS" "0"

echo "== rebuild procedure matches trigger-maintained projection =="
REBUILD_DIFF=$(run_sql "
begin;
lock table public.project_events in share row exclusive mode;
create temp table sessions_snapshot as
select project_id, source_id, agent, session_id, event_count, first_received_at, last_received_at, prompt_source_sequence, prompt_hint
from public.project_sessions;
truncate table public.project_sessions;
insert into public.project_sessions (
  project_id, source_id, agent, session_id, event_count,
  first_received_at, last_received_at, prompt_source_sequence, prompt_hint
)
select
  s.project_id, s.source_id, s.agent, s.session_id,
  s.event_count, s.first_received_at, s.last_received_at,
  p.prompt_source_sequence, left(p.prompt ->> 'prompt', 240)
from (
  select e.project_id, e.source_id, e.agent, e.payload ->> 'session_id' as session_id,
         count(*)::bigint as event_count, min(e.received_at) as first_received_at, max(e.received_at) as last_received_at
  from public.project_events e
  group by e.project_id, e.source_id, e.agent, e.payload ->> 'session_id'
) s
left join lateral (
  select pe.source_sequence as prompt_source_sequence, pe.payload as prompt
  from public.project_events pe
  where pe.source_id = s.source_id
    and pe.agent = s.agent
    and pe.payload ->> 'session_id' = s.session_id
    and pe.payload ->> 'hook_event_name' = 'UserPromptSubmit'
    and jsonb_typeof(pe.payload -> 'prompt') = 'string'
    and char_length(pe.payload ->> 'prompt') > 0
  order by pe.source_sequence asc, pe.event_id asc
  limit 1
) p on true;
select count(*) from (
  (select * from public.project_sessions except select * from sessions_snapshot)
  union all
  (select * from sessions_snapshot except select * from public.project_sessions)
) d;
commit;
" | tail -n 1)
assert_eq "rebuild parity diff" "$REBUILD_DIFF" "0"


echo "== rebuild + concurrent append (bounded two-session proof) =="
cat > "$TMP_DIR/rebuild_hold.sql" <<'SQL'
begin;
lock table public.project_events in share row exclusive mode;
select pg_advisory_xact_lock(9916, 1);
do $$
declare v_blocked boolean;
begin
  loop
    perform pg_stat_clear_snapshot();
    execute $q$ select exists (
      select 1 from pg_stat_activity a
      where a.application_name = 'quoli_rebuild_append'
        and a.wait_event_type = 'Lock'
        and pg_backend_pid() = any(pg_blocking_pids(a.pid))
    ) $q$ into v_blocked;
    exit when v_blocked;
    perform pg_sleep(0.05);
  end loop;
end $$;
truncate table public.project_sessions;
insert into public.project_sessions (
  project_id, source_id, agent, session_id, event_count,
  first_received_at, last_received_at, prompt_source_sequence, prompt_hint
)
select
  s.project_id, s.source_id, s.agent, s.session_id,
  s.event_count, s.first_received_at, s.last_received_at,
  p.prompt_source_sequence, left(p.prompt ->> 'prompt', 240)
from (
  select e.project_id, e.source_id, e.agent, e.payload ->> 'session_id' as session_id,
         count(*)::bigint as event_count, min(e.received_at) as first_received_at, max(e.received_at) as last_received_at
  from public.project_events e
  group by e.project_id, e.source_id, e.agent, e.payload ->> 'session_id'
) s
left join lateral (
  select pe.source_sequence as prompt_source_sequence, pe.payload as prompt
  from public.project_events pe
  where pe.source_id = s.source_id
    and pe.agent = s.agent
    and pe.payload ->> 'session_id' = s.session_id
    and pe.payload ->> 'hook_event_name' = 'UserPromptSubmit'
    and jsonb_typeof(pe.payload -> 'prompt') = 'string'
    and char_length(pe.payload ->> 'prompt') > 0
  order by pe.source_sequence asc, pe.event_id asc
  limit 1
) p on true;
commit;
SQL
cat > "$TMP_DIR/rebuild_append.sql" <<'SQL'
set application_name = 'quoli_rebuild_append';
insert into public.project_events (project_id,source_id,event_id,source_sequence,recorded_at,received_at,agent,payload)
values ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000001',500,'2026-12-07T00:10:00Z','2026-12-07T12:00:00Z','codex','{"session_id":"s-rebuild-append","hook_event_name":"SessionStart","cwd":"."}'::jsonb);
SQL
psql_db_no_stop < "$TMP_DIR/rebuild_hold.sql" > "$TMP_DIR/rebuild_hold.out" 2>&1 &
P_RB=$!; CHILD_PIDS+=("$P_RB")
for i in $(seq 1 50); do locked=$(run_sql "select count(*) from pg_locks l join pg_stat_activity a on a.pid=l.pid where a.datname='$DB' and l.locktype='advisory' and l.granted and l.classid=9916 and l.objid=1;" 2>/dev/null | tail -n 1 || true); [ "${locked:-0}" -ge 1 ] 2>/dev/null && break; sleep 0.1; done
[ "${locked:-0}" -ge 1 ] 2>/dev/null || { echo "timed out waiting for rebuild advisory lock" >&2; exit 1; }
psql_db_no_stop < "$TMP_DIR/rebuild_append.sql" > "$TMP_DIR/rebuild_append.out" 2>&1 &
P_RA=$!; CHILD_PIDS+=("$P_RA")
set +e
wait "$P_RB"; RB_STATUS=$?
wait "$P_RA"; RA_STATUS=$?
set -e
CHILD_PIDS=()
assert_eq "rebuild hold exit" "$RB_STATUS" "0"
assert_eq "rebuild append exit" "$RA_STATUS" "0"
assert_eq "rebuild hold errors" "$( (grep -E "^ERROR:" "$TMP_DIR/rebuild_hold.out" || true) | wc -l | tr -d ' ')" "0"
assert_eq "rebuild append errors" "$( (grep -E "^ERROR:" "$TMP_DIR/rebuild_append.out" || true) | wc -l | tr -d ' ')" "0"
assert_eq "rebuild+append session present" "$(run_sql "select count(*) from public.project_sessions where project_id='10000000-0000-4000-8000-000000000001' and session_id='s-rebuild-append';")" "1"
assert_eq "rebuild+append event present" "$(run_sql "select count(*) from public.project_events where event_id='60000000-0000-4000-8000-000000000001';")" "1"

echo "== autocommit fails before schema mutation; single-transaction passes =="
DB_AUTO="quoli_project_test_auto_$(date +%s)_$$"
[ "${#DB_AUTO}" -le 63 ] || DB_AUTO="quoli_project_test_auto_$$"
psql_admin -c "create database \"$DB_AUTO\";" >/dev/null
cleanup_db_auto() { timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -v ON_ERROR_STOP=0 -q -t -A -c "drop database if exists \"$DB_AUTO\";" >/dev/null 2>&1 || true; }
trap 'cleanup; cleanup_db_auto' EXIT
cat <<'SQL' | timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB_AUTO" -v ON_ERROR_STOP=1 -q -t -A >/dev/null
do $$ begin if not exists (select 1 from pg_roles where rolname='anon') then create role anon noinherit; end if; if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated noinherit; end if; end $$;
create schema if not exists auth; create schema if not exists extensions; create extension if not exists pgcrypto with schema extensions;
grant usage on schema public, auth, extensions to anon, authenticated;
create table if not exists auth.users (id uuid primary key, raw_user_meta_data jsonb, email text);
create or replace function auth.uid() returns uuid language sql stable as $$ select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
SQL
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB_AUTO" -v ON_ERROR_STOP=1 -q -t -A --single-transaction < "$MIGRATION_GRANTS" >/dev/null
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB_AUTO" -v ON_ERROR_STOP=1 -q -t -A --single-transaction < "$MIGRATION_INGEST" >/dev/null
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB_AUTO" -v ON_ERROR_STOP=1 -q -t -A --single-transaction < "$MIGRATION_READ" >/dev/null
set +e
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB_AUTO" -v ON_ERROR_STOP=1 -q -t -A < "$MIGRATION_SESSIONS" > "$TMP_DIR/autocommit.out" 2>&1
AUTO_STATUS=$?
set -e
[ "$AUTO_STATUS" -ne 0 ] || { echo "autocommit migration should fail" >&2; exit 1; }
AUTO_TABLE=$(timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB_AUTO" -v ON_ERROR_STOP=1 -q -t -A -c "select count(*) from information_schema.tables where table_schema='public' and table_name='project_sessions';" | tail -n 1)
AUTO_FN=$(timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB_AUTO" -v ON_ERROR_STOP=1 -q -t -A -c "select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname='project_sessions_apply_event';" | tail -n 1)
assert_eq "autocommit left no project_sessions table" "$AUTO_TABLE" "0"
assert_eq "autocommit left no trigger function" "$AUTO_FN" "0"
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB_AUTO" -v ON_ERROR_STOP=1 -q -t -A --single-transaction < "$MIGRATION_SESSIONS" >/dev/null
AUTO_TABLE2=$(timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB_AUTO" -v ON_ERROR_STOP=1 -q -t -A -c "select count(*) from information_schema.tables where table_schema='public' and table_name='project_sessions';" | tail -n 1)
assert_eq "single-transaction migration applied" "$AUTO_TABLE2" "1"
cleanup_db_auto
trap cleanup EXIT

echo "== migration/backfill + concurrent append (bounded two-session proof) =="
DB2="quoli_project_test_mig_$(date +%s)_$$"
[ "${#DB2}" -le 63 ] || DB2="quoli_project_test_mig_$$"
psql_admin -c "create database \"$DB2\";" >/dev/null
cleanup_db2() { timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -v ON_ERROR_STOP=0 -q -t -A -c "drop database if exists \"$DB2\";" >/dev/null 2>&1 || true; }
trap 'cleanup; cleanup_db2' EXIT
cat <<'SQL' | timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB2" -v ON_ERROR_STOP=1 -q -t -A >/dev/null
do $$ begin if not exists (select 1 from pg_roles where rolname='anon') then create role anon noinherit; end if; if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated noinherit; end if; end $$;
create schema if not exists auth; create schema if not exists extensions; create extension if not exists pgcrypto with schema extensions;
grant usage on schema public, auth, extensions to anon, authenticated;
create table if not exists auth.users (id uuid primary key, raw_user_meta_data jsonb, email text);
create or replace function auth.uid() returns uuid language sql stable as $$ select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
SQL
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB2" -v ON_ERROR_STOP=1 -q -t -A --single-transaction < "$MIGRATION_GRANTS" >/dev/null
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB2" -v ON_ERROR_STOP=1 -q -t -A --single-transaction < "$MIGRATION_INGEST" >/dev/null
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB2" -v ON_ERROR_STOP=1 -q -t -A --single-transaction < "$MIGRATION_READ" >/dev/null
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB2" -v ON_ERROR_STOP=1 -q -t -A <<'SQL' >/dev/null
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a1','a@example.com');
insert into public.projects (id, owner_id, name, consent) values ('10000000-0000-4000-8000-000000000001','00000000-0000-0000-0000-0000000000a1','Pre','full-project-v1');
insert into public.project_sources (id, project_id, credential_hash) values ('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) values ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001',2,'2026-12-07T00:00:02Z','2026-12-07T01:00:02Z','codex','{"session_id":"s-pre","hook_event_name":"SessionStart","cwd":"."}'::jsonb),('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000002',1,'2026-12-07T00:00:01Z','2026-12-07T01:00:01Z','codex','{"session_id":"s-pre","hook_event_name":"UserPromptSubmit","cwd":".","prompt":"hello"}'::jsonb);
SQL
cat "$MIGRATION_SESSIONS" > "$TMP_DIR/migration_hold.sql"
cat >> "$TMP_DIR/migration_hold.sql" <<'SQL'
select pg_advisory_xact_lock(9917, 1);
do $$
declare v_blocked boolean;
begin
  loop
    perform pg_stat_clear_snapshot();
    execute $q$ select exists (
      select 1 from pg_stat_activity a
      where a.application_name = 'quoli_migration_append'
        and a.wait_event_type = 'Lock'
        and pg_backend_pid() = any(pg_blocking_pids(a.pid))
    ) $q$ into v_blocked;
    exit when v_blocked;
    perform pg_sleep(0.05);
  end loop;
end $$;
SQL
cat > "$TMP_DIR/migration_append.sql" <<'SQL'
set application_name = 'quoli_migration_append';
insert into public.project_events (project_id,source_id,event_id,source_sequence,recorded_at,received_at,agent,payload)
values ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','70000000-0000-4000-8000-000000000001',3,'2026-12-07T00:00:03Z','2026-12-07T01:00:03Z','codex','{"session_id":"s-pre","hook_event_name":"ToolUse","cwd":"."}'::jsonb);
SQL
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB2" -v ON_ERROR_STOP=1 -q -t -A --single-transaction < "$TMP_DIR/migration_hold.sql" > "$TMP_DIR/migration_hold.out" 2>&1 &
P_MIG=$!; CHILD_PIDS+=("$P_MIG")
for i in $(seq 1 50); do locked=$(timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB2" -v ON_ERROR_STOP=1 -q -t -A -c "select count(*) from pg_locks l join pg_stat_activity a on a.pid=l.pid where a.datname='$DB2' and l.locktype='advisory' and l.granted and l.classid=9917 and l.objid=1;" 2>/dev/null | tail -n 1 || true); [ "${locked:-0}" -ge 1 ] 2>/dev/null && break; sleep 0.1; done
[ "${locked:-0}" -ge 1 ] 2>/dev/null || { echo "timed out waiting for migration advisory lock" >&2; exit 1; }
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB2" -v ON_ERROR_STOP=1 -q -t -A < "$TMP_DIR/migration_append.sql" > "$TMP_DIR/migration_append.out" 2>&1 &
P_MA=$!; CHILD_PIDS+=("$P_MA")
set +e
wait "$P_MIG"; MIG_STATUS=$?
wait "$P_MA"; MA_STATUS=$?
set -e
CHILD_PIDS=()
assert_eq "migration hold exit" "$MIG_STATUS" "0"
assert_eq "migration append exit" "$MA_STATUS" "0"
assert_eq "migration hold errors" "$( (grep -E "^ERROR:" "$TMP_DIR/migration_hold.out" || true) | wc -l | tr -d ' ')" "0"
assert_eq "migration append errors" "$( (grep -E "^ERROR:" "$TMP_DIR/migration_append.out" || true) | wc -l | tr -d ' ')" "0"
M_PRE=$(timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB2" -v ON_ERROR_STOP=1 -q -t -A -c "select event_count from public.project_sessions where project_id='10000000-0000-4000-8000-000000000001' and session_id='s-pre';" | tail -n 1)
M_EV=$(timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" psql -U postgres -d "$DB2" -v ON_ERROR_STOP=1 -q -t -A -c "select count(*) from public.project_events where project_id='10000000-0000-4000-8000-000000000001';" | tail -n 1)
assert_eq "migration+append preserved backfilled+appended count" "$M_PRE" "3"
assert_eq "migration+append event rows" "$M_EV" "3"
cleanup_db2
trap cleanup EXIT

echo "== concurrent appends + fresh refresh =="
# Reader pages session list while writers append events. Fresh read must see all committed rows.
cat > "$TMP_DIR/read_sessions.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
SET ROLE authenticated;
DO \$\$
DECLARE
  i integer;
  r jsonb;
BEGIN
  FOR i IN 1..20 LOOP
    r := public.project_list_sessions('10000000-0000-4000-8000-000000000001'::uuid, 10, null);
    PERFORM pg_sleep(0.01);
  END LOOP;
END \$\$;
SQL
cat > "$TMP_DIR/write_sessions.sql" <<SQL
INSERT INTO public.project_events (project_id,source_id,event_id,source_sequence,recorded_at,received_at,agent,payload)
SELECT '10000000-0000-4000-8000-000000000001'::uuid,'20000000-0000-4000-8000-000000000001'::uuid,
  ('40000000-0000-4000-8000-0000000000' || lpad(gs::text,2,'0'))::uuid,
  100 + gs,
  now(), now(), 'codex',
  jsonb_build_object('session_id', 's-conc-' || gs::text, 'hook_event_name', 'SessionStart', 'cwd', '.')
FROM generate_series(1,5) gs;
SQL
psql_db_no_stop < "$TMP_DIR/read_sessions.sql" > "$TMP_DIR/read_sessions.out" 2>&1 &
P_READ=$!
CHILD_PIDS+=("$P_READ")
psql_db_no_stop < "$TMP_DIR/write_sessions.sql" > "$TMP_DIR/write_sessions.out" 2>&1 &
P_WRITE=$!
CHILD_PIDS+=("$P_WRITE")
set +e
wait "$P_READ"; READ_STATUS=$?
wait "$P_WRITE"; WRITE_STATUS=$?
set -e
CHILD_PIDS=()

READ_ERRS=$( (grep -E "^ERROR:" "$TMP_DIR/read_sessions.out" || true) | wc -l | tr -d ' ' )
WRITE_ERRS=$( (grep -E "^ERROR:" "$TMP_DIR/write_sessions.out" || true) | wc -l | tr -d ' ' )
assert_eq "concurrent reader exit" "$READ_STATUS" "0"
assert_eq "concurrent writer exit" "$WRITE_STATUS" "0"
assert_eq "concurrent reader errors" "$READ_ERRS" "0"
assert_eq "concurrent writer errors" "$WRITE_ERRS" "0"

FRESH=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_list_sessions('10000000-0000-4000-8000-000000000001'::uuid,50,null)::text;" | tail -n 1)
FRESH_HAS_CONC=$(python3 - "$FRESH" <<'PY'
import json,sys
ids = {s['session_id'] for s in json.loads(sys.argv[1])['sessions']}
print('yes' if all(f's-conc-{i}' in ids for i in range(1,6)) else 'no')
PY
)
assert_eq "fresh refresh sees concurrent appends" "$FRESH_HAS_CONC" "yes"

# Append history unchanged (original pre-migration events still present).
HIST=$(run_sql "select count(*) from public.project_events where project_id='10000000-0000-4000-8000-000000000001' and event_id in ('30000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000002');")
assert_eq "append history unchanged" "$HIST" "2"

echo "== near-max session read bound =="
run_sql "insert into public.project_events (project_id, source_id, event_id, source_sequence, recorded_at, received_at, agent, payload) select '10000000-0000-4000-8000-000000000001'::uuid,'20000000-0000-4000-8000-000000000001'::uuid,('37000000-0000-4000-8000-0000000000'||lpad(gs::text,2,'0'))::uuid,200+gs,'2026-12-07T00:06:00Z'::timestamptz,'2026-12-07T11:00:00Z'::timestamptz,'codex',jsonb_build_object('session_id','s-big','hook_event_name','ToolUse','cwd','.','blob',repeat('b',400000)) from generate_series(1,5) gs;" >/dev/null
BIG=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_read_session_events('10000000-0000-4000-8000-000000000001'::uuid,'20000000-0000-4000-8000-000000000001'::uuid,'codex','s-big',5,null)::text;" | tail -n 1)
BIG_COUNT=$(printf '%s' "$BIG" | python3 -c "import json,sys; print(len(json.load(sys.stdin)['events']))")
BIG_BYTES=$(printf '%s' "$BIG" | wc -c | tr -d ' ')
assert_eq "near-max session read count" "$BIG_COUNT" "5"
[ "$BIG_BYTES" -lt 4194304 ] || { echo "near-max page exceeded 4MiB ($BIG_BYTES)" >&2; exit 1; }
echo "near_max_bytes=$BIG_BYTES"

echo "== project_sessions regression ok =="

