-- Office clock: hours + status for assistants/managers.
-- Group staff_clock stays for typing access only (no Working/Off Work).
-- Eastern (America/New_York) day/week for hours and break budgets.
-- Daily work hours (4–16, default 8) drive break minutes; shift end removed.

-- ---------- Office clock tables ----------
create table if not exists public.office_clock (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  clocked_in boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists public.office_clock_events (
  id bigserial primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  clocked_in boolean not null,
  created_at timestamptz not null default now()
);

create index if not exists office_clock_events_by_user
  on public.office_clock_events (user_id, created_at, id);

alter table public.office_clock enable row level security;
alter table public.office_clock_events enable row level security;
revoke all on public.office_clock from public, anon, authenticated;
revoke all on public.office_clock_events from public, anon, authenticated;
grant select on public.office_clock to authenticated;
grant select on public.office_clock_events to authenticated;

create table if not exists public.assistant_day_work_hours (
  user_id uuid not null references public.profiles (id) on delete cascade,
  day date not null,
  hours integer not null check (hours between 4 and 16),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id),
  primary key (user_id, day)
);

alter table public.assistant_day_work_hours enable row level security;
revoke all on public.assistant_day_work_hours from public, anon, authenticated;

create table if not exists public.office_shift_end_notices (
  user_id uuid not null references public.profiles (id) on delete cascade,
  day date not null,
  notified_at timestamptz not null default now(),
  primary key (user_id, day)
);

alter table public.office_shift_end_notices enable row level security;
revoke all on public.office_shift_end_notices from public, anon, authenticated;

-- ---------- Eastern day helpers ----------
create or replace function private.eastern_day(p_at timestamptz)
returns date
language sql
stable
as $$
  select (p_at at time zone 'America/New_York')::date
$$;

alter function private.eastern_day(timestamptz) owner to postgres;

create or replace function private.eastern_day_start(p_day date)
returns timestamptz
language sql
stable
as $$
  select (p_day::timestamp at time zone 'America/New_York')
$$;

alter function private.eastern_day_start(date) owner to postgres;

-- Alias hour helpers onto Eastern (call sites that still say tirane_*)
create or replace function private.tirane_day(p_at timestamptz)
returns date
language sql
stable
as $$
  select private.eastern_day(p_at)
$$;

create or replace function private.tirane_day_start(p_day date)
returns timestamptz
language sql
stable
as $$
  select private.eastern_day_start(p_day)
$$;

-- Roster period windows also use Eastern midnight days
create or replace function private.shift_day(p_at timestamptz)
returns date
language sql
stable
as $$
  select private.eastern_day(p_at)
$$;

create or replace function private.shift_day_start(p_day date)
returns timestamptz
language sql
stable
as $$
  select private.eastern_day_start(p_day)
$$;

-- ---------- Work hours + break formula ----------
create or replace function private.break_minutes_for_work_hours(p_hours integer)
returns integer
language sql
immutable
as $$
  select case p_hours
    when 4 then 35
    when 5 then 40
    when 6 then 50
    when 7 then 55
    when 8 then 65
    when 9 then 75
    when 10 then 80
    when 11 then 90
    when 12 then 100
    when 13 then 110
    when 14 then 120
    when 15 then 125
    when 16 then 130
    else null
  end
$$;

alter function private.break_minutes_for_work_hours(integer) owner to postgres;

create or replace function private.day_work_hours(p_user uuid, p_day date)
returns integer
language sql
stable
as $$
  select coalesce(
    (select h.hours from public.assistant_day_work_hours h
     where h.user_id = p_user and h.day = p_day),
    8
  )
$$;

alter function private.day_work_hours(uuid, date) owner to postgres;

create or replace function private.daily_break_limit_minutes(p_user uuid)
returns integer
language sql
stable
as $$
  select private.break_minutes_for_work_hours(
    private.day_work_hours(p_user, private.eastern_day(now()))
  )
$$;

