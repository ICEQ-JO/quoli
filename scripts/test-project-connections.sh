#!/usr/bin/env bash
set -euo pipefail

CONTAINER="${QUOLI_PG_CONTAINER:-quoli-saas-review-db}"
DEFAULT_DB="quoli_project_test_$(date +%s)_$$"
DB="${QUOLI_TEST_DB:-$DEFAULT_DB}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261207090000_project_connections.sql"
PGTAP="$ROOT/supabase/tests/project_connections.test.sql"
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
[ -f "$MIGRATION" ] || { echo "missing migration: $MIGRATION" >&2; exit 1; }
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

echo "== apply migration =="
psql_db < "$MIGRATION" >/dev/null

echo "== pgTAP =="
PGTAP_OUT="$(mktemp)"
RACE_DIR="$(mktemp -d)"

( printf "set search_path=public,extensions;\n"; cat "$PGTAP" ) | psql_db > "$PGTAP_OUT" 2>&1
PGTAP_OKS=$( (grep -E "ok [0-9]+ -" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_NOT_OKS=$( (grep -E "not ok [0-9]+ -" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_FAILS=$( (grep -E "^ERROR:" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_BAIL=$( (grep -E "Bail out!" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
PGTAP_PLAN_MISS=$( (grep -E "# Looks like you planned" "$PGTAP_OUT" || true) | wc -l | tr -d ' ' )
echo "pgtap_oks=$PGTAP_OKS not_ok=$PGTAP_NOT_OKS errors=$PGTAP_FAILS bail=$PGTAP_BAIL plan_mismatch=$PGTAP_PLAN_MISS"
[ "$PGTAP_OKS" -eq 43 ] || { echo "expected 43 pgTAP oks" >&2; exit 1; }
[ "$PGTAP_NOT_OKS" -eq 0 ] || { echo "unexpected pgTAP failures" >&2; exit 1; }
[ "$PGTAP_FAILS" -eq 0 ] || { echo "unexpected SQL errors during pgTAP" >&2; exit 1; }
[ "$PGTAP_BAIL" -eq 0 ] || { echo "pgTAP bailed out" >&2; exit 1; }
[ "$PGTAP_PLAN_MISS" -eq 0 ] || { echo "pgTAP plan mismatch" >&2; exit 1; }

run_sql() { printf "%s\n" "$1" | psql_db; }
run_sql "insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a1','a@example.com'),('00000000-0000-0000-0000-0000000000b2','b@example.com') on conflict (id) do nothing;" >/dev/null

assert_eq() {
  local label="$1" got="$2" want="$3"
  if [ "$got" != "$want" ]; then
    echo "assertion failed: $label (got=$got want=$want)" >&2
    exit 1
  fi
}

echo "== race 1: same-code double exchange =="
PROJECT1=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select project_id from public.project_create('Race1','full-project-v1');" | tail -n 1)
CODE1=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECT1'::uuid,'full-project-v1')->>'code';" | tail -n 1)
cat > "$RACE_DIR/r1a.sql" <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',false);
set role anon;
select public.project_exchange('$PROJECT1'::uuid,'$CODE1','full-project-v1')->>'source_id';
SQL
cp "$RACE_DIR/r1a.sql" "$RACE_DIR/r1b.sql"
psql_db_no_stop < "$RACE_DIR/r1a.sql" > "$RACE_DIR/r1a.out" 2>&1 &
P1=$!
psql_db_no_stop < "$RACE_DIR/r1b.sql" > "$RACE_DIR/r1b.out" 2>&1 &
P2=$!
wait "$P1" || true
wait "$P2" || true
R1_SUCCESS=$(( $(grep -cE '^[0-9a-f-]{36}$' "$RACE_DIR/r1a.out" || true) + $(grep -cE '^[0-9a-f-]{36}$' "$RACE_DIR/r1b.out" || true) ))
R1_FAIL=$(( $(grep -c 'setup code is invalid, expired, or was already used' "$RACE_DIR/r1a.out" || true) + $(grep -c 'setup code is invalid, expired, or was already used' "$RACE_DIR/r1b.out" || true) ))
R1_SOURCES=$(run_sql "set search_path=public,extensions; select count(*) from public.project_sources where project_id='$PROJECT1'::uuid;" | tail -n 1)
echo "race1 successes=$R1_SUCCESS expected_failures=$R1_FAIL sources=$R1_SOURCES"
assert_eq "race1 successes" "$R1_SUCCESS" "1"
assert_eq "race1 expected failures" "$R1_FAIL" "1"
assert_eq "race1 source rows" "$R1_SOURCES" "1"

echo "== race 2: concurrent mint near limit =="
PROJECT2=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select project_id from public.project_create('Race2','full-project-v1');" | tail -n 1)
for _ in 1 2; do
  run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECT2'::uuid,'full-project-v1')->>'code';" >/dev/null
done
cat > "$RACE_DIR/r2a.sql" <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
set role authenticated;
select public.project_setup_start('$PROJECT2'::uuid,'full-project-v1')->>'code';
SQL
cp "$RACE_DIR/r2a.sql" "$RACE_DIR/r2b.sql"
psql_db_no_stop < "$RACE_DIR/r2a.sql" > "$RACE_DIR/r2a.out" 2>&1 &
P1=$!
psql_db_no_stop < "$RACE_DIR/r2b.sql" > "$RACE_DIR/r2b.out" 2>&1 &
P2=$!
wait "$P1" || true
wait "$P2" || true
R2_SUCCESS=$(( $(grep -cE '^qc_[0-9a-f]{48}$' "$RACE_DIR/r2a.out" || true) + $(grep -cE '^qc_[0-9a-f]{48}$' "$RACE_DIR/r2b.out" || true) ))
R2_FAIL=$(( $(grep -c 'too many pending setup codes for this project' "$RACE_DIR/r2a.out" || true) + $(grep -c 'too many pending setup codes for this project' "$RACE_DIR/r2b.out" || true) ))
R2_PENDING=$(run_sql "set search_path=public,extensions; select count(*) from public.project_setup_codes where project_id='$PROJECT2'::uuid and expires_at >= now();" | tail -n 1)
echo "race2 successes=$R2_SUCCESS expected_failures=$R2_FAIL pending=$R2_PENDING"
assert_eq "race2 successes" "$R2_SUCCESS" "1"
assert_eq "race2 expected failures" "$R2_FAIL" "1"
assert_eq "race2 pending codes" "$R2_PENDING" "3"

echo "== race 3: different-code exchange near source cap =="
PROJECT3=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select project_id from public.project_create('Race3','full-project-v1');" | tail -n 1)
for _ in $(seq 1 24); do
  CODEI=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECT3'::uuid,'full-project-v1')->>'code';" | tail -n 1)
  run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_exchange('$PROJECT3'::uuid,'$CODEI','full-project-v1')->>'source_id';" >/dev/null
done
R3_PRE=$(run_sql "set search_path=public,extensions; select count(*) from public.project_sources where project_id='$PROJECT3'::uuid and revoked_at is null;" | tail -n 1)
assert_eq "race3 pre-count" "$R3_PRE" "24"
CODEA=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECT3'::uuid,'full-project-v1')->>'code';" | tail -n 1)
CODEB=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECT3'::uuid,'full-project-v1')->>'code';" | tail -n 1)
cat > "$RACE_DIR/r3a.sql" <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',false);
set role anon;
select public.project_exchange('$PROJECT3'::uuid,'$CODEA','full-project-v1')->>'source_id';
SQL
cat > "$RACE_DIR/r3b.sql" <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',false);
set role anon;
select public.project_exchange('$PROJECT3'::uuid,'$CODEB','full-project-v1')->>'source_id';
SQL
psql_db_no_stop < "$RACE_DIR/r3a.sql" > "$RACE_DIR/r3a.out" 2>&1 &
P1=$!
psql_db_no_stop < "$RACE_DIR/r3b.sql" > "$RACE_DIR/r3b.out" 2>&1 &
P2=$!
wait "$P1" || true
wait "$P2" || true
R3_SUCCESS=$(( $(grep -cE '^[0-9a-f-]{36}$' "$RACE_DIR/r3a.out" || true) + $(grep -cE '^[0-9a-f-]{36}$' "$RACE_DIR/r3b.out" || true) ))
R3_FAIL=$(( $(grep -c 'too many connected sources for this project' "$RACE_DIR/r3a.out" || true) + $(grep -c 'too many connected sources for this project' "$RACE_DIR/r3b.out" || true) ))
R3_ACTIVE=$(run_sql "set search_path=public,extensions; select count(*) from public.project_sources where project_id='$PROJECT3'::uuid and revoked_at is null;" | tail -n 1)
echo "race3 successes=$R3_SUCCESS expected_failures=$R3_FAIL active_sources=$R3_ACTIVE"
assert_eq "race3 successes" "$R3_SUCCESS" "1"
assert_eq "race3 expected failures" "$R3_FAIL" "1"
assert_eq "race3 active sources" "$R3_ACTIVE" "25"

echo "ok"
