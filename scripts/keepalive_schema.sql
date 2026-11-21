-- ==============================================================================
-- BIRDY PAGES: Supabase Keep-Alive Healthcheck Table, Function & Policies
-- Purpose: Prevent Supabase project auto-pause by maintaining active ping records
-- and executing native PostgreSQL transactions via stored procedure.
-- ==============================================================================

create table if not exists public.healthcheck (
  id text primary key default 'birdy_ping',
  last_ping timestamptz default timezone('utc'::text, now()) not null,
  ping_count bigint default 1,
  note text default 'Automated keep-alive ping to prevent Supabase auto-pause'
);

-- Enable Row Level Security (RLS)
alter table public.healthcheck enable row level security;

-- Public RLS Policies for ping service / cron jobs
create policy "Allow select healthcheck" on public.healthcheck for select using (true);
create policy "Allow insert healthcheck" on public.healthcheck for insert with check (true);
create policy "Allow update healthcheck" on public.healthcheck for update using (true) with check (true);

-- Initial ping record insertion / upsert
insert into public.healthcheck (id, last_ping, note)
values ('birdy_ping', now(), 'Initial keep-alive ping record')
on conflict (id) do update set last_ping = now(), ping_count = public.healthcheck.ping_count + 1;

-- RPC Stored Procedure: Executes explicit PostgreSQL transaction and touches tables
create or replace function public.keep_alive_ping()
returns json
language plpgsql
security definer
as $$
declare
  v_profiles_count int := 0;
  v_licenses_count int := 0;
begin
  -- 1. Update healthcheck row
  update public.healthcheck 
  set last_ping = timezone('utc'::text, now()), 
      ping_count = ping_count + 1 
  where id = 'birdy_ping';

  -- 2. Read count from core tables to register Postgres read transactions
  select count(*) into v_profiles_count from public.profiles;
  select count(*) into v_licenses_count from public.desktop_licenses;

  return json_build_object(
    'status', 'ok',
    'timestamp', timezone('utc'::text, now()),
    'profiles_count', v_profiles_count,
    'licenses_count', v_licenses_count
  );
end;
$$;

-- Allow executing the RPC function
grant execute on function public.keep_alive_ping() to anon, authenticated, service_role;
