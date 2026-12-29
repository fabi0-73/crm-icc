-- ICC Remote screen-share list. Managers, admins and owners pick who should
-- share. A listed person is expected from their Office clock-in until they
-- reach that day's hours. The push worker records who is missing.

create table if not exists public.screen_share_roster (
  user_id  uuid primary key references public.profiles (id) on delete cascade,
  added_by uuid references public.profiles (id) on delete set null,
  added_at timestamptz not null default now()
);
alter table public.screen_share_roster owner to postgres;
alter table public.screen_share_roster enable row level security;
revoke all on table public.screen_share_roster from public, anon, authenticated;
grant all on table public.screen_share_roster to service_role;

create table if not exists public.screen_share_missing (
  user_id       uuid primary key references public.profiles (id) on delete cascade,
  call_id       uuid not null,
  video         boolean not null default false,
  name          text not null,
  missing_since timestamptz not null default now()
);
alter table public.screen_share_missing owner to postgres;
alter table public.screen_share_missing enable row level security;
revoke all on table public.screen_share_missing from public, anon, authenticated;
grant select on table public.screen_share_missing to authenticated;
grant all on table public.screen_share_missing to service_role;
drop policy if exists screen_share_missing_select on public.screen_share_missing;
create policy screen_share_missing_select on public.screen_share_missing
  for select to authenticated
  using (
    private.current_user_role() in ('admin', 'owner', 'manager')
    or (user_id = auth.uid() and private.current_user_role() is not null)
  );

do $$
begin
  alter publication supabase_realtime add table public.screen_share_missing;
exception when duplicate_object then null;
end $$;

-- Listed people who clocked in today and have not finished their hours.
-- An overnight shift keeps the day it started while it is still open.
create or replace function private.screen_share_expected()
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  role text,
  clock_in_at timestamptz,
  worked_seconds integer,
  goal_seconds integer,
  work_status text
)
language sql
stable
security definer
set search_path = public
as $$
  select p.id, p.full_name, p.public_name, p.role::text,
         s.first_in, w.worked, g.goal, coalesce(st.status, 'off_work')
  from public.screen_share_roster r
  join public.profiles p on p.id = r.user_id and p.is_active
  left join public.assistant_work_status st on st.user_id = p.id
  cross join lateral (
    select case
      when private.is_office_clocked_in(p.id) then coalesce(
        (select private.eastern_day(max(m.started_at)) from private.merged_clock_spans(p.id, now()) m),
        private.eastern_day(now()))
      else private.eastern_day(now())
    end as day
  ) d
  cross join lateral (
    select min(e.created_at) as first_in
    from public.office_clock_events e
    where e.user_id = p.id and e.clocked_in
      and e.created_at >= private.eastern_day_start(d.day)
      and e.created_at < private.eastern_day_start(d.day + 1)
  ) s
  cross join lateral (
    select private.clock_work_seconds(
      p.id, private.eastern_day_start(d.day), private.eastern_day_start(d.day + 1)
    ) as worked
  ) w
  cross join lateral (
    select private.day_work_hours(p.id, d.day) * 3600 as goal
  ) g
  where s.first_in is not null
    and w.worked < g.goal
  order by s.first_in, p.full_name;
$$;
alter function private.screen_share_expected() owner to postgres;
revoke all on function private.screen_share_expected() from public, anon, authenticated;

create or replace function public.list_screen_share_expected()
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  role text,
  clock_in_at timestamptz,
  worked_seconds integer,
  goal_seconds integer,
  work_status text
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.role() = 'service_role' then
    null;
  elsif coalesce(private.current_user_role(), '') not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  return query select * from private.screen_share_expected();
end;
$$;
alter function public.list_screen_share_expected() owner to postgres;
revoke all on function public.list_screen_share_expected() from public, anon;
grant execute on function public.list_screen_share_expected() to authenticated, service_role;

create or replace function public.list_screen_share_roster()
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  role text,
  goal_hours integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(private.current_user_role(), '') not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  return query
  select p.id, p.full_name, p.public_name, p.role::text,
         private.day_work_hours(p.id, private.eastern_day(now()))
  from public.screen_share_roster r
  join public.profiles p on p.id = r.user_id
  where p.is_active
  order by p.full_name;
end;
$$;
alter function public.list_screen_share_roster() owner to postgres;
revoke all on function public.list_screen_share_roster() from public, anon;
grant execute on function public.list_screen_share_roster() to authenticated;

create or replace function public.set_screen_share_roster(p_user uuid, p_listed boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(private.current_user_role(), '') not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  if p_listed then
    if not exists (
      select 1 from public.profiles p
      where p.id = p_user and p.is_active and p.role in ('assistant', 'manager')
    ) then
      raise exception 'only people who use the Office clock can be added' using errcode = '22023';
    end if;
    insert into public.screen_share_roster (user_id, added_by)
    values (p_user, auth.uid())
    on conflict (user_id) do nothing;
  else
    delete from public.screen_share_roster where user_id = p_user;
    delete from public.screen_share_missing where user_id = p_user;
  end if;
end;
$$;
alter function public.set_screen_share_roster(uuid, boolean) owner to postgres;
revoke all on function public.set_screen_share_roster(uuid, boolean) from public, anon;
grant execute on function public.set_screen_share_roster(uuid, boolean) to authenticated;

notify pgrst, 'reload schema';
