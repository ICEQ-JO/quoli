#!/usr/bin/env bash
set -euo pipefail

CONTAINER="${QUOLI_PG_CONTAINER:-quoli-saas-review-db}"
DEFAULT_DB="quoli_project_test_$(date +%s)_$$"
DB="${QUOLI_TEST_DB:-$DEFAULT_DB}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATION_GRANTS="$ROOT/supabase/migrations/20261207090000_project_connections.sql"
MIGRATION_INGEST="$ROOT/supabase/migrations/20261207100000_project_ingest.sql"
MIGRATION_READ="$ROOT/supabase/migrations/20261207110000_project_evidence_read.sql"
PGTAP="$ROOT/supabase/tests/project_evidence_read.test.sql"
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

echo "== pgTAP =="
PGTAP_OUT="$(mktemp)"
TMP_DIR="$(mktemp -d)"

EXPECTED_PGTAP_PLAN=70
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
# Missing finish() with all expected assertions run: no_plan() emits no 1..N line without finish().
printf "set search_path=public,extensions;\nselect no_plan();\nselect ok(true,'passes 1');\nselect ok(true,'passes 2');\n" | psql_db_no_stop > "$CANARY_OUT" 2>&1 || CANARY_STATUS=$?
CANARY_OKS=$( (grep -E "^ok [0-9]+ -" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_PLAN_LINES=$( (grep -E "^1\.\.[0-9]+$" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_PLAN=$( (grep -E "^1\.\.[0-9]+$" "$CANARY_OUT" | tail -n 1 | sed 's/^1\.\.//') || true )
CANARY_PLAN_MISS=$( (grep -E "# Looks like you planned" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
CANARY_FAILS=$( (grep -E "^ERROR:" "$CANARY_OUT" || true) | wc -l | tr -d ' ' )
rm -f "$CANARY_OUT"
# Must reject: all 2 assertions passed but no finish()/plan line was emitted.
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
PROJECT=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select project_id from public.project_create('ReadRace','full-project-v1');" | tail -n 1)
CODE=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_setup_start('$PROJECT'::uuid,'full-project-v1')->>'code';" | tail -n 1)
PAYLOAD=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"role\":\"anon\"}',false); set role anon; select public.project_exchange('$PROJECT'::uuid,'$CODE','full-project-v1')::text;" | tail -n 1)
SOURCE=$(python3 - "$PAYLOAD" <<'PY'
import json,sys
print(json.loads(sys.argv[1])['source_id'])
PY
)

echo "== seed ordered events =="
run_sql "insert into public.project_events (project_id,source_id,event_id,source_sequence,recorded_at,received_at,agent,payload) values
  ('$PROJECT'::uuid,'$SOURCE'::uuid,'30000000-0000-4000-8000-000000000001',1,'2026-12-07T00:00:01Z','2026-12-07T01:00:00.000000+00','codex','{\"session_id\":\"s1\",\"hook_event_name\":\"A\",\"cwd\":\".\"}'::jsonb),
  ('$PROJECT'::uuid,'$SOURCE'::uuid,'30000000-0000-4000-8000-000000000002',2,'2026-12-07T00:00:02Z','2026-12-07T01:00:00.000000+00','codex','{\"session_id\":\"s1\",\"hook_event_name\":\"B\",\"cwd\":\".\"}'::jsonb),
  ('$PROJECT'::uuid,'$SOURCE'::uuid,'30000000-0000-4000-8000-000000000003',3,'2026-12-07T00:00:03Z','2026-12-07T00:30:00.000000+00','codex','{\"session_id\":\"s1\",\"hook_event_name\":\"C\",\"cwd\":\".\"}'::jsonb);" >/dev/null

echo "== fresh traversal baseline =="
PAGE1=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_read_events('$PROJECT'::uuid,2,null)::text;" | tail -n 1)
CURSOR=$(python3 - "$PAGE1" <<'PY'
import json,sys
o=json.loads(sys.argv[1]); print(json.dumps(o['next_cursor']))
PY
)
PAGE2=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_read_events('$PROJECT'::uuid,2,'$CURSOR'::jsonb)::text;" | tail -n 1)
COUNT1=$(python3 - "$PAGE1" <<'PY'
import json,sys
print(len(json.loads(sys.argv[1])['events']))
PY
)
COUNT2=$(python3 - "$PAGE2" <<'PY'
import json,sys
print(len(json.loads(sys.argv[1])['events']))
PY
)
assert_eq "baseline page1 count" "$COUNT1" "2"
assert_eq "baseline page2 count" "$COUNT2" "1"

echo "== late-visible append after cursor (limitation) + fresh traversal discovery =="
# Insert a row with received_at NEWER than the cursor boundary but committed after the cursor was taken.
# This simulates late-visible commit: the row belongs on page 1, but the client already holds a page-1 cursor.
run_sql "insert into public.project_events (project_id,source_id,event_id,source_sequence,recorded_at,received_at,agent,payload) values
  ('$PROJECT'::uuid,'$SOURCE'::uuid,'30000000-0000-4000-8000-000000000004',4,'2026-12-07T00:00:04Z','2026-12-07T01:30:00.000000+00','codex','{\"session_id\":\"s1\",\"hook_event_name\":\"LateVisible\",\"cwd\":\".\"}'::jsonb);" >/dev/null
# Continuing from old cursor does NOT discover it (documented limitation).
PAGE2_STALE=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_read_events('$PROJECT'::uuid,2,'$CURSOR'::jsonb)::text;" | tail -n 1)
STALE_HAS_LATE=$(python3 - "$PAGE2_STALE" <<'PY'
import json,sys
ids=[e['event_id'] for e in json.loads(sys.argv[1])['events']]
print('yes' if '30000000-0000-4000-8000-000000000004' in ids else 'no')
PY
)
assert_eq "stale cursor misses late-visible row (documented limitation)" "$STALE_HAS_LATE" "no"
# Fresh traversal from newest page DOES discover it.
FRESH=$(run_sql "set search_path=public,extensions; select set_config('request.jwt.claims','{\"sub\":\"00000000-0000-0000-0000-0000000000a1\",\"role\":\"authenticated\"}',false); set role authenticated; select public.project_read_events('$PROJECT'::uuid,5,null)::text;" | tail -n 1)
FRESH_HAS_LATE=$(python3 - "$FRESH" <<'PY'
import json,sys
ids=[e['event_id'] for e in json.loads(sys.argv[1])['events']]
print('yes' if '30000000-0000-4000-8000-000000000004' in ids else 'no')
PY
)
FRESH_COUNT=$(python3 - "$FRESH" <<'PY'
import json,sys
print(len(json.loads(sys.argv[1])['events']))
PY
)
assert_eq "fresh traversal discovers late-visible row" "$FRESH_HAS_LATE" "yes"
assert_eq "fresh traversal count includes appended row" "$FRESH_COUNT" "4"

echo "== concurrent append during paged reads =="
# Two sessions: one reads pages repeatedly, other appends new rows. All committed appends must be
# visible to a fresh traversal after writers finish (no lost committed rows).
cat > "$TMP_DIR/read_loop.sql" <<SQL
SET search_path=public,extensions;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}',false);
SET ROLE authenticated;
DO \$\$
DECLARE
  i integer;
  r jsonb;
BEGIN
  FOR i IN 1..20 LOOP
    r := public.project_read_events('$PROJECT'::uuid, 2, null);
    PERFORM pg_sleep(0.01);
  END LOOP;
END \$\$;
SQL
cat > "$TMP_DIR/write_a.sql" <<SQL
INSERT INTO public.project_events (project_id,source_id,event_id,source_sequence,recorded_at,received_at,agent,payload)
SELECT '$PROJECT'::uuid,'$SOURCE'::uuid,('40000000-0000-4000-8000-0000000000' || lpad(gs::text,2,'0'))::uuid, 100+gs, now(), now(), 'codex',
  jsonb_build_object('session_id','conc','hook_event_name','A','cwd','.') FROM generate_series(1,5) gs;
SQL
cat > "$TMP_DIR/write_b.sql" <<SQL
INSERT INTO public.project_events (project_id,source_id,event_id,source_sequence,recorded_at,received_at,agent,payload)
SELECT '$PROJECT'::uuid,'$SOURCE'::uuid,('50000000-0000-4000-8000-0000000000' || lpad(gs::text,2,'0'))::uuid, 200+gs, now(), now(), 'codex',
  jsonb_build_object('session_id','conc','hook_event_name','B','cwd','.') FROM generate_series(1,5) gs;
SQL
psql_db_no_stop < "$TMP_DIR/read_loop.sql" > "$TMP_DIR/read_loop.out" 2>&1 &
P_READ=$!
CHILD_PIDS+=("$P_READ")
psql_db_no_stop < "$TMP_DIR/write_a.sql" > "$TMP_DIR/write_a.out" 2>&1 &
P_WA=$!
CHILD_PIDS+=("$P_WA")
psql_db_no_stop < "$TMP_DIR/write_b.sql" > "$TMP_DIR/write_b.out" 2>&1 &
P_WB=$!
CHILD_PIDS+=("$P_WB")
READ_STATUS=0; WA_STATUS=0; WB_STATUS=0
wait "$P_READ" || READ_STATUS=$?
wait "$P_WA" || WA_STATUS=$?
wait "$P_WB" || WB_STATUS=$?
CHILD_PIDS=()
READ_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/read_loop.out" || true) )
WA_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/write_a.out" || true) )
WB_ERR=$( (grep -c '^ERROR:' "$TMP_DIR/write_b.out" || true) )
assert_eq "concurrent read loop exit status" "$READ_STATUS" "0"
assert_eq "concurrent writer A exit status" "$WA_STATUS" "0"
assert_eq "concurrent writer B exit status" "$WB_STATUS" "0"
assert_eq "concurrent read loop no errors" "$READ_ERR" "0"
assert_eq "concurrent writer A no errors" "$WA_ERR" "0"
assert_eq "concurrent writer B no errors" "$WB_ERR" "0"

# Fresh traversal must discover all committed rows.
GROUND=$(run_sql "set search_path=public,extensions; select count(*) from public.project_events where project_id='$PROJECT'::uuid;" | tail -n 1)
assert_eq "ground truth includes concurrent appends" "$GROUND" "14"

# Walk pages from start and ensure every row is seen once.
python3 - "$DB" "$CONTAINER" "$PSQL_TIMEOUT" "$STATEMENT_TIMEOUT_MS" "$LOCK_TIMEOUT_MS" "$PROJECT" <<'PY'
import json, subprocess, sys
DB, CONTAINER, PSQL_TIMEOUT, STMT_MS, LOCK_MS, PROJECT = sys.argv[1:7]
def q(sql):
    r = subprocess.run(['timeout', PSQL_TIMEOUT, 'docker', 'exec', '-e', f'PGOPTIONS=-c statement_timeout={STMT_MS}ms -c lock_timeout={LOCK_MS}ms', '-i', CONTAINER,
        'psql','-U','postgres','-d',DB,'-v','ON_ERROR_STOP=1','-q','-t','-A','-c', sql], capture_output=True, text=True)
    if r.returncode != 0:
        print(r.stdout); print(r.stderr); sys.exit(2)
    return r.stdout.strip()
seen=[]
cursor_sql='null::jsonb'
for _ in range(20):
    sql = f"""set search_path=public,extensions; select set_config('request.jwt.claims','{{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}}',false); set role authenticated; select public.project_read_events('{PROJECT}'::uuid,2,{cursor_sql})::text;"""
    out=q(sql).splitlines()[-1]
    obj=json.loads(out)
    for e in obj['events']: seen.append(e['event_id'])
    nc=obj['next_cursor']
    if nc is None: break
    cursor_sql = "'" + json.dumps(nc).replace("'", "''") + "'::jsonb"
else:
    print('too many pages'); sys.exit(3)
if len(seen) != 14: print('seen count', len(seen)); sys.exit(4)
if len(seen) != len(set(seen)): print('duplicate'); sys.exit(5)
print('fresh_traversal_count', len(seen))
PY

echo "ok: project evidence read checks passed"
