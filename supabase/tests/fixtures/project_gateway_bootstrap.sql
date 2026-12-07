-- Synthetic disposable bootstrap for the local PostgREST gateway check.
-- NOT full Supabase Auth/storage/runtime. Only the minimal roles/schemas needed
-- to apply real project grant+ingest migrations and exercise them through PostgREST.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon noinherit nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated noinherit nologin;
  end if;
end $$;

create schema if not exists auth;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- Minimal auth identity shim for auth.uid(); no sessions, JWT issuer, passwords, or
-- Supabase Auth API behavior. Synthetic test users are inserted by the harness.
create table if not exists auth.users (
  id uuid primary key,
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb
);

create or replace function auth.uid()
returns uuid
language sql stable
as $$
  select nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid;
$$;

grant usage on schema public to anon, authenticated;
grant usage on schema auth to anon, authenticated;
grant usage on schema extensions to anon, authenticated;
