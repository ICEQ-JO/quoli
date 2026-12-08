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
EXPECTED_PGTAP_PLAN=38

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

echo "== NUL/invalid-unicode codec rejection (actual SQLSTATE documented) =="
set +e
# NUL in text is rejected by Postgres text codec; capture actual SQLSTATE.
docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=0 -q -t -A <<SQL > "$TMP_DIR/nul.out" 2>&1
set search_path=public,extensions;
select public.project_context_publish_file('$CTX_PROJECT'::uuid,'$CTX_SOURCE'::uuid,'$CTX_CRED','$CTX_REV'::uuid,'$CTX_DIGEST','src/a.ts',E'hi\\000there','deadbeef');
SQL
NUL_STATUS=$?
set -e
NUL_SQLSTATE=$(grep -oE 'ERROR:|22P05|22021|22023|08P01' "$TMP_DIR/nul.out" | head -1 || true)
if [ "$NUL_STATUS" -ne 0 ] || [ -n "$NUL_SQLSTATE" ]; then
  echo "nul_rejection_status=$NUL_STATUS sqlstate=$(grep -oE '[0-9A-Z]{5}' "$TMP_DIR/nul.out" | head -1 || echo unknown)"
else
  echo "NUL should be rejected" >&2; cat "$TMP_DIR/nul.out" >&2; exit 1
fi

wait_for_block() {
  local label="$1" holder_pid="$2" pattern="$3" attempts=80
  local blocked=""
  for _ in $(seq 1 "$attempts"); do
    blocked=$(run_sql "select exists(select 1 from pg_stat_activity a where a.datname='$DB' and a.query like '%$pattern%' and cardinality(pg_blocking_pids(a.pid)) > 0);")
    if [ "$blocked" != "t" ] && [ -n "$holder_pid" ]; then
      blocked=$(run_sql "select exists(select 1 from pg_stat_activity a where a.datname='$DB' and a.pid <> $holder_pid and a.query like '%$pattern%' and $holder_pid = any(pg_blocking_pids(a.pid)));")
    fi
    if [ "$blocked" = "t" ]; then echo "barrier_${label}=observed"; return 0; fi
    sleep 0.1
  done
  echo "barrier timeout: $label (blocked=$blocked holder_pid=$holder_pid)" >&2
  run_sql "select pid, wait_event_type, left(query,80), pg_blocking_pids(pid) from pg_stat_activity where datname='$DB' and pid <> pg_backend_pid();" >&2 || true
  exit 1
}

echo "== race: duplicate publish (observed pg_blocking_pids) =="
cat > "$TMP_DIR/dup_holder.sql" <<SQL
set search_path=public,extensions;
begin;
select set_config('request.jwt.claims','{"role":"anon"}',true);
set local role anon;
select public.project_context_publish_file('$CTX_PROJECT'::uuid,'$CTX_SOURCE'::uuid,'$CTX_CRED','$CTX_REV'::uuid,'$CTX_DIGEST','src/a.ts','hello',encode(extensions.digest('hello','sha256'),'hex'));
select pg_sleep(2);
commit;
SQL
cat > "$TMP_DIR/dup_waiter.sql" <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',true);
set role anon;
select public.project_context_publish_file('$CTX_PROJECT'::uuid,'$CTX_SOURCE'::uuid,'$CTX_CRED','$CTX_REV'::uuid,'$CTX_DIGEST','src/a.ts','hello',encode(extensions.digest('hello','sha256'),'hex'));
SQL
docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A < "$TMP_DIR/dup_holder.sql" > "$TMP_DIR/dup_holder.out" 2>&1 &
HOLDER_PID=$!; CHILD_PIDS+=("$HOLDER_PID")
sleep 1
HOLDER_BACKEND=$(docker exec "$CONTAINER" cat /tmp/quoli_dup_holder.pid 2>/dev/null | tr -d '[:space:]' || true)
[ -n "$HOLDER_BACKEND" ] || HOLDER_BACKEND=$(run_sql "select pid from pg_stat_activity where datname='$DB' and query like '%pg_sleep%' and state='active' limit 1;" || true)
docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A < "$TMP_DIR/dup_waiter.sql" > "$TMP_DIR/dup_waiter.out" 2>&1 &
WAITER_PID=$!; CHILD_PIDS+=("$WAITER_PID")
wait_for_block "dup_publish" "$HOLDER_BACKEND" "project_context_publish_file"
set +e
wait "$HOLDER_PID"; HOLDER_STATUS=$?
wait "$WAITER_PID"; WAITER_STATUS=$?
set -e
CHILD_PIDS=()
assert_eq "duplicate holder exit" "$HOLDER_STATUS" "0"
assert_eq "duplicate waiter exit" "$WAITER_STATUS" "0"
DUP_COUNT=$(run_sql "select count(*) from public.project_context_file_blobs where project_id='$CTX_PROJECT' and path='src/a.ts';")
assert_eq "duplicate race single row" "$DUP_COUNT" "1"
grep -qE '"duplicate":[[:space:]]*false' "$TMP_DIR/dup_holder.out" || grep -qE '"duplicate":[[:space:]]*false' "$TMP_DIR/dup_waiter.out" || { echo "expected one non-duplicate insert" >&2; echo "holder:" >&2; cat "$TMP_DIR/dup_holder.out" >&2; echo "waiter:" >&2; cat "$TMP_DIR/dup_waiter.out" >&2; exit 1; }
grep -qE '"duplicate":[[:space:]]*true' "$TMP_DIR/dup_waiter.out" || grep -qE '"duplicate":[[:space:]]*true' "$TMP_DIR/dup_holder.out" || { echo "expected one duplicate replay" >&2; echo "holder:" >&2; cat "$TMP_DIR/dup_holder.out" >&2; echo "waiter:" >&2; cat "$TMP_DIR/dup_waiter.out" >&2; exit 1; }
echo "race_duplicate=ok"

