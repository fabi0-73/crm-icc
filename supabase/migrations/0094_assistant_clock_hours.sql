-- Clock-in / clock-out hours for assistants, in Europe/Tirane calendar
-- days (midnight to midnight, DST included). Weekly goals and per-day
-- break limits sit beside the existing clock and Working / Break / Off Work
-- tools. Those functions are not replaced.
--
-- Working time is the union of clocked-in sessions, minus Break that
-- overlaps them. A session that runs past midnight stays one block of
-- hours on the Albanian day it started. An open session runs until now.
-- Going offline writes a clock-out and does not change Working / Break /
-- Off Work.

create or replace function private.tirane_day(p_at timestamptz)
returns date
language sql
immutable
as $$
  select (p_at at time zone 'Europe/Tirane')::date
$$;

alter function private.tirane_day(timestamptz) owner to postgres;

create or replace function private.tirane_day_start(p_day date)
returns timestamptz
language sql
immutable
as $$
  select (p_day::timestamp at time zone 'Europe/Tirane')
$$;

alter function private.tirane_day_start(date) owner to postgres;

create or replace function private.overlap_seconds(
  a0 timestamptz, a1 timestamptz, b0 timestamptz, b1 timestamptz
)
returns numeric
language sql
immutable
as $$
  select greatest(
    0,
    extract(epoch from (least(a1, b1) - greatest(a0, b0)))
  )
$$;

alter function private.overlap_seconds(timestamptz, timestamptz, timestamptz, timestamptz)
  owner to postgres;

create or replace function private.merged_clock_spans(p_user uuid, p_until timestamptz)
returns table (started_at timestamptz, ended_at timestamptz)
language plpgsql
stable
as $$
declare
  rec record;
  v_room uuid;
  v_open timestamptz;
  starts timestamptz[] := '{}';
  ends timestamptz[] := '{}';
  ms timestamptz;
  me timestamptz;
begin
  for rec in
    select e.room_id, e.clocked_in, e.created_at
    from public.staff_clock_events e
    where e.user_id = p_user
    order by e.room_id nulls first, e.created_at, e.id
  loop
    if v_room is distinct from rec.room_id then
      if v_open is not null then
        starts := starts || v_open;
        ends := ends || p_until;
      end if;
      v_room := rec.room_id;
      v_open := null;
    end if;
    if rec.created_at >= p_until then
      continue;
    end if;
    if rec.clocked_in then
      if v_open is null then
        v_open := rec.created_at;
      end if;
    elsif v_open is not null and rec.created_at > v_open then
      starts := starts || v_open;
      ends := ends || rec.created_at;
      v_open := null;
    else
      v_open := null;
    end if;
  end loop;
  if v_open is not null and v_open < p_until then
    starts := starts || v_open;
    ends := ends || p_until;
  end if;

  for rec in
    select u.started_at as s, u.ended_at as e
    from unnest(starts, ends) as u(started_at, ended_at)
    where u.ended_at > u.started_at
    order by u.started_at, u.ended_at
  loop
    if ms is null then
      ms := rec.s;
      me := rec.e;
    elsif rec.s <= me then
      if rec.e > me then
        me := rec.e;
      end if;
    else
      started_at := ms;
      ended_at := me;
      return next;
      ms := rec.s;
      me := rec.e;
    end if;
  end loop;
  if ms is not null then
    started_at := ms;
    ended_at := me;
    return next;
  end if;
end;
$$;

alter function private.merged_clock_spans(uuid, timestamptz) owner to postgres;

create or replace function private.merged_break_spans(p_user uuid, p_until timestamptz)
returns table (started_at timestamptz, ended_at timestamptz)
language plpgsql
stable
as $$
declare
  rec record;
  ms timestamptz;
  me timestamptz;
  v_end timestamptz;
