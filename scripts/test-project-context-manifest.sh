#!/usr/bin/env bash
set -euo pipefail

CONTAINER="${QUOLI_PG_CONTAINER:-quoli-saas-review-db}"
DEFAULT_DB="quoli_project_test_$(date +%s)_$$"
DB="${QUOLI_TEST_DB:-$DEFAULT_DB}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATION_CONNECTIONS="$ROOT/supabase/migrations/20261207090000_project_connections.sql"
MIGRATION_INGEST="$ROOT/supabase/migrations/20261207100000_project_ingest.sql"
MIGRATION_MANIFEST="$ROOT/supabase/migrations/20261207140000_project_context_manifest.sql"
PGTAP="$ROOT/supabase/tests/project_context_manifest.test.sql"
PSQL_TIMEOUT="${QUOLI_PSQL_TIMEOUT:-30}"
STATEMENT_TIMEOUT_MS="${QUOLI_STATEMENT_TIMEOUT_MS:-30000}"
LOCK_TIMEOUT_MS="${QUOLI_LOCK_TIMEOUT_MS:-5000}"
EXPECTED_PGTAP_PLAN=70

require() { command -v "$1" >/dev/null || { echo "missing required command: $1" >&2; exit 1; }; }
require docker
require timeout
require python3

if [[ ! "$DB" =~ ^quoli_project_test_[a-z0-9_]+$ ]]; then
  echo "invalid QUOLI_TEST_DB: must match ^quoli_project_test_[a-z0-9_]+$ (synthetic disposable DB only)" >&2
  exit 1
fi
if [ "${#DB}" -gt 63 ]; then
  echo "invalid QUOLI_TEST_DB: PostgreSQL identifier length must be <= 63" >&2
  exit 1
fi