alter function private.daily_break_limit_minutes(uuid) owner to postgres;

-- ---------- Hours from office clock events ----------
create or replace function private.merged_clock_spans(p_user uuid, p_until timestamptz)
returns table (started_at timestamptz, ended_at timestamptz)
language plpgsql
stable
as $$
declare
  rec record;
  v_open timestamptz;
begin
  for rec in
    select e.clocked_in, e.created_at
    from public.office_clock_events e
    where e.user_id = p_user
      and e.created_at < p_until
    order by e.created_at, e.id
  loop
    if rec.clocked_in then
      if v_open is null then
        v_open := rec.created_at;
      end if;
    elsif v_open is not null and rec.created_at > v_open then
      started_at := v_open;
      ended_at := rec.created_at;
      return next;
      v_open := null;
    else
      v_open := null;
    end if;
  end loop;
  if v_open is not null and v_open < p_until then
    started_at := v_open;
    ended_at := p_until;
    return next;
  end if;
end;
$$;

alter function private.merged_clock_spans(uuid, timestamptz) owner to postgres;

create or replace function private.is_office_clocked_in(p_user uuid)
returns boolean
language sql
stable
as $$
  select coalesce(
    (select c.clocked_in from public.office_clock c where c.user_id = p_user),
    false
  )
$$;

alter function private.is_office_clocked_in(uuid) owner to postgres;

-- Break rules / manager gate: office clock, not group staff_clock
create or replace function private.is_clocked_in_anywhere(p_user uuid)
returns boolean
language sql
stable
as $$
  select private.is_office_clocked_in(p_user)
$$;

alter function private.is_clocked_in_anywhere(uuid) owner to postgres;

create or replace function private.manager_is_clocked_in(p_user uuid)
returns boolean
language sql
stable
as $$
  select private.is_office_clocked_in(p_user)
$$;

alter function private.manager_is_clocked_in(uuid) owner to postgres;