begin
  for rec in
    select sp.started_at as s, least(coalesce(sp.ended_at, p_until), p_until) as e
    from public.assistant_status_spans sp
    where sp.user_id = p_user
      and sp.status = 'break'
      and sp.started_at < p_until
    order by sp.started_at, sp.id
  loop
    v_end := rec.e;
    if v_end <= rec.s then
      continue;
    end if;
    if ms is null then
      ms := rec.s;
      me := v_end;
    elsif rec.s <= me then
      if v_end > me then
        me := v_end;
      end if;
    else
      started_at := ms;
      ended_at := me;
      return next;
      ms := rec.s;
      me := v_end;
    end if;
  end loop;
  if ms is not null then
    started_at := ms;
    ended_at := me;
    return next;
  end if;
end;
$$;

alter function private.merged_break_spans(uuid, timestamptz) owner to postgres;

-- Whole sessions that start in [p_from, p_to). A shift that crosses
-- midnight is not split: all of it counts on the day it started.
-- Overlapping Break is removed. The end may fall after p_to.
create or replace function private.clock_work_seconds(
  p_user uuid,
  p_from timestamptz,
  p_to timestamptz
)
returns integer
language plpgsql
stable
as $$
declare
  c record;
  b record;
  v_secs numeric := 0;
  v_break numeric;
  v_cap timestamptz := now();
  v_closed timestamptz := private.clock_closed_at(p_user);
begin
  if p_to <= p_from then
    return 0;
  end if;
  -- A stale "still here" mark ends an open session. A later clock event
  -- (they came back and clocked) keeps the real punches.
  if v_closed is not null and not exists (
    select 1
    from public.staff_clock_events e
    where e.user_id = p_user
      and e.created_at > v_closed
  ) then
    v_cap := least(v_cap, v_closed);
  end if;
  for c in
    select * from private.merged_clock_spans(p_user, v_cap)
  loop
    if c.started_at < p_from or c.started_at >= p_to or c.ended_at <= c.started_at then
      continue;
    end if;
    v_break := 0;
    for b in
      select * from private.merged_break_spans(p_user, v_cap)
    loop
      v_break := v_break + private.overlap_seconds(
        c.started_at, c.ended_at, b.started_at, b.ended_at
      );
    end loop;
    v_secs := v_secs + private.overlap_seconds(
      c.started_at, c.ended_at, c.started_at, c.ended_at
    ) - v_break;
  end loop;
  if v_secs < 0 then
    v_secs := 0;
  end if;
  return floor(v_secs)::integer;
end;
$$;

alter function private.clock_work_seconds(uuid, timestamptz, timestamptz) owner to postgres;

create or replace function private.break_seconds(
  p_user uuid,
  p_from timestamptz,
  p_to timestamptz
)
returns integer
language plpgsql
stable
as $$
declare
  b record;
  v_secs numeric := 0;
  v_until timestamptz := least(p_to, now());
begin
  if p_to <= p_from then
    return 0;
  end if;
  for b in
    select * from private.merged_break_spans(p_user, v_until)
  loop
    v_secs := v_secs + private.overlap_seconds(p_from, p_to, b.started_at, b.ended_at);
  end loop;
  return floor(greatest(v_secs, 0))::integer;
end;
$$;

alter function private.break_seconds(uuid, timestamptz, timestamptz) owner to postgres;

-- Hours on Tirane calendar days whose ISO weekday is inside [p_start_dow, p_end_dow].
create or replace function private.clock_work_seconds_on_days(
  p_user uuid,
  p_from date,
  p_to date,
  p_start_dow integer,
  p_end_dow integer
)
returns integer
language plpgsql
stable
as $$
declare
  d date;
  v_secs integer := 0;
begin
  if p_to < p_from or p_start_dow is null or p_end_dow is null then
    return 0;
  end if;
  d := p_from;
  while d <= p_to loop
    if extract(isodow from d)::integer between p_start_dow and p_end_dow then
      v_secs := v_secs + private.clock_work_seconds(
        p_user,
        private.tirane_day_start(d),
        private.tirane_day_start(d + 1)
      );
    end if;
    d := d + 1;
  end loop;
  return v_secs;