docker inspect "$CONTAINER" >/dev/null 2>&1 || { echo "missing postgres container: $CONTAINER" >&2; exit 1; }
[ -f "$MIGRATION_CONNECTIONS" ] || { echo "missing migration: $MIGRATION_CONNECTIONS" >&2; exit 1; }
[ -f "$MIGRATION_INGEST" ] || { echo "missing migration: $MIGRATION_INGEST" >&2; exit 1; }
[ -f "$MIGRATION_MANIFEST" ] || { echo "missing migration: $MIGRATION_MANIFEST" >&2; exit 1; }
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
cleanup() {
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
insert into auth.users (id, raw_user_meta_data, email) values
  ('00000000-0000-0000-0000-0000000000a1', '{"user_name":"owner-a"}', 'a@example.com'),
  ('00000000-0000-0000-0000-0000000000b2', '{"user_name":"owner-b"}', 'b@example.com')
on conflict (id) do nothing;
create or replace function auth.uid() returns uuid language sql stable as $$
  select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
$$;
SQL

echo "== apply migrations =="
psql_db < "$MIGRATION_CONNECTIONS" >/dev/null
psql_db < "$MIGRATION_INGEST" >/dev/null
psql_db < "$MIGRATION_MANIFEST" >/dev/null

echo "== pgTAP =="
PGTAP_OUT="$(mktemp)"
TMP_DIR="$(mktemp -d)"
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
echo "canary_reader_nonzero_no_error=detected"

assert_eq() {
  local label="$1" got="$2" want="$3"
  if [ "$got" != "$want" ]; then
    echo "assertion failed: $label (got=$got want=$want)" >&2
    exit 1
  fi
}
run_sql() { printf "%s\n" "$1" | psql_db; }

echo "== setup source for races =="
PROJECT=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select project_id from public.project_create('Race','full-project-v1');" | tail -n 1)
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

MANIFEST_A='{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"clean","files":[],"omissions":[]}'
MANIFEST_B='{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"dirty","files":[],"omissions":[]}'


echo "== race: duplicate same-sequence same-manifest publish =="
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A \
  -v project_id="$PROJECT" -v source_id="$SOURCE" -v cred="$CRED" -v seq="10" -v manifest="$MANIFEST_A" -v recorded="2026-12-07T00:00:10Z" >"$TMP_DIR/dup_a.out" 2>&1 <<'SQL'
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',false);
set role anon;
select public.project_context_publish_manifest(:'project_id'::uuid, :'source_id'::uuid, :'cred', :'manifest'::jsonb, :'seq'::bigint, :'recorded'::timestamptz)::text;
SQL
S1=$?
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A \
  -v project_id="$PROJECT" -v source_id="$SOURCE" -v cred="$CRED" -v seq="10" -v manifest="$MANIFEST_A" -v recorded="2026-12-07T00:00:10Z" >"$TMP_DIR/dup_b.out" 2>&1 <<'SQL'
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',false);
set role anon;
select public.project_context_publish_manifest(:'project_id'::uuid, :'source_id'::uuid, :'cred', :'manifest'::jsonb, :'seq'::bigint, :'recorded'::timestamptz)::text;
SQL
S2=$?
echo "race_dup_status_a=$S1 race_dup_status_b=$S2"
[ "$S1" -eq 0 ] && [ "$S2" -eq 0 ] || { echo "duplicate publish failed" >&2; tail -20 "$TMP_DIR"/dup_*.out >&2; exit 1; }
DUP_OKS=$( (grep -h '"status": "inventory_ready"' "$TMP_DIR"/dup_a.out "$TMP_DIR"/dup_b.out || true) | wc -l | tr -d ' ' )
DUP_DUP=$( (grep -h '"duplicate": true' "$TMP_DIR"/dup_b.out || true) | wc -l | tr -d ' ' )
assert_eq "duplicate publish ok responses" "$DUP_OKS" "2"
assert_eq "duplicate publish replay marked" "$DUP_DUP" "1"
DUP_ROWS=$(run_sql "select count(*) from public.project_context_revisions where source_id='$SOURCE'::uuid and client_sequence=10;")
assert_eq "duplicate publish row count" "$DUP_ROWS" "1"

echo "== race: conflicting same-sequence different-manifest publish =="
CONFLICT_PID=""
CONFLICT_LOCKED=0
for attempt in 1 2 3 4 5; do
  CONFLICT_TAG="conflict_${attempt}"
  docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A -c "select pg_terminate_backend(pid) from pg_stat_activity where datname='${DB}' and pid <> pg_backend_pid() and application_name='${CONFLICT_TAG}';" >/dev/null 2>&1 || true
  run_sql "delete from public.project_context_revisions where source_id='$SOURCE'::uuid and client_sequence=11;"
  docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms -c application_name=${CONFLICT_TAG}" -i "$CONTAINER" \
    psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/conflict_lock.out" 2>&1 <<SQL &
begin;
select set_config('request.jwt.claims','{"role":"anon"}',false);
set local role anon;
select public.project_context_publish_manifest('$PROJECT'::uuid, '$SOURCE'::uuid, '$CRED', '$MANIFEST_A'::jsonb, 11::bigint, '2026-12-07T00:00:11Z'::timestamptz)::text;
select pg_sleep(2);
commit;
SQL
  CONFLICT_PID=$!
  for _ in $(seq 1 40); do
    CONFLICT_LOCKED=$(run_sql "select count(*) from pg_locks l join pg_stat_activity a on a.pid=l.pid where a.datname='$DB' and l.relation='public.project_context_revisions'::regclass and l.granted and l.mode='RowExclusiveLock' and a.pid <> pg_backend_pid();" | tail -n 1 || echo 0)
    [ "$CONFLICT_LOCKED" = "1" ] && break
    sleep 0.1
  done
  [ "$CONFLICT_LOCKED" = "1" ] && break
  set +e; wait "$CONFLICT_PID"; RC=$?; set -e
  echo "conflict_lock_attempt=${attempt} rc=${RC}"
  CONFLICT_PID=""
done
[ "$CONFLICT_LOCKED" = "1" ] || { echo "conflict lock not observed" >&2; tail -40 "$TMP_DIR/conflict_lock.out" >&2; exit 1; }
set +e
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/conflict_b.out" 2>&1 <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',false);
set role anon;
select public.project_context_publish_manifest('$PROJECT'::uuid, '$SOURCE'::uuid, '$CRED', '$MANIFEST_B'::jsonb, 11::bigint, '2026-12-07T00:00:11Z'::timestamptz)::text;
SQL
CONFLICT_B_STATUS=$?
wait "$CONFLICT_PID"; CONFLICT_A_STATUS=$?
set -e
echo "conflict_a_status=$CONFLICT_A_STATUS conflict_b_status=$CONFLICT_B_STATUS"
[ "$CONFLICT_A_STATUS" -eq 0 ] || { echo "conflict lock holder failed" >&2; tail -40 "$TMP_DIR/conflict_lock.out" >&2; exit 1; }
[ "$CONFLICT_B_STATUS" -ne 0 ] || { echo "conflicting publish unexpectedly succeeded" >&2; cat "$TMP_DIR/conflict_b.out" >&2; exit 1; }
grep -q "conflicting manifest revision" "$TMP_DIR/conflict_b.out" || { echo "conflict message missing" >&2; tail -40 "$TMP_DIR/conflict_b.out" >&2; exit 1; }
CONFLICT_ROWS=$(run_sql "select count(*) from public.project_context_revisions where source_id='$SOURCE'::uuid and client_sequence=11;")
assert_eq "conflict race row count" "$CONFLICT_ROWS" "1"

echo "== race: revoke vs publish (project row lock) =="
CODE2=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECT'::uuid,'full-project-v1')->>'code';" | tail -n 1)
PAYLOAD2=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_exchange('$PROJECT'::uuid,'$CODE2','full-project-v1')::text;" | tail -n 1)
SOURCE2=$(python3 - "$PAYLOAD2" <<'PY'
import json,sys
print(json.loads(sys.argv[1])['source_id'])
PY
)
CRED2=$(python3 - "$PAYLOAD2" <<'PY'
import json,sys
print(json.loads(sys.argv[1])['credential'])
PY
)
docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms -c application_name=revoke_lock" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/revoke_lock.out" 2>&1 <<SQL &
begin;
select * from public.projects where id='$PROJECT'::uuid for update;
select pg_sleep(2);
commit;
SQL
REVOKE_LOCK_PID=$!
for _ in $(seq 1 40); do
  LOCKED=$(run_sql "select count(*) from pg_locks l join pg_stat_activity a on a.pid=l.pid where a.datname='$DB' and l.relation='public.projects'::regclass and l.granted and l.mode in ('RowShareLock','ExclusiveLock','AccessExclusiveLock') and a.pid <> pg_backend_pid();" | tail -n 1 || echo 0)
  [ "$LOCKED" = "1" ] && break
  sleep 0.1
done
[ "$LOCKED" = "1" ] || { echo "revoke race lock not observed" >&2; tail -40 "$TMP_DIR/revoke_lock.out" >&2; exit 1; }
set +e
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/revoke_call.out" 2>&1 <<SQL &
set search_path=public,extensions;
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
set role authenticated;
select public.project_source_revoke('$PROJECT'::uuid,'$SOURCE2'::uuid);
SQL
REVOKE_PID=$!
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/revoke_publish.out" 2>&1 <<SQL &
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',false);
set role anon;
select public.project_context_publish_manifest('$PROJECT'::uuid, '$SOURCE2'::uuid, '$CRED2', '$MANIFEST_A'::jsonb, 1::bigint, '2026-12-07T00:00:01Z'::timestamptz)::text;
SQL
PUB_PID=$!
wait "$REVOKE_LOCK_PID"; LOCK_STATUS=$?
wait "$REVOKE_PID"; REVOKE_STATUS=$?
wait "$PUB_PID"; PUB_STATUS=$?
set -e
echo "revoke_status=$REVOKE_STATUS publish_status=$PUB_STATUS lock_holder_status=$LOCK_STATUS"
[ "$LOCK_STATUS" -eq 0 ] || { echo "lock holder failed" >&2; tail -40 "$TMP_DIR/revoke_lock.out" >&2; exit 1; }
REVOKED_AT=$(run_sql "select revoked_at is not null from public.project_sources where id='$SOURCE2'::uuid;")
assert_eq "source revoked" "$REVOKED_AT" "t"
set +e
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/revoke_publish_after.out" 2>&1 <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',false);
set role anon;
select public.project_context_publish_manifest('$PROJECT'::uuid, '$SOURCE2'::uuid, '$CRED2', '$MANIFEST_A'::jsonb, 2::bigint, '2026-12-07T00:00:02Z'::timestamptz)::text;
SQL
AFTER_STATUS=$?
set -e
[ "$AFTER_STATUS" -ne 0 ] || { echo "publish after revoke should fail" >&2; cat "$TMP_DIR/revoke_publish_after.out" >&2; exit 1; }
grep -q "invalid project source credential" "$TMP_DIR/revoke_publish_after.out" || { echo "expected credential error after revoke" >&2; tail -20 "$TMP_DIR/revoke_publish_after.out" >&2; exit 1; }
echo "revoke_race_coherent=ok"

echo "== race: quota boundary =="
PROJECTQ=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select project_id from public.project_create('Quota','full-project-v1');" | tail -n 1)
CODEQ=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECTQ'::uuid,'full-project-v1')->>'code';" | tail -n 1)
PAYLOADQ=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_exchange('$PROJECTQ'::uuid,'$CODEQ','full-project-v1')::text;" | tail -n 1)
SOURCEQ=$(python3 - "$PAYLOADQ" <<'PY2'
import json,sys
print(json.loads(sys.argv[1])['source_id'])
PY2
)
CREDQ=$(python3 - "$PAYLOADQ" <<'PY2'
import json,sys
print(json.loads(sys.argv[1])['credential'])
PY2
)
run_sql "insert into public.project_context_revisions (project_id, source_id, revision_digest, root_kind, head_commit, worktree_state, policy_version, manifest, file_count, admitted_count, omission_count, total_bytes, client_recorded_at, client_sequence, received_at) select '$PROJECTQ'::uuid, '$SOURCEQ'::uuid, 'sha256:' || md5(g::text) || md5((g+1000)::text), 'git-checkout', null, 'unknown', 'project-context-manifest-v1', '{\"files\":[],\"head_commit\":null,\"omissions\":[],\"policy_version\":\"project-context-manifest-v1\",\"root_kind\":\"git-checkout\",\"schema_version\":1,\"worktree_state\":\"unknown\"}'::jsonb, 0,0,0,0,'2026-12-07T00:00:00Z'::timestamptz, g, now() from generate_series(1,199) g;" >/dev/null
docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms -c application_name=quota_lock" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/quota_lock.out" 2>&1 <<SQL &
begin;
select * from public.projects where id='$PROJECTQ'::uuid for update;
select pg_sleep(2);
commit;
SQL
QUOTA_LOCK_PID=$!
for _ in $(seq 1 40); do
  QLOCKED=$(run_sql "select count(*) from pg_locks l join pg_stat_activity a on a.pid=l.pid where a.datname='$DB' and l.relation='public.projects'::regclass and l.granted and l.mode in ('RowShareLock','ExclusiveLock','AccessExclusiveLock') and a.pid <> pg_backend_pid();" | tail -n 1 || echo 0)
  [ "$QLOCKED" = "1" ] && break
  sleep 0.1
done
[ "$QLOCKED" = "1" ] || { echo "quota race lock not observed" >&2; tail -40 "$TMP_DIR/quota_lock.out" >&2; exit 1; }
(
  timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
    psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/quota_a.out" 2>&1 <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',false);
set role anon;
select public.project_context_publish_manifest('$PROJECTQ'::uuid, '$SOURCEQ'::uuid, '$CREDQ', '$MANIFEST_A'::jsonb, 200::bigint, '2026-12-07T00:00:01Z'::timestamptz)::text;
SQL
) & Q1=$!
(
  timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
    psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/quota_b.out" 2>&1 <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',false);
set role anon;
select public.project_context_publish_manifest('$PROJECTQ'::uuid, '$SOURCEQ'::uuid, '$CREDQ', '$MANIFEST_A'::jsonb, 201::bigint, '2026-12-07T00:00:01Z'::timestamptz)::text;
SQL
) & Q2=$!
set +e; wait "$QUOTA_LOCK_PID"; QLOCK_STATUS=$?; wait "$Q1"; QS1=$?; wait "$Q2"; QS2=$?; set -e
echo "quota_lock_holder_status=$QLOCK_STATUS quota_wait_a=$QS1 quota_wait_b=$QS2"
[ "$QLOCK_STATUS" -eq 0 ] || { echo "quota lock holder failed" >&2; tail -40 "$TMP_DIR/quota_lock.out" >&2; exit 1; }
QUOTA_OKS=$( (grep -h '"status": "inventory_ready"' "$TMP_DIR"/quota_a.out "$TMP_DIR"/quota_b.out || true) | wc -l | tr -d ' ' )
QUOTA_ERRS=$( (grep -h "manifest quota exceeded" "$TMP_DIR"/quota_a.out "$TMP_DIR"/quota_b.out || true) | wc -l | tr -d ' ' )
QUOTA_ERRORS_TOTAL=$( (grep -hE "^ERROR:" "$TMP_DIR"/quota_a.out "$TMP_DIR"/quota_b.out || true) | wc -l | tr -d ' ' )
echo "quota_oks=$QUOTA_OKS quota_exceeded=$QUOTA_ERRS quota_errors=$QUOTA_ERRORS_TOTAL"
assert_eq "quota race ok count" "$QUOTA_OKS" "1"
assert_eq "quota race exceeded count" "$QUOTA_ERRS" "1"
assert_eq "quota race total errors" "$QUOTA_ERRORS_TOTAL" "1"
QUOTA_ROWS=$(run_sql "select count(*) from public.project_context_revisions where source_id='$SOURCEQ'::uuid;")
assert_eq "quota race row count" "$QUOTA_ROWS" "200"

echo "== passed =="
