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
EXPECTED_PGTAP_PLAN=75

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
for dependency in \
  "$ROOT/supabase/migrations/20261207110000_project_evidence_read.sql" \
  "$ROOT/supabase/migrations/20261207120000_project_sessions.sql" \
  "$ROOT/supabase/migrations/20261207130000_project_review_state.sql"; do
  psql_db --single-transaction < "$dependency" >/dev/null
done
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
PGTAP_STATUS=0
( printf "set search_path=public,extensions;\n"; grep -v "select \* from finish();" "$PGTAP" ) | psql_db_no_stop > "$CANARY_OUT" 2>&1 || PGTAP_STATUS=$?
CANARY_OKS=$( (grep -E "^ok [0-9]+ -" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_NOT_OKS=$( (grep -E "^not ok [0-9]+ -" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_FAILS=$( (grep -E "^ERROR:" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_PLAN_LINES=$( (grep -E "^1\.\.[0-9]+$" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_PLAN_MISS=$( (grep -E "# Looks like you planned" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
# missing finish must be rejected by same checker rules
if [ "$CANARY_NOT_OKS" -eq 0 ] && [ "$CANARY_FAILS" -eq 0 ] && [ "$PGTAP_STATUS" -eq 0 ] && [ "$CANARY_PLAN_LINES" -eq 1 ] && [ "$CANARY_PLAN_MISS" -eq 0 ]; then
  echo "harness self-check failed to detect missing finish" >&2; tail -40 "$CANARY_OUT" >&2; exit 1
fi
# must retain all assertions (no_plan + all assertions, finish stripped)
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

assert_eq() {
  local label="$1" got="$2" want="$3"
  if [ "$got" != "$want" ]; then
    echo "assertion failed: $label (got=$got want=$want)" >&2
    exit 1
  fi
}
run_sql() { printf "%s\n" "$1" | psql_db; }

echo "== SQL boundary coverage =="
# 5000 combined count rejected (>5000)
set +e
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/bound_count.out" 2>&1 <<'SQL'
set search_path=public,extensions;
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
set role authenticated;
do $$
declare v_project uuid; v_code text; v_payload jsonb; v_source uuid; v_cred text; v_manifest jsonb;
begin
  select project_id into v_project from public.project_create('Bound','full-project-v1');
  select public.project_setup_start(v_project,'full-project-v1')->>'code' into v_code;
  perform set_config('request.jwt.claims','{"role":"anon"}',true);
  set local role anon;
  select public.project_exchange(v_project,v_code,'full-project-v1') into v_payload;
  v_source := (v_payload->>'source_id')::uuid; v_cred := v_payload->>'credential';
  select jsonb_build_object('schema_version',1,'policy_version','project-context-manifest-v1','root_kind','git-checkout','head_commit',null,'worktree_state','unknown','files','[]'::jsonb,'omissions',jsonb_agg(jsonb_build_object('path','f/'||g||'.bin','reason','binary'))) into v_manifest from generate_series(1,5001) g;
  perform public.project_context_publish_manifest(v_project,v_source,v_cred,v_manifest,1::bigint,'2026-12-07T00:00:00Z'::timestamptz);
end $$;
SQL
BC_STATUS=$?
set -e
[ "$BC_STATUS" -ne 0 ] || { echo "5001 count should fail" >&2; cat "$TMP_DIR/bound_count.out" >&2; exit 1; }
grep -q "invalid manifest" "$TMP_DIR/bound_count.out" || { echo "5001 count wrong error" >&2; tail -20 "$TMP_DIR/bound_count.out" >&2; exit 1; }
echo "boundary_5000_count=rejected"

# project 500 cap
set +e
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/bound_proj.out" 2>&1 <<'SQL'
set search_path=public,extensions;
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
set role authenticated;
do $$
declare v_project uuid; v_code text; v_payload jsonb; v_source uuid; v_cred text; v_manifest jsonb;
begin
  select project_id into v_project from public.project_create('ProjCap','full-project-v1');
  -- create 3 sources and fill 500 rows total (200+200+100)
  for i in 1..3 loop
    reset role;
    perform set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
    set role authenticated;
    select public.project_setup_start(v_project,'full-project-v1')->>'code' into v_code;
    set local role anon;
    select public.project_exchange(v_project,v_code,'full-project-v1') into v_payload;
    v_source := (v_payload->>'source_id')::uuid;
    reset role;
    insert into public.project_context_revisions (project_id, source_id, revision_digest, root_kind, head_commit, worktree_state, policy_version, manifest, file_count, admitted_count, omission_count, total_bytes, client_recorded_at, client_sequence, received_at)
    select v_project, v_source, 'sha256:'||md5(i::text||':'||g::text)||md5((g+10000)::text), 'git-checkout', null, 'unknown', 'project-context-manifest-v1', '{"files":[],"head_commit":null,"omissions":[],"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","schema_version":1,"worktree_state":"unknown"}'::jsonb,0,0,0,0,'2026-12-07T00:00:00Z'::timestamptz,g,now()
    from generate_series(1, case when i < 3 then 200 else 100 end) g;
  end loop;
  -- now 500 rows exist; next publish on a 4th source should fail with quota
  reset role;
  perform set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
  set role authenticated;
  select public.project_setup_start(v_project,'full-project-v1')->>'code' into v_code;
  perform set_config('request.jwt.claims','{"role":"anon"}',true);
  set local role anon;
  select public.project_exchange(v_project,v_code,'full-project-v1') into v_payload;
  v_source := (v_payload->>'source_id')::uuid; v_cred := v_payload->>'credential';
  v_manifest := '{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}'::jsonb;
  perform public.project_context_publish_manifest(v_project,v_source,v_cred,v_manifest,1::bigint,'2026-12-07T00:00:00Z'::timestamptz);
end $$;
SQL
BP_STATUS=$?
set -e
[ "$BP_STATUS" -ne 0 ] || { echo "project 500 cap should fail" >&2; cat "$TMP_DIR/bound_proj.out" >&2; exit 1; }
grep -q "manifest quota exceeded" "$TMP_DIR/bound_proj.out" || { echo "project 500 cap wrong error" >&2; tail -20 "$TMP_DIR/bound_proj.out" >&2; exit 1; }
echo "boundary_project_500_cap=rejected"

# 64MiB project manifest-bytes cap
set +e
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -t -A >"$TMP_DIR/bound_bytes.out" 2>&1 <<'SQL'
set search_path=public,extensions;
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
set role authenticated;
do $$
declare v_project uuid; v_code text; v_payload jsonb; v_source uuid; v_cred text; v_manifest jsonb; big text;
begin
  select project_id into v_project from public.project_create('ByteCap','full-project-v1');
  select public.project_setup_start(v_project,'full-project-v1')->>'code' into v_code;
  perform set_config('request.jwt.claims','{"role":"anon"}',true);
  set local role anon;
  select public.project_exchange(v_project,v_code,'full-project-v1') into v_payload;
  v_source := (v_payload->>'source_id')::uuid; v_cred := v_payload->>'credential';
  -- insert rows claiming >64MiB manifest bytes budget (superuser direct insert)
  reset role;
  big := repeat('a', 1024*1024);
  for i in 1..65 loop
    insert into public.project_context_revisions (project_id, source_id, revision_digest, root_kind, head_commit, worktree_state, policy_version, manifest, file_count, admitted_count, omission_count, total_bytes, client_recorded_at, client_sequence, received_at)
    values (v_project, v_source, 'sha256:'||md5('b'||i::text)||md5('c'||i::text), 'git-checkout', null, 'unknown', 'project-context-manifest-v1',
      jsonb_build_object('schema_version',1,'policy_version','project-context-manifest-v1','root_kind','git-checkout','head_commit',null,'worktree_state','unknown','files','[]'::jsonb,'omissions','[]'::jsonb,'pad',big),
      0,0,0,0,'2026-12-07T00:00:00Z'::timestamptz,i,now());
  end loop;
  perform set_config('request.jwt.claims','{"role":"anon"}',true);
  set local role anon;
  v_manifest := '{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}'::jsonb;
  perform public.project_context_publish_manifest(v_project,v_source,v_cred,v_manifest,100::bigint,'2026-12-07T00:00:00Z'::timestamptz);
end $$;
SQL
BB_STATUS=$?
set -e
[ "$BB_STATUS" -ne 0 ] || { echo "64MiB cap should fail" >&2; cat "$TMP_DIR/bound_bytes.out" >&2; exit 1; }
grep -q "manifest quota exceeded" "$TMP_DIR/bound_bytes.out" || { echo "64MiB cap wrong error" >&2; tail -20 "$TMP_DIR/bound_bytes.out" >&2; exit 1; }
echo "boundary_64mib_cap=rejected"

echo "== setup source for races =="
PROJECT=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select project_id from public.project_create('Race','full-project-v1');" | tail -n 1)
CODE=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECT'::uuid,'full-project-v1')->>'code';" | tail -n 1)
PAYLOAD=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_exchange('$PROJECT'::uuid,'$CODE','full-project-v1')::text;" | tail -n 1)
SOURCE=$(python3 - "$PAYLOAD" <<'PY2'
import json,sys
print(json.loads(sys.argv[1])['source_id'])
PY2
)
CRED=$(python3 - "$PAYLOAD" <<'PY2'
import json,sys
print(json.loads(sys.argv[1])['credential'])
PY2
)
# keep secret-safe: do not print credential/payload

MANIFEST_A='{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"clean","files":[],"omissions":[]}'
MANIFEST_B='{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"dirty","files":[],"omissions":[]}'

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

echo "== race: duplicate same-sequence same-manifest publish (overlapping, observed block) =="
WAITER_APP="quoli_mani_dup_waiter_$$"
cat > "$TMP_DIR/dup_holder.sql" <<SQL
BEGIN;
SELECT id FROM public.projects WHERE id='$PROJECT'::uuid FOR UPDATE;
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET LOCAL ROLE anon;
SELECT public.project_context_publish_manifest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED','$MANIFEST_A'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)::text;
RESET ROLE;
SELECT pg_advisory_xact_lock(17701, 1);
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
cat > "$TMP_DIR/dup_waiter.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_context_publish_manifest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED','$MANIFEST_A'::jsonb,10::bigint,'2026-12-07T00:00:10Z'::timestamptz)::text;
SQL
psql_db_no_stop < "$TMP_DIR/dup_holder.sql" > "$TMP_DIR/dup_holder.out" 2>&1 & P_DUP_H=$!; CHILD_PIDS+=("$P_DUP_H")
wait_for_advisory_lock 17701 1
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -e "PGAPPNAME=$WAITER_APP" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=0 -q -t -A < "$TMP_DIR/dup_waiter.sql" > "$TMP_DIR/dup_waiter.out" 2>&1 & P_DUP_W=$!; CHILD_PIDS+=("$P_DUP_W")
DUP_H_S=0; DUP_W_S=0
wait "$P_DUP_H" || DUP_H_S=$?
wait "$P_DUP_W" || DUP_W_S=$?
CHILD_PIDS=()
assert_eq "dup holder exit" "$DUP_H_S" "0"
assert_eq "dup waiter exit" "$DUP_W_S" "0"
DUP_H_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/dup_holder.out" || true) )
DUP_W_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/dup_waiter.out" || true) )
assert_eq "dup holder errors" "$DUP_H_ERR" "0"
assert_eq "dup waiter errors" "$DUP_W_ERR" "0"
DUP_H_OK=$( (grep -c '"status": "inventory_ready"' "$TMP_DIR/dup_holder.out" || true) )
DUP_W_OK=$( (grep -c '"status": "inventory_ready"' "$TMP_DIR/dup_waiter.out" || true) )
DUP_W_DUP=$( (grep -c '"duplicate": true' "$TMP_DIR/dup_waiter.out" || true) )
assert_eq "dup holder ack" "$DUP_H_OK" "1"
assert_eq "dup waiter ack" "$DUP_W_OK" "1"
assert_eq "dup waiter marked duplicate" "$DUP_W_DUP" "1"
DUP_ROWS=$(run_sql "select count(*) from public.project_context_revisions where source_id='$SOURCE'::uuid and client_sequence=10;")
assert_eq "duplicate race row count" "$DUP_ROWS" "1"

echo "== race: conflicting same-sequence different-manifest publish (overlapping, observed block) =="
WAITER_APP="quoli_mani_conf_waiter_$$"
cat > "$TMP_DIR/conf_holder.sql" <<SQL
BEGIN;
SELECT id FROM public.projects WHERE id='$PROJECT'::uuid FOR UPDATE;
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET LOCAL ROLE anon;
SELECT public.project_context_publish_manifest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED','$MANIFEST_A'::jsonb,11::bigint,'2026-12-07T00:00:11Z'::timestamptz)::text;
RESET ROLE;
SELECT pg_advisory_xact_lock(17702, 1);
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
cat > "$TMP_DIR/conf_waiter.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_context_publish_manifest('$PROJECT'::uuid,'$SOURCE'::uuid,'$CRED','$MANIFEST_B'::jsonb,11::bigint,'2026-12-07T00:00:11Z'::timestamptz)::text;
SQL
psql_db_no_stop < "$TMP_DIR/conf_holder.sql" > "$TMP_DIR/conf_holder.out" 2>&1 & P_CONF_H=$!; CHILD_PIDS+=("$P_CONF_H")
wait_for_advisory_lock 17702 1
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -e "PGAPPNAME=$WAITER_APP" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=0 -q -t -A < "$TMP_DIR/conf_waiter.sql" > "$TMP_DIR/conf_waiter.out" 2>&1 & P_CONF_W=$!; CHILD_PIDS+=("$P_CONF_W")
CONF_H_S=0; CONF_W_S=0
wait "$P_CONF_H" || CONF_H_S=$?
wait "$P_CONF_W" || CONF_W_S=$?
CHILD_PIDS=()
assert_eq "conflict holder exit" "$CONF_H_S" "0"
assert_eq "conflict waiter exit" "$CONF_W_S" "0"
CONF_H_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/conf_holder.out" || true) )
assert_eq "conflict holder errors" "$CONF_H_ERR" "0"
CONF_W_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/conf_waiter.out" || true) )
CONF_W_MSG=$( (grep -c 'conflicting manifest revision' "$TMP_DIR/conf_waiter.out" || true) )
assert_eq "conflict waiter error count" "$CONF_W_ERR" "1"
assert_eq "conflict waiter message" "$CONF_W_MSG" "1" 
CONF_ROWS=$(run_sql "select count(*) from public.project_context_revisions where source_id='$SOURCE'::uuid and client_sequence=11;")
assert_eq "conflict race row count" "$CONF_ROWS" "1"

echo "== race: revoke vs publish (observed block, revoke commits then publish denied) =="
CODE2=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECT'::uuid,'full-project-v1')->>'code';" | tail -n 1)
PAYLOAD2=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_exchange('$PROJECT'::uuid,'$CODE2','full-project-v1')::text;" | tail -n 1)
SOURCE2=$(python3 - "$PAYLOAD2" <<'PY2'
import json,sys
print(json.loads(sys.argv[1])['source_id'])
PY2
)
CRED2=$(python3 - "$PAYLOAD2" <<'PY2'
import json,sys
print(json.loads(sys.argv[1])['credential'])
PY2
)
WAITER_APP="quoli_mani_rev_waiter_$$"
cat > "$TMP_DIR/rev_holder.sql" <<SQL
BEGIN;
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
SET LOCAL ROLE authenticated;
SELECT public.project_source_revoke('$PROJECT'::uuid,'$SOURCE2'::uuid);
RESET ROLE;
SELECT pg_advisory_xact_lock(17703, 1);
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
cat > "$TMP_DIR/rev_waiter.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_context_publish_manifest('$PROJECT'::uuid,'$SOURCE2'::uuid,'$CRED2','$MANIFEST_A'::jsonb,1::bigint,'2026-12-07T00:00:01Z'::timestamptz)::text;
SQL
psql_db_no_stop < "$TMP_DIR/rev_holder.sql" > "$TMP_DIR/rev_holder.out" 2>&1 & P_REV_H=$!; CHILD_PIDS+=("$P_REV_H")
wait_for_advisory_lock 17703 1
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -e "PGAPPNAME=$WAITER_APP" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=0 -q -t -A < "$TMP_DIR/rev_waiter.sql" > "$TMP_DIR/rev_waiter.out" 2>&1 & P_REV_W=$!; CHILD_PIDS+=("$P_REV_W")
REV_H_S=0; REV_W_S=0
wait "$P_REV_H" || REV_H_S=$?
wait "$P_REV_W" || REV_W_S=$?
CHILD_PIDS=()
assert_eq "revoke holder exit" "$REV_H_S" "0"
assert_eq "revoke waiter exit" "$REV_W_S" "0"
REV_H_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/rev_holder.out" || true) )
assert_eq "revoke holder errors" "$REV_H_ERR" "0"
REV_W_DENY=$( (grep -c 'invalid project source credential' "$TMP_DIR/rev_waiter.out" || true) )
assert_eq "publish after revoke denied" "$REV_W_DENY" "1"
REVOKED_AT=$(run_sql "select revoked_at is not null from public.project_sources where id='$SOURCE2'::uuid;")
assert_eq "source revoked" "$REVOKED_AT" "t"

echo "== race: quota boundary (observed block) =="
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
WAITER_APP="quoli_mani_quota_waiter_$$"
cat > "$TMP_DIR/quota_holder.sql" <<SQL
BEGIN;
SELECT id FROM public.projects WHERE id='$PROJECTQ'::uuid FOR UPDATE;
SET LOCAL search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET LOCAL ROLE anon;
SELECT public.project_context_publish_manifest('$PROJECTQ'::uuid,'$SOURCEQ'::uuid,'$CREDQ','$MANIFEST_A'::jsonb,200::bigint,'2026-12-07T00:00:01Z'::timestamptz)::text;
RESET ROLE;
SELECT pg_advisory_xact_lock(17704, 1);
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
cat > "$TMP_DIR/quota_waiter.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"role":"anon"}',false);
SET ROLE anon;
SELECT public.project_context_publish_manifest('$PROJECTQ'::uuid,'$SOURCEQ'::uuid,'$CREDQ','$MANIFEST_A'::jsonb,201::bigint,'2026-12-07T00:00:01Z'::timestamptz)::text;
SQL
psql_db_no_stop < "$TMP_DIR/quota_holder.sql" > "$TMP_DIR/quota_holder.out" 2>&1 & P_QUOTA_H=$!; CHILD_PIDS+=("$P_QUOTA_H")
wait_for_advisory_lock 17704 1
timeout "$PSQL_TIMEOUT" docker exec -e "PGOPTIONS=-c statement_timeout=${STATEMENT_TIMEOUT_MS}ms -c lock_timeout=${LOCK_TIMEOUT_MS}ms" -e "PGAPPNAME=$WAITER_APP" -i "$CONTAINER" \
  psql -U postgres -d "$DB" -v ON_ERROR_STOP=0 -q -t -A < "$TMP_DIR/quota_waiter.sql" > "$TMP_DIR/quota_waiter.out" 2>&1 & P_QUOTA_W=$!; CHILD_PIDS+=("$P_QUOTA_W")
QUOTA_H_S=0; QUOTA_W_S=0
wait "$P_QUOTA_H" || QUOTA_H_S=$?
wait "$P_QUOTA_W" || QUOTA_W_S=$?
CHILD_PIDS=()
assert_eq "quota holder exit" "$QUOTA_H_S" "0"
QUOTA_H_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/quota_holder.out" || true) )
assert_eq "quota holder errors" "$QUOTA_H_ERR" "0"

QUOTA_W_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/quota_waiter.out" || true) )
QUOTA_W_MSG=$( (grep -c 'manifest quota exceeded' "$TMP_DIR/quota_waiter.out" || true) )
assert_eq "quota waiter error count" "$QUOTA_W_ERR" "1"
assert_eq "quota waiter message" "$QUOTA_W_MSG" "1"
QUOTA_ROWS=$(run_sql "select count(*) from public.project_context_revisions where source_id='$SOURCEQ'::uuid;")
assert_eq "quota race row count" "$QUOTA_ROWS" "200"

echo "== passed =="