end;
$$;

alter function private.clock_work_seconds_on_days(uuid, date, date, integer, integer)
  owner to postgres;

create or replace function private.assert_clock_supervisor()
returns void
language plpgsql
stable
as $$
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;
end;
$$;

alter function private.assert_clock_supervisor() owner to postgres;

create or replace function private.hour_period_bounds(
  p_period text,
  p_day date,
  out d0 date,
  out d1 date
)
language plpgsql
stable
as $$
declare
  v_period text := lower(btrim(coalesce(p_period, 'today')));
  v_today date := private.tirane_day(now());
begin
  if v_period = 'custom' then
    if p_day is null then
      raise exception 'pick a date' using errcode = '22023';
    end if;
    d0 := p_day;
    d1 := p_day;
  elsif v_period = 'today' then
    d0 := v_today;
    d1 := v_today;
  elsif v_period = 'week' then
    d0 := v_today - (extract(isodow from v_today)::integer - 1);
    d1 := d0 + 6;
  elsif v_period = 'month' then
    d0 := date_trunc('month', v_today::timestamp)::date;
    d1 := (date_trunc('month', v_today::timestamp) + interval '1 month' - interval '1 day')::date;
  elsif v_period = 'all' then
    select least(coalesce(min(private.tirane_day(e.created_at)), v_today), v_today)
      into d0
    from public.staff_clock_events e
    join public.profiles p on p.id = e.user_id and p.role = 'assistant';
    d0 := coalesce(d0, v_today);
    d1 := v_today;
  else
    raise exception 'unknown period' using errcode = '22023';
  end if;
end;
$$;

alter function private.hour_period_bounds(text, date) owner to postgres;

create table if not exists public.assistant_week_goals (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  start_dow smallint not null check (start_dow between 1 and 7),
  end_dow smallint not null check (end_dow between 1 and 7),
  goal_minutes integer not null check (goal_minutes > 0 and goal_minutes <= 168 * 60),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id),
  check (end_dow >= start_dow)
);

create table if not exists public.assistant_break_limits (
  user_id uuid not null references public.profiles (id) on delete cascade,
  day date not null,
  limit_minutes integer not null check (limit_minutes >= 0 and limit_minutes <= 24 * 60),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id),
  primary key (user_id, day)
);

alter table public.assistant_week_goals enable row level security;
alter table public.assistant_break_limits enable row level security;
revoke all on public.assistant_week_goals from public, anon, authenticated;
revoke all on public.assistant_break_limits from public, anon, authenticated;

create or replace function public.list_assistant_hour_board(
  p_period text default 'today',
  p_day date default null
)
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  period_work_seconds integer,
  week_counted_seconds integer,
  goal_minutes integer,
  goal_start_dow smallint,
  goal_end_dow smallint,
  break_day date,
  break_used_seconds integer,
  break_limit_minutes integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  bounds record;
  v_today date := private.tirane_day(now());
  v_week0 date;
  v_break_day date;
  r record;
begin
  perform private.assert_clock_supervisor();
  select * into bounds from private.hour_period_bounds(p_period, p_day);
  v_week0 := v_today - (extract(isodow from v_today)::integer - 1);
  if lower(btrim(coalesce(p_period, 'today'))) in ('today', 'custom') then
    v_break_day := bounds.d0;
  else
    v_break_day := v_today;
  end if;

  for r in
    select p.id, p.full_name, p.public_name, g.goal_minutes, g.start_dow, g.end_dow, bl.limit_minutes
    from public.profiles p
    left join public.assistant_week_goals g on g.user_id = p.id
    left join public.assistant_break_limits bl
      on bl.user_id = p.id and bl.day = v_break_day
    where p.is_active and p.role = 'assistant'
    order by p.full_name
  loop
    user_id := r.id;
    full_name := r.full_name;
    public_name := r.public_name;
    period_work_seconds := private.clock_work_seconds(
      r.id,
      private.tirane_day_start(bounds.d0),
      private.tirane_day_start(bounds.d1 + 1)
    );
    if r.goal_minutes is null then
      week_counted_seconds := private.clock_work_seconds(
        r.id,
        private.tirane_day_start(v_week0),
        private.tirane_day_start(v_week0 + 7)
      );
    else
      week_counted_seconds := private.clock_work_seconds_on_days(
        r.id, v_week0, v_week0 + 6, r.start_dow, r.end_dow
      );
    end if;
    goal_minutes := r.goal_minutes;
    goal_start_dow := r.start_dow;
    goal_end_dow := r.end_dow;
    break_day := v_break_day;
    break_used_seconds := private.break_seconds(
      r.id,
      private.tirane_day_start(v_break_day),
      private.tirane_day_start(v_break_day + 1)
    );
    break_limit_minutes := r.limit_minutes;
    return next;
  end loop;
