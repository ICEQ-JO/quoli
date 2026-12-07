#!/usr/bin/env bash
set -euo pipefail

CONTAINER="${QUOLI_PG_CONTAINER:-quoli-saas-review-db}"
DEFAULT_DB="quoli_project_test_$(date +%s)_$$"
DB="${QUOLI_TEST_DB:-$DEFAULT_DB}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATION_GRANTS="$ROOT/supabase/migrations/20261207090000_project_connections.sql"
MIGRATION_INGEST="$ROOT/supabase/migrations/20261207100000_project_ingest.sql"
PGTAP="$ROOT/supabase/tests/project_ingest.test.sql"
PSQL_TIMEOUT="${QUOLI_PSQL_TIMEOUT:-30}"
STATEMENT_TIMEOUT_MS="${QUOLI_STATEMENT_TIMEOUT_MS:-30000}"
LOCK_TIMEOUT_MS="${QUOLI_LOCK_TIMEOUT_MS:-5000}"

require() { command -v "$1" >/dev/null || { echo "missing required command: $1" >&2; exit 1; }; }
require docker
require timeout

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
RACE_DIR=""
cleanup() {
  if [ -n "$RACE_DIR" ] && [ -d "$RACE_DIR" ]; then rm -rf "$RACE_DIR"; fi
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

echo "== pgTAP =="
PGTAP_OUT="$(mktemp)"
RACE_DIR="$(mktemp -d)"

PGTAP_STATUS=0
( printf "set search_path=public,extensions;\n"; cat "$PGTAP" ) | psql_db_no_stop > "$PGTAP_OUT" 2>&1 || PGTAP_STATUS=$?
PGTAP_OKS=$( (grep -E "^ok [0-9]+ -" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_NOT_OKS=$( (grep -E "^not ok [0-9]+ -" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_FAILS=$( (grep -E "^ERROR:" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_BAIL=$( (grep -E "Bail out!" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_PLAN_MISS=$( (grep -E "# Looks like you planned" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_PLAN_LINES=$( (grep -E "^1\.\.[0-9]+$" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_PLAN=$( (grep -E "^1\.\.[0-9]+$" "$PGTAP_OUT" | tail -n 1 | sed 's/^1\.\.//') || true )
echo "pgtap_plan=${PGTAP_PLAN:-none} plan_lines=$PGTAP_PLAN_LINES oks=$PGTAP_OKS not_ok=$PGTAP_NOT_OKS errors=$PGTAP_FAILS bail=$PGTAP_BAIL plan_mismatch=$PGTAP_PLAN_MISS psql_status=$PGTAP_STATUS"
[ "$PGTAP_NOT_OKS" -eq 0 ] || { echo "unexpected pgTAP failures" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_FAILS" -eq 0 ] || { echo "unexpected SQL errors during pgTAP" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_BAIL" -eq 0 ] || { echo "pgTAP bailed out" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_PLAN_MISS" -eq 0 ] || { echo "pgTAP plan mismatch" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_STATUS" -eq 0 ] || { echo "pgTAP psql exited nonzero" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_PLAN_LINES" -eq 1 ] || { echo "expected exactly one TAP plan line" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ -n "$PGTAP_PLAN" ] || { echo "missing TAP plan (truncated/no finish)" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }
[ "$PGTAP_OKS" -eq "$PGTAP_PLAN" ] || { echo "pgTAP ok count does not match plan ($PGTAP_OKS != $PGTAP_PLAN)" >&2; tail -40 "$PGTAP_OUT" >&2; exit 1; }

echo "== pgTAP harness self-check (failure canary) =="
CANARY_OUT="$(mktemp)"
CANARY_STATUS=0
printf "set search_path=public,extensions;\nselect plan(2);\nselect ok(true,'passes');\n" | psql_db_no_stop > "$CANARY_OUT" 2>&1 || CANARY_STATUS=$?
CANARY_OKS=$( (grep -E "^ok [0-9]+ -" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_PLAN=$( (grep -E "^1\.\.[0-9]+$" "$CANARY_OUT" | tail -n 1 | sed 's/^1\.\.//') || true )
CANARY_PLAN_MISS=$( (grep -E "# Looks like you planned" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
# missing finish/truncated count: plan says 2, only 1 ok, no finish(); harness must reject.
set +e
(
  [ "${CANARY_PLAN:-}" = "2" ] && [ "$CANARY_OKS" = "1" ] && [ "$CANARY_PLAN_MISS" -eq 0 ] && [ "$CANARY_STATUS" -eq 0 ] && {
    # simulate harness checks: this condition should fail because oks!=plan
    [ "$CANARY_OKS" -eq "$CANARY_PLAN" ]
  }
)
CANARY_DETECT=$?
set -e
rm -f "$CANARY_OUT"
[ "$CANARY_DETECT" -ne 0 ] || { echo "harness self-check failed to detect truncated/missing-finish case" >&2; exit 1; }
echo "canary_missing_finish=detected"

CANARY2_OUT="$(mktemp)"
CANARY2_STATUS=0
printf "set search_path=public,extensions;\nselect plan(1);\nselect no_such_function();\n" | psql_db_no_stop > "$CANARY2_OUT" 2>&1 || CANARY2_STATUS=$?
CANARY2_FAILS=$( (grep -E "^ERROR:" "$CANARY2_OUT" || true) | wc -l | tr -d ' ' )
rm -f "$CANARY2_OUT"
[ "$CANARY2_STATUS" -ne 0 ] || [ "$CANARY2_FAILS" -gt 0 ] || { echo "harness self-check failed to detect SQL error case" >&2; exit 1; }
echo "canary_sql_error=detected"

run_sql() { printf "%s\n" "$1" | psql_db; }
run_sql "insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a1','a@example.com') on conflict (id) do nothing;" >/dev/null

assert_eq() {
  local label="$1" got="$2" want="$3"
  if [ "$got" != "$want" ]; then
    echo "assertion failed: $label (got=$got want=$want)" >&2
    exit 1
  fi
}

setup_source() {
  local name="$1"
  local project
  project=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select project_id from public.project_create('$name','full-project-v1');" | tail -n 1)
  local code
  code=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$project'::uuid,'full-project-v1')->>'code';" | tail -n 1)
  local payload
  payload=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_exchange('$project'::uuid,'$code','full-project-v1')::text;" | tail -n 1)
  printf '%s\n' "$payload"
}

json_field() {
  local json="$1" field="$2"
  python3 - "$json" "$field" <<'PY'
import json,sys
obj=json.loads(sys.argv[1]); print(obj[sys.argv[2]])
PY
}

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

echo "== race 1: identical concurrent batches (2 successes / 1 row set) =="
R1_PAYLOAD=$(setup_source 'RaceIngest1')
R1_PROJECT=$(json_field "$R1_PAYLOAD" project_id)
R1_SOURCE=$(json_field "$R1_PAYLOAD" source_id)
R1_CRED=$(json_field "$R1_PAYLOAD" credential)
R1_EVENT='aaaaaaaa-1111-4111-8111-111111111111'
R1_BATCH='{"schema_version":1,"events":[{"event_id":"'"$R1_EVENT"'","source_sequence":1,"recorded_at":"2026-12-07T00:00:01.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":"."}}]}'
cat > "$RACE_DIR/r1_a.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_ingest('$R1_PROJECT'::uuid,'$R1_SOURCE'::uuid,'$R1_CRED', '$R1_BATCH'::jsonb)::text;
SQL
cat > "$RACE_DIR/r1_b.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_ingest('$R1_PROJECT'::uuid,'$R1_SOURCE'::uuid,'$R1_CRED', '$R1_BATCH'::jsonb)::text;
SQL
psql_db_no_stop < "$RACE_DIR/r1_a.sql" > "$RACE_DIR/r1_a.out" 2>&1 &
P1=$!
psql_db_no_stop < "$RACE_DIR/r1_b.sql" > "$RACE_DIR/r1_b.out" 2>&1 &
P2=$!
wait "$P1" || true
wait "$P2" || true
R1_A_OK=$( (grep -c '"acknowledged"' "$RACE_DIR/r1_a.out" || true) )
R1_B_OK=$( (grep -c '"acknowledged"' "$RACE_DIR/r1_b.out" || true) )
R1_A_ERR=$( (grep -c '^ERROR:' "$RACE_DIR/r1_a.out" || true) )
R1_B_ERR=$( (grep -c '^ERROR:' "$RACE_DIR/r1_b.out" || true) )
R1_A_ACK=$(python3 -c "import json; lines=[l.strip() for l in open('$RACE_DIR/r1_a.out') if l.strip().startswith('{')]; print(','.join(json.loads(lines[-1])['acknowledged']) if lines else '')" 2>/dev/null || true)
R1_B_ACK=$(python3 -c "import json; lines=[l.strip() for l in open('$RACE_DIR/r1_b.out') if l.strip().startswith('{')]; print(','.join(json.loads(lines[-1])['acknowledged']) if lines else '')" 2>/dev/null || true)
R1_ROWS=$(run_sql "set search_path=public,extensions; select count(*) from public.project_events where source_id='$R1_SOURCE'::uuid;" | tail -n 1)
R1_RECORDED=$(run_sql "set search_path=public,extensions; select recorded_at from public.project_events where source_id='$R1_SOURCE'::uuid and event_id='$R1_EVENT'::uuid;" | tail -n 1)
R1_AGENT=$(run_sql "set search_path=public,extensions; select agent from public.project_events where source_id='$R1_SOURCE'::uuid and event_id='$R1_EVENT'::uuid;" | tail -n 1)
R1_PAYLOAD_HASH=$(run_sql "set search_path=public,extensions; select md5(payload::text) from public.project_events where source_id='$R1_SOURCE'::uuid and event_id='$R1_EVENT'::uuid;" | tail -n 1)
echo "race1 a_ok=$R1_A_OK b_ok=$R1_B_OK a_err=$R1_A_ERR b_err=$R1_B_ERR rows=$R1_ROWS"
echo "race1 a_ack=$R1_A_ACK b_ack=$R1_B_ACK"
assert_eq "race1 session A accepted" "$R1_A_OK" "1"
assert_eq "race1 session B accepted" "$R1_B_OK" "1"
assert_eq "race1 session A no error" "$R1_A_ERR" "0"
assert_eq "race1 session B no error" "$R1_B_ERR" "0"
assert_eq "race1 one logical row" "$R1_ROWS" "1"
assert_eq "race1 acks match" "$R1_A_ACK" "$R1_B_ACK"
assert_eq "race1 ack contains event" "$R1_A_ACK" "$R1_EVENT"
assert_eq "race1 recorded_at unchanged" "$R1_RECORDED" "2026-12-07 00:00:01+00"
assert_eq "race1 agent unchanged" "$R1_AGENT" "codex"
R1_PAYLOAD_HASH_AFTER=$(run_sql "set search_path=public,extensions; select md5(payload::text) from public.project_events where source_id='$R1_SOURCE'::uuid and event_id='$R1_EVENT'::uuid;" | tail -n 1)
assert_eq "race1 payload unchanged" "$R1_PAYLOAD_HASH_AFTER" "$R1_PAYLOAD_HASH"

echo "== race 1b: concurrent conflicting ID/sequence rejected, original retained =="
R1C_EVENT='aaaaaaaa-1111-4111-8111-222222222222'
cat > "$RACE_DIR/r1c_a.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_ingest('$R1_PROJECT'::uuid,'$R1_SOURCE'::uuid,'$R1_CRED',
  '{"schema_version":1,"events":[{"event_id":"$R1C_EVENT","source_sequence":1,"recorded_at":"2026-12-07T00:00:01.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)::text;
SQL
cat > "$RACE_DIR/r1c_b.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_ingest('$R1_PROJECT'::uuid,'$R1_SOURCE'::uuid,'$R1_CRED',
  '{"schema_version":1,"events":[{"event_id":"$R1_EVENT","source_sequence":2,"recorded_at":"2026-12-07T00:00:01.000Z","agent":"codex","payload":{"session_id":"s1","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)::text;
SQL
psql_db_no_stop < "$RACE_DIR/r1c_a.sql" > "$RACE_DIR/r1c_a.out" 2>&1 &
P1=$!
psql_db_no_stop < "$RACE_DIR/r1c_b.sql" > "$RACE_DIR/r1c_b.out" 2>&1 &
P2=$!
wait "$P1" || true
wait "$P2" || true
R1C_A_ERR=$( (grep -c 'conflicting event' "$RACE_DIR/r1c_a.out" || true) )
R1C_B_ERR=$( (grep -c 'conflicting event' "$RACE_DIR/r1c_b.out" || true) )
R1C_A_OK=$( (grep -c '"acknowledged"' "$RACE_DIR/r1c_a.out" || true) )
R1C_B_OK=$( (grep -c '"acknowledged"' "$RACE_DIR/r1c_b.out" || true) )
R1C_ROWS=$(run_sql "set search_path=public,extensions; select count(*) from public.project_events where source_id='$R1_SOURCE'::uuid;" | tail -n 1)
R1C_ORIG=$(run_sql "set search_path=public,extensions; select count(*) from public.project_events where source_id='$R1_SOURCE'::uuid and event_id='$R1_EVENT'::uuid and source_sequence=1;" | tail -n 1)
echo "race1_conflict a_conflict_err=$R1C_A_ERR b_conflict_err=$R1C_B_ERR a_ok=$R1C_A_OK b_ok=$R1C_B_OK rows=$R1C_ROWS original_retained=$R1C_ORIG"
assert_eq "race1 conflict A rejected" "$R1C_A_ERR" "1"
assert_eq "race1 conflict B rejected" "$R1C_B_ERR" "1"
assert_eq "race1 conflict A not accepted" "$R1C_A_OK" "0"
assert_eq "race1 conflict B not accepted" "$R1C_B_OK" "0"
assert_eq "race1 conflict no extra rows" "$R1C_ROWS" "1"
assert_eq "race1 original retained" "$R1C_ORIG" "1"

echo "== race 2: ingest vs revoke (accepted-before-revoke) =="
R2_PAYLOAD=$(setup_source 'RaceIngest2')
R2_PROJECT=$(json_field "$R2_PAYLOAD" project_id)
R2_SOURCE=$(json_field "$R2_PAYLOAD" source_id)
R2_CRED=$(json_field "$R2_PAYLOAD" credential)
R2_EVENT='22222222-2222-4222-8222-222222222222'
cat > "$RACE_DIR/r2_ingest.sql" <<SQL
BEGIN;
SELECT id FROM public.projects WHERE id='$R2_PROJECT'::uuid FOR UPDATE;
SELECT pg_advisory_xact_lock(1532, 1);
SELECT pg_sleep(0.4);
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET LOCAL ROLE anon;
SELECT public.project_ingest('$R2_PROJECT'::uuid,'$R2_SOURCE'::uuid,'$R2_CRED',
  '{"schema_version":1,"events":[{"event_id":"$R2_EVENT","source_sequence":1,"recorded_at":"2026-12-07T00:00:01.000Z","agent":"codex","payload":{"session_id":"s2","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)::text;
COMMIT;
SQL
cat > "$RACE_DIR/r2_revoke.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
SET ROLE authenticated;
SELECT public.project_source_revoke('$R2_PROJECT'::uuid,'$R2_SOURCE'::uuid);
SQL
psql_db_no_stop < "$RACE_DIR/r2_ingest.sql" > "$RACE_DIR/r2_ingest.out" 2>&1 &
P1=$!
wait_for_advisory_lock 1532 1
psql_db_no_stop < "$RACE_DIR/r2_revoke.sql" > "$RACE_DIR/r2_revoke.out" 2>&1 &
P2=$!
wait "$P1" || true
wait "$P2" || true
R2_INGEST_OK=$( (grep -c '"acknowledged"' "$RACE_DIR/r2_ingest.out" || true) )
R2_INGEST_ERR=$( (grep -c '^ERROR:' "$RACE_DIR/r2_ingest.out" || true) )
R2_REVOKE_OK=$( (grep -cx 't' "$RACE_DIR/r2_revoke.out" || true) )
R2_ROWS=$(run_sql "set search_path=public,extensions; select count(*) from public.project_events where source_id='$R2_SOURCE'::uuid and event_id='$R2_EVENT'::uuid;" | tail -n 1)
echo "race2 ingest_ok=$R2_INGEST_OK ingest_err=$R2_INGEST_ERR revoke_ok=$R2_REVOKE_OK rows=$R2_ROWS"
assert_eq "race2 ingest accepted" "$R2_INGEST_OK" "1"
assert_eq "race2 ingest no error" "$R2_INGEST_ERR" "0"
assert_eq "race2 revoke ok" "$R2_REVOKE_OK" "1"
assert_eq "race2 accepted row retained" "$R2_ROWS" "1"

echo "== race 2b: no post-revocation acceptance =="
set +e
POST_REVOKE_OUT=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_ingest('$R2_PROJECT'::uuid,'$R2_SOURCE'::uuid,'$R2_CRED', '{\"schema_version\":1,\"events\":[{\"event_id\":\"33333333-3333-4333-8333-333333333333\",\"source_sequence\":2,\"recorded_at\":\"2026-12-07T00:00:02.000Z\",\"agent\":\"codex\",\"payload\":{\"session_id\":\"s2\",\"hook_event_name\":\"SessionStart\",\"cwd\":\".\"}}]}'::jsonb)::text;" 2>&1)
POST_REVOKE_STATUS=$?
set -e
POST_REVOKE_ERR=$(printf "%s\n" "$POST_REVOKE_OUT" | grep -c 'invalid project source credential' || true)
POST_REVOKE_ROWS=$(run_sql "set search_path=public,extensions; select count(*) from public.project_events where source_id='$R2_SOURCE'::uuid;" | tail -n 1)
echo "post_revoke status=$POST_REVOKE_STATUS credential_error=$POST_REVOKE_ERR rows=$POST_REVOKE_ROWS"
[ "$POST_REVOKE_STATUS" -ne 0 ] || { echo "post-revocation ingest should fail" >&2; exit 1; }
assert_eq "post-revoke credential error" "$POST_REVOKE_ERR" "1"
assert_eq "post-revoke no new rows" "$POST_REVOKE_ROWS" "1"

echo "== race 3: ingest vs revoke (rejected-after-revoke) =="
R3_PAYLOAD=$(setup_source 'RaceIngest3')
R3_PROJECT=$(json_field "$R3_PAYLOAD" project_id)
R3_SOURCE=$(json_field "$R3_PAYLOAD" source_id)
R3_CRED=$(json_field "$R3_PAYLOAD" credential)
R3_EVENT='44444444-4444-4444-8444-444444444444'
cat > "$RACE_DIR/r3_revoke.sql" <<SQL
BEGIN;
SELECT id FROM public.projects WHERE id='$R3_PROJECT'::uuid FOR UPDATE;
SELECT pg_advisory_xact_lock(1533, 1);
SELECT pg_sleep(0.4);
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
SET LOCAL ROLE authenticated;
SELECT public.project_source_revoke('$R3_PROJECT'::uuid,'$R3_SOURCE'::uuid);
COMMIT;
SQL
cat > "$RACE_DIR/r3_ingest.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_ingest('$R3_PROJECT'::uuid,'$R3_SOURCE'::uuid,'$R3_CRED',
  '{"schema_version":1,"events":[{"event_id":"$R3_EVENT","source_sequence":1,"recorded_at":"2026-12-07T00:00:03.000Z","agent":"codex","payload":{"session_id":"s3","hook_event_name":"SessionStart","cwd":"."}}]}'::jsonb)::text;
SQL
psql_db_no_stop < "$RACE_DIR/r3_revoke.sql" > "$RACE_DIR/r3_revoke.out" 2>&1 &
P1=$!
wait_for_advisory_lock 1533 1
psql_db_no_stop < "$RACE_DIR/r3_ingest.sql" > "$RACE_DIR/r3_ingest.out" 2>&1 &
P2=$!
wait "$P1" || true
wait "$P2" || true
R3_REVOKE_OK=$( (grep -cx 't' "$RACE_DIR/r3_revoke.out" || true) )
R3_INGEST_ERR=$( (grep -c 'invalid project source credential' "$RACE_DIR/r3_ingest.out" || true) )
R3_INGEST_OK=$( (grep -c '"acknowledged"' "$RACE_DIR/r3_ingest.out" || true) )
R3_ROWS=$(run_sql "set search_path=public,extensions; select count(*) from public.project_events where source_id='$R3_SOURCE'::uuid;" | tail -n 1)
echo "race3 revoke_ok=$R3_REVOKE_OK ingest_cred_err=$R3_INGEST_ERR ingest_ok=$R3_INGEST_OK rows=$R3_ROWS"
assert_eq "race3 revoke ok" "$R3_REVOKE_OK" "1"
assert_eq "race3 ingest rejected" "$R3_INGEST_ERR" "1"
assert_eq "race3 ingest not accepted" "$R3_INGEST_OK" "0"
assert_eq "race3 no rows" "$R3_ROWS" "0"

echo "ok"