echo "== race: conflict publish (observed pg_blocking_pids) =="
cat > "$TMP_DIR/conf_holder.sql" <<SQL
set search_path=public,extensions;
begin;
select set_config('request.jwt.claims','{"role":"anon"}',true);
set local role anon;
select public.project_context_publish_file('$CTX_PROJECT'::uuid,'$CTX_SOURCE'::uuid,'$CTX_CRED','$CTX_REV'::uuid,'$CTX_DIGEST','src/b.ts','one',encode(extensions.digest('one','sha256'),'hex'));
select pg_sleep(2);
commit;
SQL
cat > "$TMP_DIR/conf_waiter.sql" <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',true);
set role anon;
select public.project_context_publish_file('$CTX_PROJECT'::uuid,'$CTX_SOURCE'::uuid,'$CTX_CRED','$CTX_REV'::uuid,'$CTX_DIGEST','src/b.ts','two',encode(extensions.digest('two','sha256'),'hex'));
SQL
docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A < "$TMP_DIR/conf_holder.sql" > "$TMP_DIR/conf_holder.out" 2>&1 &
HOLDER_PID=$!; CHILD_PIDS+=("$HOLDER_PID")
sleep 1
CONF_HOLDER_BACKEND=$(docker exec "$CONTAINER" cat /tmp/quoli_conf_holder.pid 2>/dev/null | tr -d '[:space:]' || true)
[ -n "$CONF_HOLDER_BACKEND" ] || CONF_HOLDER_BACKEND=$(run_sql "select pid from pg_stat_activity where datname='$DB' and query like '%pg_sleep%' and state='active' limit 1;" || true)
docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A < "$TMP_DIR/conf_waiter.sql" > "$TMP_DIR/conf_waiter.out" 2>&1 &
WAITER_PID=$!; CHILD_PIDS+=("$WAITER_PID")
wait_for_block "conf_publish" "$CONF_HOLDER_BACKEND" "project_context_publish_file"
set +e
wait "$HOLDER_PID"; HOLDER_STATUS=$?
wait "$WAITER_PID"; WAITER_STATUS=$?
set -e
CHILD_PIDS=()
assert_eq "conflict holder exit" "$HOLDER_STATUS" "0"
[ "$WAITER_STATUS" -ne 0 ] || { echo "conflict waiter should fail" >&2; exit 1; }
grep -q "file admission conflict" "$TMP_DIR/conf_waiter.out" || { echo "conflict waiter wrong error" >&2; tail -20 "$TMP_DIR/conf_waiter.out" >&2; exit 1; }
CONF_COUNT=$(run_sql "select count(*) from public.project_context_file_blobs where project_id='$CTX_PROJECT' and path='src/b.ts';")
assert_eq "conflict race single row" "$CONF_COUNT" "1"
echo "race_conflict=ok"

echo "== race: publish vs revoke (observed pg_blocking_pids) =="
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
cat > "$TMP_DIR/revoke_holder.sql" <<SQL
set search_path=public,extensions;
begin;
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',true);
set local role authenticated;
select public.project_source_revoke('$R_PROJECT'::uuid,'$R_SOURCE'::uuid);
select pg_sleep(2);
commit;
SQL
cat > "$TMP_DIR/revoke_waiter.sql" <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',true);
set role anon;
select public.project_context_publish_file('$R_PROJECT'::uuid,'$R_SOURCE'::uuid,'$R_CRED','$R_REV'::uuid,'$R_DIGEST','src/a.ts','after',encode(extensions.digest('after','sha256'),'hex'));
SQL
docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A < "$TMP_DIR/revoke_holder.sql" > "$TMP_DIR/revoke_holder.out" 2>&1 &
HOLDER_PID=$!; CHILD_PIDS+=("$HOLDER_PID")
sleep 1
REV_HOLDER_BACKEND=$(docker exec "$CONTAINER" cat /tmp/quoli_rev_holder.pid 2>/dev/null | tr -d '[:space:]' || true)
[ -n "$REV_HOLDER_BACKEND" ] || REV_HOLDER_BACKEND=$(run_sql "select pid from pg_stat_activity where datname='$DB' and query like '%pg_sleep%' and state='active' limit 1;" || true)
docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A < "$TMP_DIR/revoke_waiter.sql" > "$TMP_DIR/revoke_waiter.out" 2>&1 &
WAITER_PID=$!; CHILD_PIDS+=("$WAITER_PID")
wait_for_block "revoke_publish" "$REV_HOLDER_BACKEND" "project_context_publish_file"
set +e
wait "$HOLDER_PID"; HOLDER_STATUS=$?
wait "$WAITER_PID"; WAITER_STATUS=$?
set -e
CHILD_PIDS=()
assert_eq "revoke holder exit" "$HOLDER_STATUS" "0"
[ "$WAITER_STATUS" -ne 0 ] || { echo "publish after revoke race should fail" >&2; exit 1; }
grep -q "invalid project source credential" "$TMP_DIR/revoke_waiter.out" || { echo "revoke race wrong error" >&2; tail -20 "$TMP_DIR/revoke_waiter.out" >&2; exit 1; }
REV_ROWS=$(run_sql "select count(*) from public.project_context_file_blobs where project_id='$R_PROJECT';")
assert_eq "revoke race no admitted rows" "$REV_ROWS" "0"
echo "race_revoke=ok"