end;
$$;

alter function public.list_assistant_hour_board(text, date) owner to postgres;
revoke all on function public.list_assistant_hour_board(text, date) from public, anon;
grant execute on function public.list_assistant_hour_board(text, date) to authenticated;

create or replace function public.list_assistant_hour_days(
  p_period text default 'today',
  p_day date default null
)
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  day date,
  work_seconds integer,
  break_seconds integer,
  break_limit_minutes integer,
  goal_minutes integer,
  goal_start_dow smallint,
  goal_end_dow smallint
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  bounds record;
  r record;
  d date;
  v_period text := lower(btrim(coalesce(p_period, 'today')));
  v_keep boolean;
begin
  perform private.assert_clock_supervisor();
  select * into bounds from private.hour_period_bounds(p_period, p_day);

  for r in
    select p.id, p.full_name, p.public_name, g.goal_minutes, g.start_dow, g.end_dow
    from public.profiles p
    left join public.assistant_week_goals g on g.user_id = p.id
    where p.is_active and p.role = 'assistant'
    order by p.full_name
  loop
    d := bounds.d0;
    while d <= bounds.d1 loop
      work_seconds := private.clock_work_seconds(
        r.id,
        private.tirane_day_start(d),
        private.tirane_day_start(d + 1)
      );
      break_seconds := private.break_seconds(
        r.id,
        private.tirane_day_start(d),
        private.tirane_day_start(d + 1)
      );
      break_limit_minutes := null;
      select bl.limit_minutes into break_limit_minutes
      from public.assistant_break_limits bl
      where bl.user_id = r.id and bl.day = d;
      v_keep := v_period <> 'all'
        or work_seconds > 0
        or break_seconds > 0
        or break_limit_minutes is not null;
      if v_keep then
        user_id := r.id;
        full_name := r.full_name;
        public_name := r.public_name;
        day := d;
        goal_minutes := r.goal_minutes;
        goal_start_dow := r.start_dow;
        goal_end_dow := r.end_dow;
        return next;
      end if;
      d := d + 1;
    end loop;
  end loop;
end;
$$;

alter function public.list_assistant_hour_days(text, date) owner to postgres;
revoke all on function public.list_assistant_hour_days(text, date) from public, anon;
grant execute on function public.list_assistant_hour_days(text, date) to authenticated;

create or replace function private.assert_assistant_target(p_user uuid)
returns void
language plpgsql
stable
as $$
begin
  perform private.assert_clock_supervisor();
  if not exists (
    select 1 from public.profiles p
    where p.id = p_user and p.role = 'assistant' and p.is_active
  ) then
    raise exception 'assistant not found' using errcode = '22023';
  end if;
end;
$$;

alter function private.assert_assistant_target(uuid) owner to postgres;

