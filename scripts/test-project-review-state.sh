#!/usr/bin/env bash
set -euo pipefail

CONTAINER="${QUOLI_PG_CONTAINER:-quoli-saas-review-db}"
DEFAULT_DB="quoli_project_test_$(date +%s)_$$"
DB="${QUOLI_TEST_DB:-$DEFAULT_DB}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATION_GRANTS="$ROOT/supabase/migrations/20261207090000_project_connections.sql"
MIGRATION_INGEST="$ROOT/supabase/migrations/20261207100000_project_ingest.sql"
MIGRATION_READ="$ROOT/supabase/migrations/20261207110000_project_evidence_read.sql"
MIGRATION_REVIEW="$ROOT/supabase/migrations/20261207130000_project_review_state.sql"
PGTAP="$ROOT/supabase/tests/project_review_state.test.sql"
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
[ -f "$MIGRATION_GRANTS" ] || { echo "missing migration: $MIGRATION_GRANTS" >&2; exit 1; }
[ -f "$MIGRATION_INGEST" ] || { echo "missing migration: $MIGRATION_INGEST" >&2; exit 1; }
[ -f "$MIGRATION_READ" ] || { echo "missing migration: $MIGRATION_READ" >&2; exit 1; }
[ -f "$MIGRATION_REVIEW" ] || { echo "missing migration: $MIGRATION_REVIEW" >&2; exit 1; }
[ -f "$PGTAP" ] || { echo "missing pgTAP test: $PGTAP" >&2; exit 1; }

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

echo "== apply migrations =="
psql_db < "$MIGRATION_GRANTS" >/dev/null
psql_db < "$MIGRATION_INGEST" >/dev/null
psql_db < "$MIGRATION_READ" >/dev/null
psql_db < "$MIGRATION_REVIEW" >/dev/null

echo "== pgTAP =="
PGTAP_OUT="$(mktemp)"
TMP_DIR="$(mktemp -d)"

EXPECTED_PGTAP_PLAN=76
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
[ "$PGTAP_NOT_OKS" -eq 0 ] || { echo "unexpected pgTAP failures" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_FAILS" -eq 0 ] || { echo "unexpected SQL errors during pgTAP" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_BAIL" -eq 0 ] || { echo "pgTAP bailed out" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_PLAN_MISS" -eq 0 ] || { echo "pgTAP plan mismatch" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_STATUS" -eq 0 ] || { echo "pgTAP psql exited nonzero" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_PLAN_LINES" -eq 1 ] || { echo "expected exactly one TAP plan line" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ -n "$PGTAP_PLAN" ] || { echo "missing TAP plan (truncated/no finish)" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_PLAN" = "$EXPECTED_PGTAP_PLAN" ] || { echo "pgTAP plan does not match expected ($PGTAP_PLAN != $EXPECTED_PGTAP_PLAN)" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_OKS" -eq "$PGTAP_PLAN" ] || { echo "pgTAP ok count does not match plan ($PGTAP_OKS != $PGTAP_PLAN)" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }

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
CANARY3_OUT="$(mktemp)"
CANARY3_STATUS=0
timeout 1 docker exec -e "PGOPTIONS=-c statement_timeout=30000ms -c lock_timeout=5000ms" -i "$CONTAINER"   psql -U postgres -d "$DB" -v ON_ERROR_STOP=0 -q -t -A -c "select pg_sleep(10);" > "$CANARY3_OUT" 2>&1 || CANARY3_STATUS=$?
CANARY3_ERR=$( (grep -c '^ERROR:' "$CANARY3_OUT" || true) )
rm -f "$CANARY3_OUT"
[ "$CANARY3_STATUS" -ne 0 ] || { echo "harness self-check failed to detect no-ERROR nonzero child failure" >&2; exit 1; }
[ "$CANARY3_ERR" -eq 0 ] || { echo "no-ERROR nonzero canary unexpectedly had SQL ERROR" >&2; exit 1; }
echo "canary_no_error_nonzero=detected"

assert_eq() {
  local label="$1" got="$2" want="$3"
  if [ "$got" != "$want" ]; then
    echo "assertion failed: $label (got=$got want=$want)" >&2
    exit 1
  fi
}
run_sql() { printf "%s\n" "$1" | psql_db; }

echo "== setup synthetic owner/project/source =="
run_sql "insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a1','a@example.com') on conflict (id) do nothing;" >/dev/null
PROJECT=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select project_id from public.project_create('ReviewRace','full-project-v1');" | tail -n 1)
CODE=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECT'::uuid,'full-project-v1')->>'code';" | tail -n 1)
PAYLOAD=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_exchange('$PROJECT'::uuid,'$CODE','full-project-v1')::text;" | tail -n 1)
read -r SOURCE CRED <<<"$(python3 - "$PAYLOAD" <<'PY'
import json,sys
o=json.loads(sys.argv[1]); print(o['source_id'], o['credential'])
PY
)"

