-- Clock in / clock out for assistants and managers, plus break spans
-- so the Break section can show one day at a time.

create table if not exists public.staff_clock (
  user_id     uuid primary key references public.profiles (id) on delete cascade,
  clocked_in  boolean not null,
  updated_at  timestamptz not null default now()
);

create table if not exists public.staff_clock_events (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles (id) on delete cascade,
  room_id     uuid references public.rooms (id) on delete set null,
  clocked_in  boolean not null,
  created_at  timestamptz not null default now()
);

create index if not exists staff_clock_events_by_time
  on public.staff_clock_events (created_at desc);

alter table public.staff_clock enable row level security;
alter table public.staff_clock_events enable row level security;

drop policy if exists staff_clock_select_own on public.staff_clock;
create policy staff_clock_select_own on public.staff_clock
  for select to authenticated
  using (user_id = auth.uid());

revoke insert, update, delete on public.staff_clock from authenticated, anon;
revoke all on public.staff_clock_events from authenticated, anon;
grant select on public.staff_clock to authenticated;

-- Break intervals. Closed when status changes; open row is the current one.
create table if not exists public.assistant_status_spans (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.profiles (id) on delete cascade,
  status     text not null check (status in ('working', 'break', 'off_work')),
  started_at timestamptz not null,
  ended_at   timestamptz
);

create index if not exists assistant_status_spans_user_time
  on public.assistant_status_spans (user_id, started_at desc);

alter table public.assistant_status_spans enable row level security;
revoke all on public.assistant_status_spans from authenticated, anon;

insert into public.assistant_status_spans (user_id, status, started_at)
select s.user_id, s.status, s.status_since
from public.assistant_work_status s
where not exists (
  select 1 from public.assistant_status_spans x
  where x.user_id = s.user_id and x.ended_at is null
);

create or replace function public.set_assistant_status(p_status text)
returns public.assistant_work_status
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_status text := lower(btrim(coalesce(p_status, '')));
  v_row public.assistant_work_status;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    raise exception 'only assistants and managers can set this status'
      using errcode = '42501';
  end if;
  if v_status not in ('working', 'break', 'off_work') then
    raise exception 'status must be Working, Break, or Off Work'
      using errcode = '22023';
  end if;

  perform private.flush_assistant_status(v_me);
  update public.assistant_work_status set
    status = v_status,
    status_since = now(),
    updated_at = now()
  where user_id = v_me
  returning * into v_row;

  update public.assistant_status_spans
  set ended_at = v_row.status_since
  where user_id = v_me and ended_at is null;

  insert into public.assistant_status_spans (user_id, status, started_at)
  values (v_me, v_row.status, v_row.status_since);

  return v_row;
end;
$$;

grant execute on function public.set_assistant_status(text) to authenticated;

create or replace function public.set_staff_clock(p_room uuid, p_clocked_in boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    raise exception 'only assistants and managers can clock in or out'
      using errcode = '42501';
  end if;
  if p_clocked_in is null then
    raise exception 'clock state is required' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.rooms r
    where r.id = p_room
      and r.type = 'agent_workspace'
      and private.is_room_member(p_room, v_me)
  ) then
    raise exception 'clock in and out from an agent group you belong to'
      using errcode = '42501';
  end if;

  insert into public.staff_clock (user_id, clocked_in, updated_at)
  values (v_me, p_clocked_in, now())
  on conflict (user_id) do update
    set clocked_in = excluded.clocked_in,
        updated_at = excluded.updated_at;

  insert into public.staff_clock_events (user_id, room_id, clocked_in)
  values (v_me, p_room, p_clocked_in);

  return p_clocked_in;
end;
$$;

revoke all on function public.set_staff_clock(uuid, boolean) from public, anon;
grant execute on function public.set_staff_clock(uuid, boolean) to authenticated;

create or replace function public.get_my_staff_clock()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select c.clocked_in from public.staff_clock c where c.user_id = auth.uid()),
    true
  )
$$;

revoke all on function public.get_my_staff_clock() from public, anon;
grant execute on function public.get_my_staff_clock() to authenticated;

