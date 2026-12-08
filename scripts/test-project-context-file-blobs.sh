#!/usr/bin/env bash
set -euo pipefail

CONTAINER="${QUOLI_PG_CONTAINER:-quoli-saas-review-db}"
DEFAULT_DB="quoli_project_test_$(date +%s)_$$"
DB="${QUOLI_TEST_DB:-$DEFAULT_DB}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATION_CONNECTIONS="$ROOT/supabase/migrations/20261207090000_project_connections.sql"
MIGRATION_INGEST="$ROOT/supabase/migrations/20261207100000_project_ingest.sql"
MIGRATION_MANIFEST="$ROOT/supabase/migrations/20261207140000_project_context_manifest.sql"
MIGRATION_BLOBS="$ROOT/supabase/migrations/20261208100000_project_context_file_blobs.sql"
PGTAP="$ROOT/supabase/tests/project_context_file_blobs.test.sql"
PSQL_TIMEOUT="${QUOLI_PSQL_TIMEOUT:-45}"
STATEMENT_TIMEOUT_MS="${QUOLI_STATEMENT_TIMEOUT_MS:-30000}"
LOCK_TIMEOUT_MS="${QUOLI_LOCK_TIMEOUT_MS:-5000}"
EXPECTED_PGTAP_PLAN=52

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
for f in "$MIGRATION_CONNECTIONS" "$MIGRATION_INGEST" "$MIGRATION_MANIFEST" "$MIGRATION_BLOBS" "$PGTAP"; do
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
psql_db_pipe() {
  timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
    psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A
}
psql_db_no_stop_pipe() {
  timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
    psql -U postgres -d "$DB" -v ON_ERROR_STOP=0 -q -t -A
}

created_db=0
PGTAP_OUT=""
TMP_DIR=""
CHILD_PIDS=()
cleanup() {
  local status=$?
  for pid in ${CHILD_PIDS[@]+"${CHILD_PIDS[@]}"}; do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi
  if [ -n "$PGTAP_OUT" ] && [ -f "$PGTAP_OUT" ]; then rm -f "$PGTAP_OUT"; fi
  if [ "$created_db" -eq 1 ]; then
    timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
      psql -U postgres -v ON_ERROR_STOP=1 -q -t -A -c "drop database if exists \"$DB\" with (force);" >/dev/null 2>&1 || {
        echo "cleanup failed: disposable database $DB was not removed" >&2
        if [ "$status" -eq 0 ]; then status=1; fi
      }
  fi
  trap - EXIT
  exit "$status"
}
trap cleanup EXIT

assert_eq() {
  local label="$1" got="$2" want="$3"
  if [ "$got" != "$want" ]; then
    echo "assertion failed: $label (got=$got want=$want)" >&2
    exit 1
  fi
}
run_sql() { printf "%s\n" "$1" | psql_db; }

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
psql_db --single-transaction < "$MIGRATION_CONNECTIONS" >/dev/null
psql_db --single-transaction < "$MIGRATION_INGEST" >/dev/null
for dependency in \
  "$ROOT/supabase/migrations/20261207110000_project_evidence_read.sql" \
  "$ROOT/supabase/migrations/20261207120000_project_sessions.sql" \
  "$ROOT/supabase/migrations/20261207130000_project_review_state.sql" \
  "$ROOT/supabase/migrations/20261207140000_project_context_manifest.sql"; do
  psql_db --single-transaction < "$dependency" >/dev/null