create or replace function public.set_assistant_week_goal(
  p_user uuid,
  p_start_dow integer,
  p_end_dow integer,
  p_hours numeric
)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_minutes integer;
begin
  perform private.assert_assistant_target(p_user);
  if p_start_dow is null or p_end_dow is null
     or p_start_dow < 1 or p_start_dow > 7
     or p_end_dow < 1 or p_end_dow > 7
     or p_end_dow < p_start_dow then
    raise exception 'pick a day range from Monday forward' using errcode = '22023';
  end if;
  if p_hours is null or p_hours <= 0 or p_hours > 168 then
    raise exception 'goal hours must be between 0 and 168' using errcode = '22023';
  end if;
  v_minutes := round(p_hours * 60)::integer;
  insert into public.assistant_week_goals (
    user_id, start_dow, end_dow, goal_minutes, updated_at, updated_by
  )
  values (p_user, p_start_dow, p_end_dow, v_minutes, now(), auth.uid())
  on conflict (user_id) do update
    set start_dow = excluded.start_dow,
        end_dow = excluded.end_dow,
        goal_minutes = excluded.goal_minutes,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by;
end;
$$;

alter function public.set_assistant_week_goal(uuid, integer, integer, numeric) owner to postgres;
revoke all on function public.set_assistant_week_goal(uuid, integer, integer, numeric) from public, anon;
grant execute on function public.set_assistant_week_goal(uuid, integer, integer, numeric) to authenticated;