-- No silent group default-in for break sessions
create or replace function private.ensure_default_clock_session(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  return;
end;
$$;

alter function private.ensure_default_clock_session(uuid) owner to postgres;

create or replace function private.current_open_shift_started_at(p_user uuid)
returns timestamptz
language plpgsql
stable
as $$
declare
  c record;
begin
  if not private.is_office_clocked_in(p_user) then
    return null;
  end if;
  for c in
    select * from private.merged_clock_spans(p_user, now())
    order by started_at desc
  loop
    if c.ended_at >= now() and c.started_at < now() then
      return c.started_at;
    end if;
  end loop;
  return null;
end;
$$;

alter function private.current_open_shift_started_at(uuid) owner to postgres;

-- ---------- set_office_clock ----------
create or replace function public.set_office_clock(p_clocked_in boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_was boolean;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    raise exception 'only assistants and managers can use the office clock'
      using errcode = '42501';
  end if;
  if p_clocked_in is null then
    raise exception 'clock state is required' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(871002, hashtext(v_me::text));

  select c.clocked_in into v_was
  from public.office_clock c
  where c.user_id = v_me;
  if not found then
    v_was := false;
  end if;

  if p_clocked_in and v_was then
    return true;
  end if;
  if not p_clocked_in and not v_was then
    return false;
  end if;

  insert into public.office_clock (user_id, clocked_in, updated_at)
  values (v_me, p_clocked_in, now())
  on conflict (user_id) do update
    set clocked_in = excluded.clocked_in,
        updated_at = excluded.updated_at;

  insert into public.office_clock_events (user_id, clocked_in)
  values (v_me, p_clocked_in);

  if p_clocked_in then
    perform public.set_assistant_status('working');
  else
    perform public.set_assistant_status('off_work');
  end if;

  return p_clocked_in;
end;
$$;

alter function public.set_office_clock(boolean) owner to postgres;
revoke all on function public.set_office_clock(boolean) from public, anon;
grant execute on function public.set_office_clock(boolean) to authenticated;

create or replace function public.get_my_office_clock()
returns table (
  clocked_in boolean,
  updated_at timestamptz,
  day_work_hours integer,
  day_break_minutes integer,
  day_work_seconds integer,
  day_goal_seconds integer,
  shift_ended_notice boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_day date;
  v_hours integer;
  v_worked integer;
  v_goal integer;
  v_notice boolean := false;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;
  v_day := private.eastern_day(now());
  v_hours := private.day_work_hours(v_me, v_day);
  v_goal := v_hours * 3600;
  v_worked := private.clock_work_seconds(
    v_me,
    private.eastern_day_start(v_day),
    private.eastern_day_start(v_day + 1)
  );
  if v_worked >= v_goal then
    v_notice := not exists (
      select 1 from public.office_shift_end_notices n
      where n.user_id = v_me and n.day = v_day
    );
  end if;

  return query
  select
    private.is_office_clocked_in(v_me),
    (select c.updated_at from public.office_clock c where c.user_id = v_me),
    v_hours,
    private.break_minutes_for_work_hours(v_hours),
    v_worked,
    v_goal,
    v_notice;
end;
$$;

alter function public.get_my_office_clock() owner to postgres;
revoke all on function public.get_my_office_clock() from public, anon;
grant execute on function public.get_my_office_clock() to authenticated;

create or replace function public.ack_office_shift_ended_notice()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_day date := private.eastern_day(now());
begin
  if v_me is null then
    return;
  end if;
  insert into public.office_shift_end_notices (user_id, day, notified_at)
  values (v_me, v_day, now())
  on conflict (user_id, day) do nothing;
end;
$$;

alter function public.ack_office_shift_ended_notice() owner to postgres;
revoke all on function public.ack_office_shift_ended_notice() from public, anon;
grant execute on function public.ack_office_shift_ended_notice() to authenticated;

-- Group clock: typing only — no status change
create or replace function public.set_staff_clock(p_room uuid, p_clocked_in boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_body text;
  v_default_in boolean := v_role <> 'manager';
  v_was_in boolean;
  v_has_row boolean := false;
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

  perform pg_advisory_xact_lock(871001, hashtext(v_me::text));

  select c.clocked_in
  into v_was_in
  from public.staff_clock c
  where c.user_id = v_me
    and c.room_id = p_room;
  v_has_row := found;
  if not v_has_row then
    v_was_in := v_default_in;
  end if;
  v_body := case when p_clocked_in then 'Clocking in!' else 'Clocked out!' end;

  if p_clocked_in then
    if v_was_in then
      return true;
    end if;

    insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
    values (v_me, p_room, true, now())
    on conflict (user_id, room_id) do update
      set clocked_in = true,
          updated_at = excluded.updated_at;

    insert into public.staff_clock_events (user_id, room_id, clocked_in)
    values (v_me, p_room, true);

    insert into public.messages (room_id, sender_id, kind, body, metadata)
    values (
      p_room,
      v_me,
      'text',
      v_body,
      jsonb_build_object('event', 'clock', 'clocked_in', true)
    );
  else
    if not v_was_in then
      return false;
    end if;

    insert into public.messages (room_id, sender_id, kind, body, metadata)
    values (
      p_room,
      v_me,
      'text',
      v_body,
      jsonb_build_object('event', 'clock', 'clocked_in', false)
    );

    insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
    values (v_me, p_room, false, now())
    on conflict (user_id, room_id) do update
      set clocked_in = false,
          updated_at = excluded.updated_at;

    insert into public.staff_clock_events (user_id, room_id, clocked_in)
    values (v_me, p_room, false);
  end if;

  return p_clocked_in;
end;
$$;

alter function public.set_staff_clock(uuid, boolean) owner to postgres;
revoke all on function public.set_staff_clock(uuid, boolean) from public, anon;
grant execute on function public.set_staff_clock(uuid, boolean) to authenticated;

notify pgrst, 'reload schema';