EVENT1='{"schema_version":1,"events":[{"event_id":"20000000-0000-4000-8000-000000000001","source_sequence":1,"recorded_at":"2026-12-07T00:00:01Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":"."}}]}'
EVENT2='{"schema_version":1,"events":[{"event_id":"20000000-0000-4000-8000-000000000002","source_sequence":2,"recorded_at":"2026-12-07T00:00:02Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"Edit","cwd":"."}}]}'
EVENT5_LOWER='{"schema_version":1,"events":[{"event_id":"20000000-0000-4000-8000-000000000005","source_sequence":5,"recorded_at":"2026-12-07T00:00:05Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"LateLower","cwd":"."}}]}'

echo "== seed initial event =="
run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_ingest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED','${EVENT1}'::jsonb)::text;" >/dev/null

get_state() {
  run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_session_review_get('$PROJECT'::uuid,'$SOURCE'::uuid,'codex','s1')::text;" | tail -n 1
}

echo "== idempotent replay does not dirty review =="
# finish at rev (1,1)
run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_session_review_finish('$PROJECT'::uuid,'$SOURCE'::uuid,'codex','s1',0,1,1)::text;" >/dev/null
run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_ingest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED','${EVENT1}'::jsonb)::text;" >/dev/null
STATE=$(get_state)
python3 - "$STATE" <<'PY'
import json,sys
o=json.loads(sys.argv[1])
assert o['is_reviewed'] is True
assert o['current_event_count']==1
assert o['current_max_source_sequence']==1
print('replay_ok')
PY

wait_for_advisory_lock() {
  local key1="$1" key2="$2" i locked
  for i in $(seq 1 50); do
    locked=$(run_sql "select count(*) from pg_locks l join pg_stat_activity a on a.pid=l.pid where a.datname='$DB' and l.locktype='advisory' and l.granted and l.classid=${key1} and l.objid=${key2};" 2>/dev/null | tail -n 1 || true)
    if [ "${locked:-0}" -ge 1 ] 2>/dev/null; then
      return 0
    fi
    sleep 0.1
  done
  echo "timed out waiting for advisory lock: ${key1},${key2}" >&2
  return 1
}

echo "== race: ingest-before-finish (finish blocks on in-flight ingest project lock, stale snapshot rejection) =="
WAITER_APP="quoli_rvw_finish_waiter_$$"
cat > "$TMP_DIR/ingest_hold.sql" <<SQL
BEGIN;
SELECT id FROM public.projects WHERE id='$PROJECT'::uuid FOR UPDATE;
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET LOCAL ROLE anon;
SELECT public.project_ingest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED','${EVENT2}'::jsonb)::text;
RESET ROLE;
SELECT pg_advisory_xact_lock(16601, 1);
DO \$\$
DECLARE
  v_waiter_pid int;
  v_self int := pg_backend_pid();
  v_ok boolean := false;
  i int;
BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    SELECT pid INTO v_waiter_pid
    FROM pg_stat_activity
    WHERE application_name = '$WAITER_APP' AND datname = current_database() AND pid <> v_self
    LIMIT 1;
    IF v_waiter_pid IS NOT NULL AND pg_blocking_pids(v_waiter_pid) @> ARRAY[v_self] THEN
      v_ok := true;
      EXIT;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'waiter did not block on holder (waiter_pid=% self=%)', v_waiter_pid, v_self;
  END IF;