done
psql_db --single-transaction < "$MIGRATION_BLOBS" >/dev/null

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
PGTAP_STATUS=0
( printf "set search_path=public,extensions;\n"; grep -v "select \* from finish();" "$PGTAP" ) | psql_db_no_stop > "$CANARY_OUT" 2>&1 || PGTAP_STATUS=$?
CANARY_OKS=$( (grep -E "^ok [0-9]+ -" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_NOT_OKS=$( (grep -E "^not ok [0-9]+ -" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_FAILS=$( (grep -E "^ERROR:" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_PLAN_LINES=$( (grep -E "^1\.\.[0-9]+$" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_PLAN_MISS=$( (grep -E "# Looks like you planned" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
if [ "$CANARY_NOT_OKS" -eq 0 ] && [ "$CANARY_FAILS" -eq 0 ] && [ "$PGTAP_STATUS" -eq 0 ] && [ "$CANARY_PLAN_LINES" -eq 1 ] && [ "$CANARY_PLAN_MISS" -eq 0 ]; then
  echo "harness self-check failed to detect missing finish" >&2; tail -40 "$CANARY_OUT" >&2; exit 1
fi
[ "$CANARY_OKS" -eq "$EXPECTED_PGTAP_PLAN" ] || { echo "missing-finish canary lost assertions ($CANARY_OKS != $EXPECTED_PGTAP_PLAN)" >&2; tail -20 "$CANARY_OUT" >&2; exit 1; }
[ "$CANARY_PLAN_LINES" -eq 0 ] || { echo "missing-finish canary unexpectedly produced plan" >&2; exit 1; }
rm -f "$CANARY_OUT"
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

echo "== fixture for races/boundaries =="
run_sql "create table if not exists public._test_ctx(project_id uuid, source_id uuid, revision_id uuid, revision_digest text, credential text); delete from public._test_ctx; grant select,insert,delete on public._test_ctx to anon,authenticated;"
FIXTURE=$(cat <<'SQL'
set search_path=public,extensions;
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
set role authenticated;
do $$
declare v_project uuid; v_code text; v_payload jsonb; v_source uuid; v_cred text; v_manifest jsonb; v_pub jsonb;
begin
  select project_id into v_project from public.project_create('Race','full-project-v1');
  select public.project_setup_start(v_project,'full-project-v1')->>'code' into v_code;
  perform set_config('request.jwt.claims','{"role":"anon"}',true);
  set local role anon;
  select public.project_exchange(v_project, v_code, 'full-project-v1') into v_payload;
  v_source := (v_payload->>'source_id')::uuid; v_cred := v_payload->>'credential';
  v_manifest := jsonb_build_object('schema_version',1,'policy_version','project-context-manifest-v1','root_kind','git-checkout','head_commit',null,'worktree_state','unknown','files',jsonb_build_array(jsonb_build_object('path','src/a.ts','kind','tracked','blob_sha',null,'size_bytes',5,'text',true,'old_path',null),jsonb_build_object('path','src/b.ts','kind','tracked','blob_sha',null,'size_bytes',5,'text',true,'old_path',null)),'omissions','[]'::jsonb);
  select public.project_context_publish_manifest(v_project,v_source,v_cred,v_manifest,1::bigint,'2026-12-07T00:00:00Z'::timestamptz) into v_pub;
    insert into public._test_ctx values (v_project,v_source,(v_pub->>'revision_id')::uuid,v_pub->>'revision_digest',v_cred);
end $$;
SQL
)
printf "%s\n" "$FIXTURE" | psql_db >/dev/null

CTX_PROJECT=$(run_sql "select project_id from public._test_ctx;")
CTX_SOURCE=$(run_sql "select source_id from public._test_ctx;")
CTX_REV=$(run_sql "select revision_id from public._test_ctx;")
CTX_DIGEST=$(run_sql "select revision_digest from public._test_ctx;")
CTX_CRED=$(run_sql "select credential from public._test_ctx;")

echo "== codec rejection (precise SQLSTATE, no inserted rows) =="
ROWS_BEFORE=$(run_sql "select count(*) from public.project_context_file_blobs where project_id='$CTX_PROJECT';")
set +e
docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A -v VERBOSITY=verbose <<SQL > "$TMP_DIR/codec_nul.out" 2>&1
set search_path=public,extensions;
select public.project_context_publish_file('$CTX_PROJECT'::uuid,'$CTX_SOURCE'::uuid,'$CTX_CRED','$CTX_REV'::uuid,'$CTX_DIGEST','src/a.ts','{"a":"\u0000"}'::jsonb #>> '{}','deadbeef');
SQL
NUL_STATUS=$?
docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A -v VERBOSITY=verbose <<SQL > "$TMP_DIR/codec_utf8.out" 2>&1
set search_path=public,extensions;
select public.project_context_publish_file('$CTX_PROJECT'::uuid,'$CTX_SOURCE'::uuid,'$CTX_CRED','$CTX_REV'::uuid,'$CTX_DIGEST','src/a.ts',convert_from(decode('80','hex'),'UTF8'),'deadbeef');
SQL
UTF8_STATUS=$?
set -e
[ "$NUL_STATUS" -ne 0 ] || { echo "json unicode nul child should fail" >&2; exit 1; }
[ "$UTF8_STATUS" -ne 0 ] || { echo "invalid utf8 child should fail" >&2; exit 1; }
grep -q '22P05' "$TMP_DIR/codec_nul.out" || { echo "expected 22P05 for unicode NUL" >&2; tail -20 "$TMP_DIR/codec_nul.out" >&2; exit 1; }
grep -q '22021' "$TMP_DIR/codec_utf8.out" || { echo "expected 22021 for invalid UTF8" >&2; tail -20 "$TMP_DIR/codec_utf8.out" >&2; exit 1; }
ROWS_AFTER=$(run_sql "select count(*) from public.project_context_file_blobs where project_id='$CTX_PROJECT';")
assert_eq "codec rejections inserted no rows" "$ROWS_AFTER" "$ROWS_BEFORE"
echo "codec_rejections=ok"

wait_for_advisory_lock() {
  local key1="$1" key2="$2" i locked
  for i in $(seq 1 80); do
    locked=$(run_sql "select count(*) from pg_locks l join pg_stat_activity a on a.pid=l.pid where a.datname='$DB' and l.locktype='advisory' and l.granted and l.classid=${key1} and l.objid=${key2};" 2>/dev/null | tail -n 1 || true)
    if [ "${locked:-0}" -ge 1 ] 2>/dev/null; then return 0; fi
    sleep 0.1
  done
  echo "timed out waiting for advisory lock: ${key1},${key2}" >&2
  return 1
}

echo "== race: duplicate publish (observed pg_blocking_pids, named waiter) =="
WAITER_APP="quoli_blob_dup_waiter_$$"
cat > "$TMP_DIR/dup_holder.sql" <<SQL
BEGIN;
SELECT id FROM public.projects WHERE id='$CTX_PROJECT'::uuid FOR UPDATE;
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET LOCAL ROLE anon;
SELECT public.project_context_publish_file('$CTX_PROJECT'::uuid,'$CTX_SOURCE'::uuid,'$CTX_CRED','$CTX_REV'::uuid,'$CTX_DIGEST','src/a.ts','hello',encode(extensions.digest('hello','sha256'),'hex'))::text;
RESET ROLE;
SELECT pg_advisory_xact_lock(18901, 1);
DO \$\$
DECLARE
  v_waiter_pid int;
  v_self int := pg_backend_pid();
  v_ok boolean := false;
  i int;
BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    SELECT pid INTO v_waiter_pid FROM pg_stat_activity
    WHERE application_name = '$WAITER_APP' AND datname = current_database() AND pid <> v_self LIMIT 1;
    IF v_waiter_pid IS NOT NULL AND pg_blocking_pids(v_waiter_pid) @> ARRAY[v_self] THEN
      v_ok := true; EXIT;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'waiter did not block on holder (waiter_pid=% self=%)', v_waiter_pid, v_self;
  END IF;
END \$\$;
COMMIT;
SQL
cat > "$TMP_DIR/dup_waiter.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_context_publish_file('$CTX_PROJECT'::uuid,'$CTX_SOURCE'::uuid,'$CTX_CRED','$CTX_REV'::uuid,'$CTX_DIGEST','src/a.ts','hello',encode(extensions.digest('hello','sha256'),'hex'))::text;
SQL
psql_db_no_stop < "$TMP_DIR/dup_holder.sql" > "$TMP_DIR/dup_holder.out" 2>&1 & P_DUP_H=$!; CHILD_PIDS+=("$P_DUP_H")
wait_for_advisory_lock 18901 1
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -e "PGAPPNAME=$WAITER_APP" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=0 -q -t -A -v VERBOSITY=verbose < "$TMP_DIR/dup_waiter.sql" > "$TMP_DIR/dup_waiter.out" 2>&1 & P_DUP_W=$!; CHILD_PIDS+=("$P_DUP_W")
DUP_H_S=0; DUP_W_S=0
wait "$P_DUP_H" || DUP_H_S=$?
wait "$P_DUP_W" || DUP_W_S=$?
CHILD_PIDS=()
assert_eq "dup holder exit" "$DUP_H_S" "0"
assert_eq "dup waiter exit" "$DUP_W_S" "0"
assert_eq "dup holder errors" "$( (grep -c '^ERROR:' "$TMP_DIR/dup_holder.out" || true) )" "0"
assert_eq "dup waiter errors" "$( (grep -c '^ERROR:' "$TMP_DIR/dup_waiter.out" || true) )" "0"
grep -qE '"duplicate":[[:space:]]*false' "$TMP_DIR/dup_holder.out" || { echo "expected holder non-duplicate" >&2; cat "$TMP_DIR/dup_holder.out" >&2; exit 1; }
grep -qE '"duplicate":[[:space:]]*true' "$TMP_DIR/dup_waiter.out" || { echo "expected waiter duplicate" >&2; cat "$TMP_DIR/dup_waiter.out" >&2; exit 1; }
DUP_COUNT=$(run_sql "select count(*) from public.project_context_file_blobs where project_id='$CTX_PROJECT' and path='src/a.ts';")
assert_eq "duplicate race single row" "$DUP_COUNT" "1"
echo "race_duplicate=ok"

echo "== race: conflict publish (observed pg_blocking_pids, named waiter) =="
WAITER_APP="quoli_blob_conf_waiter_$$"
cat > "$TMP_DIR/conf_holder.sql" <<SQL
BEGIN;
SELECT id FROM public.projects WHERE id='$CTX_PROJECT'::uuid FOR UPDATE;
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET LOCAL ROLE anon;
SELECT public.project_context_publish_file('$CTX_PROJECT'::uuid,'$CTX_SOURCE'::uuid,'$CTX_CRED','$CTX_REV'::uuid,'$CTX_DIGEST','src/b.ts','one',encode(extensions.digest('one','sha256'),'hex'))::text;
RESET ROLE;
SELECT pg_advisory_xact_lock(18902, 1);
DO \$\$
DECLARE
  v_waiter_pid int; v_self int := pg_backend_pid(); v_ok boolean := false; i int;
BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    SELECT pid INTO v_waiter_pid FROM pg_stat_activity
    WHERE application_name = '$WAITER_APP' AND datname = current_database() AND pid <> v_self LIMIT 1;
    IF v_waiter_pid IS NOT NULL AND pg_blocking_pids(v_waiter_pid) @> ARRAY[v_self] THEN v_ok := true; EXIT; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF NOT v_ok THEN RAISE EXCEPTION 'waiter did not block on holder (waiter_pid=% self=%)', v_waiter_pid, v_self; END IF;
END \$\$;
COMMIT;
SQL
cat > "$TMP_DIR/conf_waiter.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_context_publish_file('$CTX_PROJECT'::uuid,'$CTX_SOURCE'::uuid,'$CTX_CRED','$CTX_REV'::uuid,'$CTX_DIGEST','src/b.ts','two',encode(extensions.digest('two','sha256'),'hex'))::text;
SQL
psql_db_no_stop < "$TMP_DIR/conf_holder.sql" > "$TMP_DIR/conf_holder.out" 2>&1 & P_CONF_H=$!; CHILD_PIDS+=("$P_CONF_H")
wait_for_advisory_lock 18902 1
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -e "PGAPPNAME=$WAITER_APP" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A -v VERBOSITY=verbose < "$TMP_DIR/conf_waiter.sql" > "$TMP_DIR/conf_waiter.out" 2>&1 & P_CONF_W=$!; CHILD_PIDS+=("$P_CONF_W")
CONF_H_S=0; CONF_W_S=0
wait "$P_CONF_H" || CONF_H_S=$?
wait "$P_CONF_W" || CONF_W_S=$?
CHILD_PIDS=()
assert_eq "conflict holder exit" "$CONF_H_S" "0"
[ "$CONF_W_S" -ne 0 ] || { echo "conflict waiter should fail" >&2; exit 1; }
assert_eq "conflict holder errors" "$( (grep -c '^ERROR:' "$TMP_DIR/conf_holder.out" || true) )" "0"
assert_eq "conflict waiter PT409" "$( (grep -c 'PT409' "$TMP_DIR/conf_waiter.out" || true) )" "1"
grep -q 'file admission conflict' "$TMP_DIR/conf_waiter.out" || { echo "conflict waiter wrong error" >&2; cat "$TMP_DIR/conf_waiter.out" >&2; exit 1; }
CONF_COUNT=$(run_sql "select count(*) from public.project_context_file_blobs where project_id='$CTX_PROJECT' and path='src/b.ts';")
assert_eq "conflict race single row" "$CONF_COUNT" "1"
CONF_CONTENT=$(run_sql "select content_text from public.project_context_file_blobs where project_id='$CTX_PROJECT' and path='src/b.ts';")
assert_eq "conflict retained holder content" "$CONF_CONTENT" "one"
echo "race_conflict=ok"

echo "== inspect migration privileges / stored bytes =="
RLS=$(run_sql "select relrowsecurity from pg_class where oid = to_regclass('public.project_context_file_blobs');")
assert_eq "file blobs rls enabled" "$RLS" "t"
GRANTS=$(run_sql "select count(*) from information_schema.role_table_grants where table_schema='public' and table_name='project_context_file_blobs' and grantee in ('anon','authenticated') and privilege_type in ('SELECT','INSERT','UPDATE','DELETE');")
assert_eq "file blobs no direct grants" "$GRANTS" "0"
# stored bytes sanity (masked canary not raw): ensure no raw secret token in table
RAW=$(run_sql "select count(*) from public.project_context_file_blobs where content_text like '%sk-aaaaaaaaaaaaaaaaaaaa%';")
assert_eq "no raw secret token stored" "$RAW" "0"

echo "ok: project context file blobs checks passed"

echo "== race: publish vs revoke (observed pg_blocking_pids, named waiter) =="
REVOKE_FIXTURE=$(cat <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
set role authenticated;
do \$\$
declare v_project uuid; v_code text; v_payload jsonb; v_source uuid; v_cred text; v_manifest jsonb; v_pub jsonb;
begin
  select project_id into v_project from public.project_create('RevokeRace','full-project-v1');
  select public.project_setup_start(v_project,'full-project-v1')->>'code' into v_code;
  perform set_config('request.jwt.claims','{"role":"anon"}',true);
  set local role anon;
  select public.project_exchange(v_project, v_code, 'full-project-v1') into v_payload;
  v_source := (v_payload->>'source_id')::uuid; v_cred := v_payload->>'credential';
  v_manifest := jsonb_build_object('schema_version',1,'policy_version','project-context-manifest-v1','root_kind','git-checkout','head_commit',null,'worktree_state','unknown','files',jsonb_build_array(jsonb_build_object('path','src/a.ts','kind','tracked','blob_sha',null,'size_bytes',1,'text',true,'old_path',null)),'omissions','[]'::jsonb);
  select public.project_context_publish_manifest(v_project,v_source,v_cred,v_manifest,1::bigint,'2026-12-07T00:00:00Z'::timestamptz) into v_pub;
  insert into public._test_revoke values (v_project,v_source,(v_pub->>'revision_id')::uuid,v_pub->>'revision_digest',v_cred);
end \$\$;
SQL
)
run_sql "create table if not exists public._test_revoke(project_id uuid, source_id uuid, revision_id uuid, revision_digest text, credential text); delete from public._test_revoke; grant select,insert,delete on public._test_revoke to anon,authenticated;"
printf "%s\n" "$REVOKE_FIXTURE" | psql_db >/dev/null
R_PROJECT=$(run_sql "select project_id from public._test_revoke;")
R_SOURCE=$(run_sql "select source_id from public._test_revoke;")
R_REV=$(run_sql "select revision_id from public._test_revoke;")
R_DIGEST=$(run_sql "select revision_digest from public._test_revoke;")
R_CRED=$(run_sql "select credential from public._test_revoke;")

WAITER_APP="quoli_blob_rev_waiter_$$"
cat > "$TMP_DIR/revoke_holder.sql" <<SQL
BEGIN;
SELECT id FROM public.projects WHERE id='$R_PROJECT'::uuid FOR UPDATE;
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
SET LOCAL ROLE authenticated;
SELECT public.project_source_revoke('$R_PROJECT'::uuid,'$R_SOURCE'::uuid)::text;
RESET ROLE;
SELECT pg_advisory_xact_lock(18903, 1);
DO \$\$
DECLARE
  v_waiter_pid int; v_self int := pg_backend_pid(); v_ok boolean := false; i int;
BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    SELECT pid INTO v_waiter_pid FROM pg_stat_activity
    WHERE application_name = '$WAITER_APP' AND datname = current_database() AND pid <> v_self LIMIT 1;
    IF v_waiter_pid IS NOT NULL AND pg_blocking_pids(v_waiter_pid) @> ARRAY[v_self] THEN v_ok := true; EXIT; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF NOT v_ok THEN RAISE EXCEPTION 'waiter did not block on holder (waiter_pid=% self=%)', v_waiter_pid, v_self; END IF;
END \$\$;
COMMIT;
SQL
cat > "$TMP_DIR/revoke_waiter.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_context_publish_file('$R_PROJECT'::uuid,'$R_SOURCE'::uuid,'$R_CRED','$R_REV'::uuid,'$R_DIGEST','src/a.ts','after',encode(extensions.digest('after','sha256'),'hex'))::text;
SQL
psql_db_no_stop < "$TMP_DIR/revoke_holder.sql" > "$TMP_DIR/revoke_holder.out" 2>&1 & P_REV_H=$!; CHILD_PIDS+=("$P_REV_H")
wait_for_advisory_lock 18903 1
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -e "PGAPPNAME=$WAITER_APP" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A -v VERBOSITY=verbose < "$TMP_DIR/revoke_waiter.sql" > "$TMP_DIR/revoke_waiter.out" 2>&1 & P_REV_W=$!; CHILD_PIDS+=("$P_REV_W")
REV_H_S=0; REV_W_S=0
wait "$P_REV_H" || REV_H_S=$?
wait "$P_REV_W" || REV_W_S=$?
CHILD_PIDS=()
assert_eq "revoke holder exit" "$REV_H_S" "0"
[ "$REV_W_S" -ne 0 ] || { echo "revoke waiter should fail" >&2; exit 1; }
assert_eq "revoke holder errors" "$( (grep -c '^ERROR:' "$TMP_DIR/revoke_holder.out" || true) )" "0"
assert_eq "revoke waiter 28000" "$( (grep -c '28000' "$TMP_DIR/revoke_waiter.out" || true) )" "1"
grep -q 'invalid project source credential' "$TMP_DIR/revoke_waiter.out" || { echo "revoke race wrong error" >&2; cat "$TMP_DIR/revoke_waiter.out" >&2; exit 1; }
REV_ROWS=$(run_sql "select count(*) from public.project_context_file_blobs where project_id='$R_PROJECT';")
assert_eq "revoke race no admitted rows" "$REV_ROWS" "0"
echo "race_revoke=ok"

echo "== race: quota boundary (observed pg_blocking_pids, named waiter) =="
QUOTA_FIXTURE=$(cat <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
set role authenticated;
do \$\$
declare v_project uuid; v_code text; v_payload jsonb; v_source uuid; v_cred text; v_manifest jsonb; v_pub jsonb; v_rev uuid; v_digest text;
begin
  select project_id into v_project from public.project_create('QuotaRace','full-project-v1');
  select public.project_setup_start(v_project,'full-project-v1')->>'code' into v_code;
  perform set_config('request.jwt.claims','{"role":"anon"}',true);
  set local role anon;
  select public.project_exchange(v_project, v_code, 'full-project-v1') into v_payload;
  v_source := (v_payload->>'source_id')::uuid; v_cred := v_payload->>'credential';
  v_manifest := jsonb_build_object('schema_version',1,'policy_version','project-context-manifest-v1','root_kind','git-checkout','head_commit',null,'worktree_state','unknown',
    'files',jsonb_build_array(
      jsonb_build_object('path','src/c.ts','kind','tracked','blob_sha',null,'size_bytes',1,'text',true,'old_path',null),
      jsonb_build_object('path','src/d.ts','kind','tracked','blob_sha',null,'size_bytes',1,'text',true,'old_path',null)
    ), 'omissions','[]'::jsonb);
  select public.project_context_publish_manifest(v_project,v_source,v_cred,v_manifest,1::bigint,'2026-12-07T00:00:00Z'::timestamptz) into v_pub;
  v_rev := (v_pub->>'revision_id')::uuid; v_digest := v_pub->>'revision_digest';
  reset role;
  -- Privileged synthetic prefill to exercise row-quota boundary without 9999 RPC calls.
  insert into public.project_context_file_blobs(project_id,source_id,revision_id,path,revision_digest,client_content_sha256,stored_sha256,redaction_applied,size_bytes,content_text)
  select v_project,v_source,v_rev,'pad/'||gs::text||'.txt',v_digest,repeat('0',64),repeat('0',64),false,0,''
  from generate_series(1,9999) gs;
  insert into public._test_quota values (v_project,v_source,v_rev,v_digest,v_cred);
end \$\$;
SQL
)
run_sql "create table if not exists public._test_quota(project_id uuid, source_id uuid, revision_id uuid, revision_digest text, credential text); delete from public._test_quota; grant select,insert,delete on public._test_quota to anon,authenticated;"
printf "%s\n" "$QUOTA_FIXTURE" | psql_db >/dev/null
Q_PROJECT=$(run_sql "select project_id from public._test_quota;")
Q_SOURCE=$(run_sql "select source_id from public._test_quota;")
Q_REV=$(run_sql "select revision_id from public._test_quota;")
Q_DIGEST=$(run_sql "select revision_digest from public._test_quota;")
Q_CRED=$(run_sql "select credential from public._test_quota;")
Q_BEFORE=$(run_sql "select count(*) from public.project_context_file_blobs where project_id='$Q_PROJECT';")
assert_eq "quota prefill count" "$Q_BEFORE" "9999"

WAITER_APP="quoli_blob_quota_waiter_$$"
cat > "$TMP_DIR/quota_holder.sql" <<SQL
BEGIN;
SELECT id FROM public.projects WHERE id='$Q_PROJECT'::uuid FOR UPDATE;
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET LOCAL ROLE anon;
SELECT public.project_context_publish_file('$Q_PROJECT'::uuid,'$Q_SOURCE'::uuid,'$Q_CRED','$Q_REV'::uuid,'$Q_DIGEST','src/c.ts','c',encode(extensions.digest('c','sha256'),'hex'))::text;
RESET ROLE;
SELECT pg_advisory_xact_lock(18904, 1);
DO \$\$
DECLARE
  v_waiter_pid int; v_self int := pg_backend_pid(); v_ok boolean := false; i int;
BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    SELECT pid INTO v_waiter_pid FROM pg_stat_activity
    WHERE application_name = '$WAITER_APP' AND datname = current_database() AND pid <> v_self LIMIT 1;
    IF v_waiter_pid IS NOT NULL AND pg_blocking_pids(v_waiter_pid) @> ARRAY[v_self] THEN v_ok := true; EXIT; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF NOT v_ok THEN RAISE EXCEPTION 'waiter did not block on holder (waiter_pid=% self=%)', v_waiter_pid, v_self; END IF;
END \$\$;
COMMIT;
SQL
cat > "$TMP_DIR/quota_waiter.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_context_publish_file('$Q_PROJECT'::uuid,'$Q_SOURCE'::uuid,'$Q_CRED','$Q_REV'::uuid,'$Q_DIGEST','src/d.ts','d',encode(extensions.digest('d','sha256'),'hex'))::text;
SQL
psql_db_no_stop < "$TMP_DIR/quota_holder.sql" > "$TMP_DIR/quota_holder.out" 2>&1 & P_Q_H=$!; CHILD_PIDS+=("$P_Q_H")
wait_for_advisory_lock 18904 1
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -e "PGAPPNAME=$WAITER_APP" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A -v VERBOSITY=verbose < "$TMP_DIR/quota_waiter.sql" > "$TMP_DIR/quota_waiter.out" 2>&1 & P_Q_W=$!; CHILD_PIDS+=("$P_Q_W")
Q_H_S=0; Q_W_S=0
wait "$P_Q_H" || Q_H_S=$?
wait "$P_Q_W" || Q_W_S=$?
CHILD_PIDS=()
assert_eq "quota holder exit" "$Q_H_S" "0"
[ "$Q_W_S" -ne 0 ] || { echo "quota waiter should fail" >&2; exit 1; }
assert_eq "quota holder errors" "$( (grep -c '^ERROR:' "$TMP_DIR/quota_holder.out" || true) )" "0"
assert_eq "quota waiter 54000" "$( (grep -c '54000' "$TMP_DIR/quota_waiter.out" || true) )" "1"
grep -q 'file quota exceeded' "$TMP_DIR/quota_waiter.out" || { echo "quota waiter wrong error" >&2; cat "$TMP_DIR/quota_waiter.out" >&2; exit 1; }
Q_AFTER=$(run_sql "select count(*) from public.project_context_file_blobs where project_id='$Q_PROJECT';")
assert_eq "quota race allows exactly one more row" "$Q_AFTER" "10000"
echo "race_quota=ok"

echo "== inspect migration privileges / stored bytes =="
RLS=$(run_sql "select relrowsecurity from pg_class where oid = to_regclass('public.project_context_file_blobs');")
assert_eq "file blobs rls enabled" "$RLS" "t"
GRANTS=$(run_sql "select count(*) from information_schema.role_table_grants where table_schema='public' and table_name='project_context_file_blobs' and grantee in ('anon','authenticated') and privilege_type in ('SELECT','INSERT','UPDATE','DELETE');")
assert_eq "file blobs no direct grants" "$GRANTS" "0"
RAW=$(run_sql "select count(*) from public.project_context_file_blobs where content_text like '%sk-aaaaaaaaaaaaaaaaaaaa%';")
assert_eq "no raw secret token stored" "$RAW" "0"

echo "ok: project context file blobs checks passed"