create or replace function public.list_staff_clock()
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  role text,
  clocked_in boolean,
  work_status text
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  return query
  select
    p.id,
    p.full_name,
    p.public_name,
    p.role,
    coalesce(c.clocked_in, true),
    coalesce(s.status, 'off_work')
  from public.profiles p
  left join public.staff_clock c on c.user_id = p.id
  left join public.assistant_work_status s on s.user_id = p.id
  where p.is_active
    and p.role in ('assistant', 'manager')
  order by p.role, p.full_name;
end;
$$;

revoke all on function public.list_staff_clock() from public, anon;
grant execute on function public.list_staff_clock() to authenticated;

create or replace function public.list_staff_clock_events(
  p_period text default 'today',
  p_day date default null
)
returns table (
  id uuid,
  user_id uuid,
  full_name text,
  public_name text,
  role text,
  room_name text,
  clocked_in boolean,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_period text := lower(btrim(coalesce(p_period, 'today')));
  v_from date;
  v_to date;
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  if v_period = 'custom' then
    if p_day is null then
      raise exception 'pick a date' using errcode = '22023';
    end if;
    v_from := p_day;
    v_to := p_day;
  elsif v_period = 'all' then
    v_from := '2000-01-01'::date;
    v_to := private.shift_day(now());
  elsif v_period in ('today', 'week', 'month') then
    v_from := private.period_start(v_period);
    v_to := private.shift_day(now());
  else
    raise exception 'unknown period' using errcode = '22023';
  end if;

  return query
  select
    e.id,
    e.user_id,
    p.full_name,
    p.public_name,
    p.role,
    r.name,
    e.clocked_in,
    e.created_at
  from public.staff_clock_events e
  join public.profiles p on p.id = e.user_id
  left join public.rooms r on r.id = e.room_id
  where private.shift_day(e.created_at) between v_from and v_to
    and p.role in ('assistant', 'manager')
  order by e.created_at desc
  limit 500;
end;
$$;

revoke all on function public.list_staff_clock_events(text, date) from public, anon;
grant execute on function public.list_staff_clock_events(text, date) to authenticated;

create or replace function public.list_breaks_on_day(p_day date default null)
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  break_minutes integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_day date := coalesce(
    p_day,
    ((now() at time zone 'Europe/Tirane'))::date
  );
  v_start timestamptz := (v_day::timestamp at time zone 'Europe/Tirane');
  v_end timestamptz := v_start + interval '1 day';
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  return query
  select
    p.id,
    p.full_name,
    p.public_name,
    case
      when sum(extract(epoch from (
        least(coalesce(sp.ended_at, now()), v_end)
        - greatest(sp.started_at, v_start)
      ))) <= 0 then 0
      else greatest(1, floor(sum(extract(epoch from (
        least(coalesce(sp.ended_at, now()), v_end)
        - greatest(sp.started_at, v_start)
      ))) / 60.0)::integer)
    end
  from public.assistant_status_spans sp
  join public.profiles p on p.id = sp.user_id
  where sp.status = 'break'
    and p.is_active
    and p.role in ('assistant', 'manager')
    and sp.started_at < v_end
    and coalesce(sp.ended_at, now()) > v_start
  group by p.id, p.full_name, p.public_name
  having sum(extract(epoch from (
    least(coalesce(sp.ended_at, now()), v_end)
    - greatest(sp.started_at, v_start)
  ))) > 0
  order by p.full_name;
end;
$$;

revoke all on function public.list_breaks_on_day(date) from public, anon;
grant execute on function public.list_breaks_on_day(date) to authenticated;

-- Assistants who are clocked out cannot post in an agent group.
-- Managers are not blocked.
create or replace function private.reject_clocked_out_assistant()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if private.current_user_role() = 'assistant'
     and exists (
       select 1 from public.rooms r
       where r.id = new.room_id and r.type = 'agent_workspace'
     )
     and exists (
       select 1 from public.staff_clock c
       where c.user_id = auth.uid() and c.clocked_in = false
     )
  then
    raise exception 'You are clocked out' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists messages_reject_clocked_out on public.messages;
create trigger messages_reject_clocked_out
  before insert on public.messages
  for each row
  execute function private.reject_clocked_out_assistant();

do $$
begin
  alter publication supabase_realtime add table public.staff_clock;
exception
  when duplicate_object then null;
  when undefined_object then null;
  when insufficient_privilege then null;
end $$;

notify pgrst, 'reload schema';
