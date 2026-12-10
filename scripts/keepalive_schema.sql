-- ==============================================================================
-- BIRDY PAGES: Supabase Keep-Alive Healthcheck Table, Function & Policies
-- Hardened: Restricted exclusively to service_role (GitHub Actions Keep-Alive)
-- ==============================================================================

create table if not exists public.healthcheck (
  id text primary key default 'birdy_ping',
  last_ping timestamptz default timezone('utc'::text, now()) not null,
  ping_count bigint default 1,
  note text default 'Automated keep-alive ping to prevent Supabase auto-pause'
);

alter table public.healthcheck enable row level security;

drop policy if exists "Allow select healthcheck" on public.healthcheck;
drop policy if exists "Allow insert healthcheck" on public.healthcheck;
drop policy if exists "Allow update healthcheck" on public.healthcheck;
drop policy if exists "Public read and ping healthcheck" on public.healthcheck;
drop policy if exists "Service role manages healthcheck" on public.healthcheck;

create policy "Service role manages healthcheck"
  on public.healthcheck for all
  using (auth.role() = 'service_role')
  with check (auth.role() = 'service_role');

insert into public.healthcheck (id, last_ping, note)
values ('birdy_ping', now(), 'Initial keep-alive ping record')
on conflict (id) do update set last_ping = now(), ping_count = public.healthcheck.ping_count + 1;

create or replace function public.keep_alive_ping()
returns json
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_profiles_count int := 0;
  v_licenses_count int := 0;
begin
  update public.healthcheck
  set last_ping = timezone('utc'::text, now())
  where id = 'birdy_ping';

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

revoke all on function public.keep_alive_ping() from public, anon, authenticated;
grant execute on function public.keep_alive_ping() to service_role;