END \$\$;
COMMIT;
SQL
cat > "$TMP_DIR/finish_stale.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
SET ROLE authenticated;
SELECT public.project_session_review_finish('$PROJECT'::uuid,'$SOURCE'::uuid,'codex','s1',1,1,1)::text;
SQL
psql_db_no_stop < "$TMP_DIR/ingest_hold.sql" > "$TMP_DIR/ingest_hold.out" 2>&1 & P_ING=$!; CHILD_PIDS+=("$P_ING")
wait_for_advisory_lock 16601 1
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -e "PGAPPNAME=$WAITER_APP" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=0 -q -t -A < "$TMP_DIR/finish_stale.sql" > "$TMP_DIR/finish_stale.out" 2>&1 & P_FIN=$!; CHILD_PIDS+=("$P_FIN")
ING_S=0; FIN_S=0
wait "$P_ING" || ING_S=$?
wait "$P_FIN" || FIN_S=$?
CHILD_PIDS=()
ING_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/ingest_hold.out" || true) )
ING_ACK=$( (grep -c '20000000-0000-4000-8000-000000000002' "$TMP_DIR/ingest_hold.out" || true) )
FIN_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/finish_stale.out" || true) )
FIN_STALE=$( (grep -c 'stale evidence revision' "$TMP_DIR/finish_stale.out" || true) )
assert_eq "ingest-hold exit (before finish race)" "$ING_S" "0"
assert_eq "ingest-hold no errors" "$ING_ERR" "0"
assert_eq "ingest-hold acknowledged event2" "$ING_ACK" "1"
assert_eq "finish exit (stale race, ON_ERROR_STOP=0 expected error)" "$FIN_S" "0"
assert_eq "finish has exactly one SQL error" "$FIN_ERR" "1"
assert_eq "finish stale evidence revision error" "$FIN_STALE" "1"
STATE=$(get_state)
python3 - "$STATE" <<'PY'
import json,sys
o=json.loads(sys.argv[1])
assert o['is_reviewed'] is False, o
assert o['current_event_count']==2
assert o['current_max_source_sequence']==2
assert o['state_version']==1
print('ingest_before_finish_ok')
PY

echo "== race: finish-before-ingest (ingest blocks on successful finish project lock, append invalidates read) =="
EVENT_S2_10='{"schema_version":1,"events":[{"event_id":"20000000-0000-4000-8000-000000000010","source_sequence":10,"recorded_at":"2026-12-07T00:00:10Z","agent":"codex","payload":{"session_id":"s2","hook_event_name":"SessionStart","cwd":"."}}]}'
EVENT_S2_3='{"schema_version":1,"events":[{"event_id":"20000000-0000-4000-8000-000000000003","source_sequence":3,"recorded_at":"2026-12-07T00:00:03Z","agent":"codex","payload":{"session_id":"s2","hook_event_name":"LateLower","cwd":"."}}]}'
run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_ingest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED','${EVENT_S2_10}'::jsonb)::text;" >/dev/null

WAITER_APP2="quoli_rvw_ingest_waiter_$$"
cat > "$TMP_DIR/finish_hold.sql" <<SQL
BEGIN;
SELECT id FROM public.projects WHERE id='$PROJECT'::uuid FOR UPDATE;
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
SET LOCAL ROLE authenticated;
SELECT public.project_session_review_finish('$PROJECT'::uuid,'$SOURCE'::uuid,'codex','s2',0,1,10)::text;
RESET ROLE;
SELECT pg_advisory_xact_lock(16602, 1);
DO \$\$
DECLARE
  v_waiter_pid int;
  v_self int := pg_backend_pid();
  v_ok boolean := false;
  i int;
BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    SELECT pid INTO v_waiter_pid
    FROM pg_stat_activity
    WHERE application_name = '$WAITER_APP2' AND datname = current_database() AND pid <> v_self
    LIMIT 1;
    IF v_waiter_pid IS NOT NULL AND pg_blocking_pids(v_waiter_pid) @> ARRAY[v_self] THEN
      v_ok := true;
      EXIT;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'waiter did not block on holder (waiter_pid=% self=%)', v_waiter_pid, v_self;
  END IF;
END \$\$;
COMMIT;
SQL
cat > "$TMP_DIR/ingest_delayed.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_ingest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED','${EVENT_S2_3}'::jsonb)::text;
SQL
psql_db_no_stop < "$TMP_DIR/finish_hold.sql" > "$TMP_DIR/finish_hold.out" 2>&1 & P_FINH=$!; CHILD_PIDS+=("$P_FINH")
wait_for_advisory_lock 16602 1
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -e "PGAPPNAME=$WAITER_APP2" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=0 -q -t -A < "$TMP_DIR/ingest_delayed.sql" > "$TMP_DIR/ingest_delayed.out" 2>&1 & P_ING2=$!; CHILD_PIDS+=("$P_ING2")
FINH_S=0; ING2_S=0
wait "$P_FINH" || FINH_S=$?
wait "$P_ING2" || ING2_S=$?
CHILD_PIDS=()
FINH_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/finish_hold.out" || true) )
FINH_ACK=$( (grep -c '"is_reviewed":[[:space:]]*true' "$TMP_DIR/finish_hold.out" || true) )
ING2_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/ingest_delayed.out" || true) )
ING2_ACK=$( (grep -c '20000000-0000-4000-8000-000000000003' "$TMP_DIR/ingest_delayed.out" || true) )
assert_eq "finish-hold exit" "$FINH_S" "0"
assert_eq "finish-hold no errors" "$FINH_ERR" "0"
assert_eq "finish-hold returned reviewed" "$FINH_ACK" "1"
assert_eq "ingest-delayed exit" "$ING2_S" "0"
assert_eq "ingest-delayed no errors" "$ING2_ERR" "0"
assert_eq "ingest-delayed acknowledged lower-seq event" "$ING2_ACK" "1"
STATE=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_session_review_get('$PROJECT'::uuid,'$SOURCE'::uuid,'codex','s2')::text;" | tail -n 1)
python3 - "$STATE" <<'PY'
import json,sys
o=json.loads(sys.argv[1])
assert o['is_reviewed'] is False, o
assert o['current_event_count']==2
assert o['current_max_source_sequence']==10
assert o['state_version']==1
print('finish_before_ingest_ok')
PY