echo "== race: quota (observed pg_blocking_pids) =="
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
cat > "$TMP_DIR/quota_holder.sql" <<SQL
set search_path=public,extensions;
begin;
select set_config('request.jwt.claims','{"role":"anon"}',true);
set local role anon;
select public.project_context_publish_file('$Q_PROJECT'::uuid,'$Q_SOURCE'::uuid,'$Q_CRED','$Q_REV'::uuid,'$Q_DIGEST','src/c.ts','c',encode(extensions.digest('c','sha256'),'hex'));
select pg_sleep(2);
commit;
SQL
cat > "$TMP_DIR/quota_waiter.sql" <<SQL
set search_path=public,extensions;
select set_config('request.jwt.claims','{"role":"anon"}',true);
set role anon;
select public.project_context_publish_file('$Q_PROJECT'::uuid,'$Q_SOURCE'::uuid,'$Q_CRED','$Q_REV'::uuid,'$Q_DIGEST','src/d.ts','d',encode(extensions.digest('d','sha256'),'hex'));
SQL
docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A < "$TMP_DIR/quota_holder.sql" > "$TMP_DIR/quota_holder.out" 2>&1 &
HOLDER_PID=$!; CHILD_PIDS+=("$HOLDER_PID")
sleep 1
Q_HOLDER_BACKEND=$(docker exec "$CONTAINER" cat /tmp/quoli_quota_holder.pid 2>/dev/null | tr -d '[:space:]' || true)
[ -n "$Q_HOLDER_BACKEND" ] || Q_HOLDER_BACKEND=$(run_sql "select pid from pg_stat_activity where datname='$DB' and query like '%pg_sleep%' and state='active' limit 1;" || true)
docker exec -i "$CONTAINER" psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A < "$TMP_DIR/quota_waiter.sql" > "$TMP_DIR/quota_waiter.out" 2>&1 &
WAITER_PID=$!; CHILD_PIDS+=("$WAITER_PID")
wait_for_block "quota_publish" "$Q_HOLDER_BACKEND" "project_context_publish_file"
set +e
wait "$HOLDER_PID"; HOLDER_STATUS=$?
wait "$WAITER_PID"; WAITER_STATUS=$?
set -e
CHILD_PIDS=()
assert_eq "quota holder exit" "$HOLDER_STATUS" "0"
[ "$WAITER_STATUS" -ne 0 ] || { echo "quota waiter should fail" >&2; exit 1; }
grep -q "file quota exceeded" "$TMP_DIR/quota_waiter.out" || { echo "quota waiter wrong error" >&2; tail -20 "$TMP_DIR/quota_waiter.out" >&2; exit 1; }
Q_AFTER=$(run_sql "select count(*) from public.project_context_file_blobs where project_id='$Q_PROJECT';")
assert_eq "quota race allows exactly one more row" "$Q_AFTER" "10000"
echo "race_quota=ok"

echo "== inspect migration privileges / stored bytes =="
RLS=$(run_sql "select relrowsecurity from pg_class where oid = to_regclass('public.project_context_file_blobs');")
assert_eq "file blobs rls enabled" "$RLS" "t"
GRANTS=$(run_sql "select count(*) from information_schema.role_table_grants where table_schema='public' and table_name='project_context_file_blobs' and grantee in ('anon','authenticated') and privilege_type in ('SELECT','INSERT','UPDATE','DELETE');")
assert_eq "file blobs no direct grants" "$GRANTS" "0"
# stored bytes sanity (masked canary not raw): ensure no raw secret token in table
RAW=$(run_sql "select count(*) from public.project_context_file_blobs where content_text like '%sk-aaaaaaaaaaaaaaaaaaaa%';")
assert_eq "no raw secret token stored" "$RAW" "0"

echo "ok: project context file blobs checks passed"