create or replace function public.clear_assistant_week_goal(p_user uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform private.assert_assistant_target(p_user);
  delete from public.assistant_week_goals where user_id = p_user;
end;
$$;

alter function public.clear_assistant_week_goal(uuid) owner to postgres;
revoke all on function public.clear_assistant_week_goal(uuid) from public, anon;
grant execute on function public.clear_assistant_week_goal(uuid) to authenticated;

create or replace function public.set_assistant_break_limit(
  p_user uuid,
  p_day date,
  p_minutes integer
)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform private.assert_assistant_target(p_user);
  if p_day is null then
    raise exception 'pick a date' using errcode = '22023';
  end if;
  if p_minutes is null or p_minutes < 0 or p_minutes > 24 * 60 then
    raise exception 'break limit must be from 0 to 1440 minutes' using errcode = '22023';
  end if;
  insert into public.assistant_break_limits (
    user_id, day, limit_minutes, updated_at, updated_by
  )
  values (p_user, p_day, p_minutes, now(), auth.uid())
  on conflict (user_id, day) do update
    set limit_minutes = excluded.limit_minutes,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by;
end;
$$;

alter function public.set_assistant_break_limit(uuid, date, integer) owner to postgres;
revoke all on function public.set_assistant_break_limit(uuid, date, integer) from public, anon;
grant execute on function public.set_assistant_break_limit(uuid, date, integer) to authenticated;

create or replace function public.clear_assistant_break_limit(p_user uuid, p_day date)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform private.assert_assistant_target(p_user);
  delete from public.assistant_break_limits
  where user_id = p_user and day = p_day;
end;
$$;

alter function public.clear_assistant_break_limit(uuid, date) owner to postgres;
revoke all on function public.clear_assistant_break_limit(uuid, date) from public, anon;
grant execute on function public.clear_assistant_break_limit(uuid, date) to authenticated;

-- Last tab closed: end open clock sessions. Work status is left alone.
create or replace function public.close_my_open_clocks()
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  rec record;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;

  for rec in
    select e.room_id
    from (
      select distinct on (e.room_id) e.room_id, e.clocked_in
      from public.staff_clock_events e
      where e.user_id = v_me
        and e.room_id is not null
      order by e.room_id, e.created_at desc, e.id desc
    ) e
    where e.clocked_in
  loop
    insert into public.staff_clock_events (user_id, room_id, clocked_in)
    values (v_me, rec.room_id, false);

    insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
    values (v_me, rec.room_id, false, now())
    on conflict (user_id, room_id) do update
      set clocked_in = false,
          updated_at = excluded.updated_at;
  end loop;
end;
$$;

alter function public.close_my_open_clocks() owner to postgres;
revoke all on function public.close_my_open_clocks() from public, anon;
grant execute on function public.close_my_open_clocks() to authenticated;

create index if not exists staff_clock_events_by_user_room
  on public.staff_clock_events (user_id, room_id, created_at);

-- Last seen while a tab is open, and the moment the last tab closed.
-- A refresh clears the pending close before it counts. A real disconnect
-- ends the open clock at that moment and does not change work status.
create table if not exists public.assistant_clock_presence (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  last_seen_at timestamptz not null,
  pending_close_at timestamptz
);

alter table public.assistant_clock_presence enable row level security;
revoke all on public.assistant_clock_presence from public, anon, authenticated;

create or replace function private.clock_closed_at(p_user uuid)
returns timestamptz
language sql
stable
as $$
  select case
    when p.pending_close_at is not null
         and p.pending_close_at <= now() - interval '30 seconds'
         and p.last_seen_at <= p.pending_close_at + interval '5 seconds'
      then p.pending_close_at
    when p.last_seen_at <= now() - interval '3 minutes'
      then p.last_seen_at
    else null
  end
  from public.assistant_clock_presence p
  where p.user_id = p_user
$$;

alter function private.clock_closed_at(uuid) owner to postgres;

create or replace function public.note_my_clock_close()
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;
  insert into public.assistant_clock_presence (user_id, last_seen_at, pending_close_at)
  values (v_me, now(), now())
  on conflict (user_id) do update
    set pending_close_at = coalesce(
      public.assistant_clock_presence.pending_close_at,
      excluded.pending_close_at
    );
end;
$$;

alter function public.note_my_clock_close() owner to postgres;
revoke all on function public.note_my_clock_close() from public, anon;
grant execute on function public.note_my_clock_close() to authenticated;

create or replace function public.sweep_stale_clocks()
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  u record;
  rec record;
  v_close timestamptz;
begin
  if auth.uid() is null then
    return;
  end if;
  for u in
    select p.user_id
    from public.assistant_clock_presence p
    join public.profiles pr on pr.id = p.user_id
    where pr.role in ('assistant', 'manager')
  loop
    v_close := private.clock_closed_at(u.user_id);
    if v_close is null then
      continue;
    end if;
    if exists (
      select 1
      from public.staff_clock_events e
      where e.user_id = u.user_id
        and e.created_at > v_close
    ) then
      update public.assistant_clock_presence
      set pending_close_at = null
      where user_id = u.user_id;
      continue;
    end if;

    for rec in
      select e.room_id
      from (
        select distinct on (e.room_id) e.room_id, e.clocked_in, e.created_at
        from public.staff_clock_events e
        where e.user_id = u.user_id
          and e.room_id is not null
        order by e.room_id, e.created_at desc, e.id desc
      ) e
      where e.clocked_in
        and e.created_at <= v_close
    loop
      insert into public.staff_clock_events (user_id, room_id, clocked_in, created_at)
      values (u.user_id, rec.room_id, false, v_close);

      insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
      values (u.user_id, rec.room_id, false, v_close)
      on conflict (user_id, room_id) do update
        set clocked_in = false,
            updated_at = excluded.updated_at
        where public.staff_clock.updated_at <= excluded.updated_at;
    end loop;

    update public.assistant_clock_presence
    set pending_close_at = null
    where user_id = u.user_id;
  end loop;
end;
$$;

alter function public.sweep_stale_clocks() owner to postgres;
revoke all on function public.sweep_stale_clocks() from public, anon;
grant execute on function public.sweep_stale_clocks() to authenticated;

create or replace function public.touch_my_clock_presence()
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;
  insert into public.assistant_clock_presence (user_id, last_seen_at, pending_close_at)
  values (v_me, now(), null)
  on conflict (user_id) do update
    set last_seen_at = excluded.last_seen_at,
        pending_close_at = null;
  perform public.sweep_stale_clocks();
end;
$$;

alter function public.touch_my_clock_presence() owner to postgres;
revoke all on function public.touch_my_clock_presence() from public, anon;
grant execute on function public.touch_my_clock_presence() to authenticated;

notify pgrst, 'reload schema';