echo "== race: concurrent finish/undo same expected version => at most one mutation =="
EVENT_S3_1='{"schema_version":1,"events":[{"event_id":"20000000-0000-4000-8000-000000000020","source_sequence":20,"recorded_at":"2026-12-07T00:00:20Z","agent":"codex","payload":{"session_id":"s3","hook_event_name":"SessionStart","cwd":"."}}]}'
run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_ingest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED','${EVENT_S3_1}'::jsonb)::text;" >/dev/null
run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_session_review_finish('$PROJECT'::uuid,'$SOURCE'::uuid,'codex','s3',0,1,20)::text;" >/dev/null

cat > "$TMP_DIR/finish_v1.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
SET ROLE authenticated;
SELECT public.project_session_review_finish('$PROJECT'::uuid,'$SOURCE'::uuid,'codex','s3',1,1,20)::text;
SQL
cat > "$TMP_DIR/undo_v1.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
SET ROLE authenticated;
SELECT public.project_session_review_undo('$PROJECT'::uuid,'$SOURCE'::uuid,'codex','s3',1)::text;
SQL
psql_db_no_stop < "$TMP_DIR/finish_v1.sql" > "$TMP_DIR/finish_v1.out" 2>&1 & P_F=$!; CHILD_PIDS+=("$P_F")
psql_db_no_stop < "$TMP_DIR/undo_v1.sql" > "$TMP_DIR/undo_v1.out" 2>&1 & P_U=$!; CHILD_PIDS+=("$P_U")
F_S=0; U_S=0
wait "$P_F" || F_S=$?
wait "$P_U" || U_S=$?
CHILD_PIDS=()
F_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/finish_v1.out" || true) )
U_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/undo_v1.out" || true) )
F_STALE=$( (grep -c 'stale review state' "$TMP_DIR/undo_v1.out" || true) )
U_STALE=$( (grep -c 'stale review state' "$TMP_DIR/undo_v1.out" || true) )
# note F_STALE/U_STALE used below carefully
F_STALE=$( (grep -c 'stale review state' "$TMP_DIR/finish_v1.out" || true) )
U_STALE=$( (grep -c 'stale review state' "$TMP_DIR/undo_v1.out" || true) )
assert_eq "finish-v1 exit (ON_ERROR_STOP=0)" "$F_S" "0"
assert_eq "undo-v1 exit (ON_ERROR_STOP=0)" "$U_S" "0"
# Exactly one succeeds (no errors). The other fails with stale review state.
OKS=0
[ "$F_ERR" -eq 0 ] && OKS=$((OKS+1))
[ "$U_ERR" -eq 0 ] && OKS=$((OKS+1))
assert_eq "exactly one concurrent mutation succeeds" "$OKS" "1"
if [ "$F_ERR" -ne 0 ]; then
  assert_eq "finish stale error count" "$F_ERR" "1"
  assert_eq "finish stale error present" "$F_STALE" "1"
fi
if [ "$U_ERR" -ne 0 ]; then
  assert_eq "undo stale error count" "$U_ERR" "1"
  assert_eq "undo stale error present" "$U_STALE" "1"
fi
STATE=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_session_review_get('$PROJECT'::uuid,'$SOURCE'::uuid,'codex','s3')::text;" | tail -n 1)
python3 - "$STATE" "$F_ERR" "$U_ERR" <<'PY'
import json,sys
o=json.loads(sys.argv[1]); f_err=int(sys.argv[2]); u_err=int(sys.argv[3])
assert o['state_version']==2, o
if f_err==0:
    assert o['is_reviewed'] is True
else:
    assert o['is_reviewed'] is False
print('concurrent_mutation_ok winner_finish=' + str(f_err==0))
PY

echo "== final event-history integrity =="
EVENT_COUNT=$(run_sql "select count(*) from public.project_events where project_id='$PROJECT'::uuid;" | tail -n 1)
# s1: seq1,2 + s2: seq10,3 + s3: seq20 = 5 events
assert_eq "event history unchanged by review operations" "$EVENT_COUNT" "5"

echo "ok: project review state checks passed"
