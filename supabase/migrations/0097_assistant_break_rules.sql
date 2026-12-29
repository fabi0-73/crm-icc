-- Shift break rules for assistants.
-- Work time for the 2h main-break gate = clocked-in minus Break (same as Clock hours).
-- Standing / per-day shift end in Europe/Tirane. Server blocks illegal Break
-- starts and auto-returns to Working at max length.

-- ---------- Settings ----------
create table if not exists public.assistant_shift_ends (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  end_time time not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id)
);

create table if not exists public.assistant_shift_end_overrides (
  user_id uuid not null references public.profiles (id) on delete cascade,
  day date not null,
  end_time time not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id),
  primary key (user_id, day)
);

create table if not exists public.assistant_break_rule_state (
  user_id uuid not null references public.profiles (id) on delete cascade,
  shift_started_at timestamptz not null,
  day date not null,
  main_unlocked_at timestamptz,
  main_deadline_at timestamptz,
  main_status text not null default 'pending'
    check (main_status in ('pending', 'available', 'taken', 'missed', 'n_a')),
  main_started_at timestamptz,
  current_break_kind text
    check (current_break_kind is null or current_break_kind in ('main', 'short')),
  last_break_ended_at timestamptz,
  last_break_kind text
    check (last_break_kind is null or last_break_kind in ('main', 'short')),
  last_break_seconds integer,
  effective_cap_minutes integer,
  updated_at timestamptz not null default now(),
  primary key (user_id, shift_started_at)
);

alter table public.assistant_shift_ends enable row level security;
alter table public.assistant_shift_end_overrides enable row level security;
alter table public.assistant_break_rule_state enable row level security;
revoke all on public.assistant_shift_ends from public, anon, authenticated;
revoke all on public.assistant_shift_end_overrides from public, anon, authenticated;
revoke all on public.assistant_break_rule_state from public, anon, authenticated;

create index if not exists assistant_break_rule_state_user_day
  on public.assistant_break_rule_state (user_id, day);

-- ---------- Constants / small helpers ----------
create or replace function private.break_rule_main_work_seconds()
returns integer language sql immutable as $$ select 7200 $$;

create or replace function private.break_rule_main_window_seconds()
returns integer language sql immutable as $$ select 4800 $$;

create or replace function private.break_rule_main_max_seconds()
returns integer language sql immutable as $$ select 1800 $$;

create or replace function private.break_rule_short_max_seconds()
returns integer language sql immutable as $$ select 900 $$;

create or replace function private.break_rule_short_soft_seconds()
returns integer language sql immutable as $$ select 600 $$;

create or replace function private.break_rule_cutoff_before_end_seconds()
returns integer language sql immutable as $$ select 5400 $$;

create or replace function private.break_rule_miss_cap_minutes()
returns integer language sql immutable as $$ select 40 $$;

create or replace function private.break_rule_main_reserve_minutes()
returns integer language sql immutable as $$ select 30 $$;

-- Elapsed clocked-in seconds in [p_from, p_to), minus overlapping Break.
-- Overlap clip (not whole-session-on-start-day) for in-shift progress.
create or replace function private.shift_work_seconds(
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
  a0 timestamptz;
  a1 timestamptz;
  v_secs numeric := 0;
  v_break numeric;
  v_until timestamptz := least(p_to, now());
  v_closed timestamptz := private.clock_closed_at(p_user);
begin
  if p_to <= p_from then
    return 0;
  end if;
  if v_closed is not null and not exists (
    select 1 from public.staff_clock_events e
    where e.user_id = p_user and e.created_at > v_closed
  ) then
    v_until := least(v_until, v_closed);
  end if;
  for c in
    select * from private.merged_clock_spans(p_user, v_until)
  loop
    a0 := greatest(c.started_at, p_from);
    a1 := least(c.ended_at, v_until, p_to);
    if a1 <= a0 then
      continue;
    end if;
    v_break := 0;
    for b in
      select * from private.merged_break_spans(p_user, v_until)
    loop
      v_break := v_break + private.overlap_seconds(a0, a1, b.started_at, b.ended_at);
    end loop;
    v_secs := v_secs + extract(epoch from (a1 - a0)) - v_break;
  end loop;
  return floor(greatest(v_secs, 0))::integer;
end;
$$;

alter function private.shift_work_seconds(uuid, timestamptz, timestamptz) owner to postgres;

create or replace function private.is_clocked_in_anywhere(p_user uuid)
returns boolean
language sql
stable
as $$
  select exists (
    select 1 from public.staff_clock c
    where c.user_id = p_user and c.clocked_in
  )
$$;

alter function private.is_clocked_in_anywhere(uuid) owner to postgres;

create or replace function private.current_open_shift_started_at(p_user uuid)
returns timestamptz
language plpgsql
stable
as $$
declare
  v_until timestamptz := now();
  v_closed timestamptz := private.clock_closed_at(p_user);
  c record;
begin
  if not private.is_clocked_in_anywhere(p_user) then
    return null;
  end if;
  if v_closed is not null and not exists (
    select 1 from public.staff_clock_events e
    where e.user_id = p_user and e.created_at > v_closed
  ) then
    return null;
  end if;
  for c in
    select * from private.merged_clock_spans(p_user, v_until)
    order by started_at desc
  loop
    if c.ended_at >= v_until and c.started_at < v_until then
      return c.started_at;
    end if;
  end loop;
  return null;
end;
$$;

alter function private.current_open_shift_started_at(uuid) owner to postgres;

create or replace function private.shift_end_time_for_day(p_user uuid, p_day date)
returns time
language sql
stable
as $$
  select coalesce(
    (select o.end_time from public.assistant_shift_end_overrides o
     where o.user_id = p_user and o.day = p_day),
    (select s.end_time from public.assistant_shift_ends s where s.user_id = p_user)
  )
$$;

alter function private.shift_end_time_for_day(uuid, date) owner to postgres;

-- Shift end timestamptz from a shift start, using standing/override time.
create or replace function private.resolve_shift_end_at(
  p_user uuid,
  p_shift_started_at timestamptz
)
returns timestamptz
language plpgsql
stable
as $$
declare
  v_day date := private.tirane_day(p_shift_started_at);
  v_end_time time := private.shift_end_time_for_day(p_user, v_day);
  v_start_local time;
  v_end timestamptz;
begin
  if v_end_time is null or p_shift_started_at is null then
    return null;
  end if;
  v_start_local := (p_shift_started_at at time zone 'Europe/Tirane')::time;
  v_end := ((v_day::timestamp + v_end_time) at time zone 'Europe/Tirane');
  if v_end_time <= v_start_local then
    v_end := (((v_day + 1)::timestamp + v_end_time) at time zone 'Europe/Tirane');
  end if;
  return v_end;
end;
$$;

alter function private.resolve_shift_end_at(uuid, timestamptz) owner to postgres;

-- Apply status for any user (security definer callers only).
create or replace function private.apply_assistant_status(
  p_user uuid,
  p_status text,
  p_at timestamptz default now()
)
returns public.assistant_work_status
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text := lower(btrim(coalesce(p_status, '')));
  v_row public.assistant_work_status;
  v_prev text;
  v_kind text;
  v_secs integer;
  v_state public.assistant_break_rule_state%rowtype;
begin
  if v_status not in ('working', 'break', 'off_work') then
    raise exception 'status must be Working, Break, or Off Work' using errcode = '22023';
  end if;

  perform private.ensure_assistant_work_row(p_user);
  select * into v_row from public.assistant_work_status where user_id = p_user for update;
  v_prev := v_row.status;

  if v_prev is not distinct from v_status then
    return v_row;
  end if;

  -- Leaving Break: record cooldown inputs on the active shift state.
  if v_prev = 'break' and v_status <> 'break' then
    select * into v_state
    from public.assistant_break_rule_state s
    where s.user_id = p_user
      and s.current_break_kind is not null
    order by s.shift_started_at desc
    limit 1;

    if found then
      v_kind := v_state.current_break_kind;
      v_secs := greatest(0, floor(extract(epoch from (p_at - v_row.status_since)))::integer);
      update public.assistant_break_rule_state
      set last_break_ended_at = p_at,
          last_break_kind = v_kind,
          last_break_seconds = v_secs,
          current_break_kind = null,
          main_status = case
            when v_kind = 'main' then 'taken'
            else main_status
          end,
          main_started_at = case
            when v_kind = 'main' then coalesce(main_started_at, v_row.status_since)
            else main_started_at
          end,
          updated_at = p_at
      where user_id = v_state.user_id
        and shift_started_at = v_state.shift_started_at;
    end if;
  end if;

  perform private.flush_assistant_status(p_user);
  update public.assistant_work_status set
    status = v_status,
    status_since = p_at,
    updated_at = p_at
  where user_id = p_user
  returning * into v_row;

  update public.assistant_status_spans
  set ended_at = p_at
  where user_id = p_user and ended_at is null;

  insert into public.assistant_status_spans (user_id, status, started_at)
  values (p_user, v_status, p_at);

  return v_row;
end;
$$;

alter function private.apply_assistant_status(uuid, text, timestamptz) owner to postgres;

create or replace function private.sync_break_rule_state(p_user uuid)
returns public.assistant_break_rule_state
language plpgsql
security definer
set search_path = public
as $$
declare
  v_start timestamptz := private.current_open_shift_started_at(p_user);
  v_day date;
  v_work integer;
  v_state public.assistant_break_rule_state%rowtype;
  v_now timestamptz := now();
begin
  if v_start is null then
    return null;
  end if;
  v_day := private.tirane_day(v_start);

  insert into public.assistant_break_rule_state (
    user_id, shift_started_at, day, main_status, updated_at
  )
  values (p_user, v_start, v_day, 'pending', v_now)
  on conflict (user_id, shift_started_at) do update
    set day = excluded.day,
        updated_at = excluded.updated_at
  returning * into v_state;

  v_work := private.shift_work_seconds(p_user, v_start, v_now);

  if v_state.main_status = 'pending'
     and v_work >= private.break_rule_main_work_seconds() then
    update public.assistant_break_rule_state
    set main_status = 'available',
        main_unlocked_at = v_now,
        main_deadline_at = v_now + make_interval(secs => private.break_rule_main_window_seconds()),
        updated_at = v_now
    where user_id = p_user and shift_started_at = v_start
    returning * into v_state;
  end if;

  if v_state.main_status = 'available'
     and v_state.main_deadline_at is not null
     and v_now > v_state.main_deadline_at
     and v_state.current_break_kind is distinct from 'main' then
    update public.assistant_break_rule_state
    set main_status = 'missed',
        effective_cap_minutes = private.break_rule_miss_cap_minutes(),
        updated_at = v_now
    where user_id = p_user and shift_started_at = v_start
    returning * into v_state;
  end if;

  return v_state;
end;
$$;

alter function private.sync_break_rule_state(uuid) owner to postgres;

create or replace function private.break_used_seconds_today(p_user uuid)
returns integer
language sql
stable
as $$
  select private.break_seconds(
    p_user,
    private.tirane_day_start(private.tirane_day(now())),
    private.tirane_day_start(private.tirane_day(now()) + 1)
  )
$$;

alter function private.break_used_seconds_today(uuid) owner to postgres;

create or replace function private.daily_break_limit_minutes(p_user uuid)
returns integer
language sql
stable
as $$
  select bl.limit_minutes
  from public.assistant_break_limits bl
  where bl.user_id = p_user
    and bl.day = private.tirane_day(now())
$$;

alter function private.daily_break_limit_minutes(uuid) owner to postgres;

create or replace function private.effective_break_cap_minutes(
  p_user uuid,
  p_state public.assistant_break_rule_state
)
returns integer
language plpgsql
stable
as $$
declare
  v_limit integer := private.daily_break_limit_minutes(p_user);
begin
  if p_state.effective_cap_minutes is not null then
    return p_state.effective_cap_minutes;
  end if;
  if p_state.main_status = 'missed' then
    return private.break_rule_miss_cap_minutes();
  end if;
  return v_limit;
end;
$$;

alter function private.effective_break_cap_minutes(uuid, public.assistant_break_rule_state)
  owner to postgres;

create or replace function private.remaining_break_seconds(
  p_user uuid,
  p_state public.assistant_break_rule_state
)
returns integer
language plpgsql
stable
as $$
declare
  v_cap integer := private.effective_break_cap_minutes(p_user, p_state);
  v_used integer := private.break_used_seconds_today(p_user);
  v_limit integer := private.daily_break_limit_minutes(p_user);
  v_reserve integer := private.break_rule_main_reserve_minutes() * 60;
begin
  if v_cap is null and v_limit is null then
    return null;
  end if;

  -- Main still pending/available: reserve 30m for main from the daily limit.
  if v_cap is null and v_limit is not null then
    if p_state.main_status in ('pending', 'available') then
      return greatest(0, v_limit * 60 - v_reserve - v_used);
    end if;
    return greatest(0, v_limit * 60 - v_used);
  end if;

  if v_cap is null then
    return null;
  end if;
  return greatest(0, v_cap * 60 - v_used);
end;
$$;

alter function private.remaining_break_seconds(uuid, public.assistant_break_rule_state)
  owner to postgres;

create or replace function private.cooldown_ends_at(p_state public.assistant_break_rule_state)
returns timestamptz
language plpgsql
stable
as $$
declare
  v_cd interval;
begin
  if p_state.last_break_ended_at is null or p_state.last_break_kind is null then
    return null;
  end if;
  if p_state.last_break_kind = 'main' then
    v_cd := interval '1 hour';
  elsif coalesce(p_state.last_break_seconds, 0) <= private.break_rule_short_soft_seconds() then
    v_cd := interval '30 minutes';
  else
    v_cd := interval '1 hour';
  end if;
  return p_state.last_break_ended_at + v_cd;
end;
$$;

alter function private.cooldown_ends_at(public.assistant_break_rule_state) owner to postgres;

create or replace function private.enforce_break_auto_end(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.assistant_work_status;
  v_state public.assistant_break_rule_state%rowtype;
  v_max integer;
  v_end timestamptz;
begin
  perform private.ensure_assistant_work_row(p_user);
  select * into v_row from public.assistant_work_status where user_id = p_user;
  if v_row.status is distinct from 'break' then
    return;
  end if;

  select * into v_state
  from public.assistant_break_rule_state s
  where s.user_id = p_user
    and s.current_break_kind is not null
  order by s.shift_started_at desc
  limit 1;

  if not found then
    v_max := private.break_rule_short_max_seconds();
  elsif v_state.current_break_kind = 'main' then
    v_max := private.break_rule_main_max_seconds();
  else
    v_max := private.break_rule_short_max_seconds();
  end if;

  v_end := v_row.status_since + make_interval(secs => v_max);
  if now() >= v_end then
    perform private.apply_assistant_status(p_user, 'working', v_end);
  end if;
end;
$$;

alter function private.enforce_break_auto_end(uuid) owner to postgres;

create or replace function private.assert_can_start_break(p_user uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_state public.assistant_break_rule_state%rowtype;
  v_cd timestamptz;
  v_end timestamptz;
  v_cutoff timestamptz;
  v_remain integer;
  v_kind text;
  v_need integer;
begin
  perform private.enforce_break_auto_end(p_user);

  if not private.is_clocked_in_anywhere(p_user) then
    raise exception 'clock in before taking a break' using errcode = '22023';
  end if;

  v_state := private.sync_break_rule_state(p_user);
  if v_state is null then
    raise exception 'clock in before taking a break' using errcode = '22023';
  end if;

  v_cd := private.cooldown_ends_at(v_state);
  if v_cd is not null and now() < v_cd then
    raise exception 'break cooldown until %', to_char(v_cd at time zone 'Europe/Tirane', 'HH24:MI')
      using errcode = '22023';
  end if;

  if v_state.main_status = 'available' then
    v_kind := 'main';
    v_need := private.break_rule_main_max_seconds();
  else
    v_kind := 'short';
    v_need := 1;
    v_end := private.resolve_shift_end_at(p_user, v_state.shift_started_at);
    if v_end is not null then
      v_cutoff := v_end - make_interval(secs => private.break_rule_cutoff_before_end_seconds());
      if now() >= v_cutoff then
        raise exception 'too close to the end of the shift for a break'
          using errcode = '22023';
      end if;
    end if;
  end if;

  v_remain := private.remaining_break_seconds(p_user, v_state);
  if v_kind = 'main' then
    -- Main uses up to 30m from the daily limit when still on the normal cap.
    if private.daily_break_limit_minutes(p_user) is not null then
      if private.break_used_seconds_today(p_user)
         > private.daily_break_limit_minutes(p_user) * 60 then
        raise exception 'no break minutes left' using errcode = '22023';
      end if;
    end if;
  elsif v_remain is not null and v_remain <= 0 then
    raise exception 'no break minutes left' using errcode = '22023';
  end if;

  return v_kind;
end;
$$;

alter function private.assert_can_start_break(uuid) owner to postgres;

-- ---------- Public setters for shift end ----------
create or replace function public.set_assistant_shift_end(
  p_user uuid,
  p_end_time time
)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform private.assert_assistant_target(p_user);
  if p_end_time is null then
    raise exception 'pick a shift end time' using errcode = '22023';
  end if;
  insert into public.assistant_shift_ends (user_id, end_time, updated_at, updated_by)
  values (p_user, p_end_time, now(), auth.uid())
  on conflict (user_id) do update
    set end_time = excluded.end_time,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by;
end;
$$;

alter function public.set_assistant_shift_end(uuid, time) owner to postgres;
revoke all on function public.set_assistant_shift_end(uuid, time) from public, anon;
grant execute on function public.set_assistant_shift_end(uuid, time) to authenticated;

create or replace function public.clear_assistant_shift_end(p_user uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform private.assert_assistant_target(p_user);
  delete from public.assistant_shift_ends where user_id = p_user;
end;
$$;

alter function public.clear_assistant_shift_end(uuid) owner to postgres;
revoke all on function public.clear_assistant_shift_end(uuid) from public, anon;
grant execute on function public.clear_assistant_shift_end(uuid) to authenticated;

create or replace function public.set_assistant_shift_end_override(
  p_user uuid,
  p_day date,
  p_end_time time
)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform private.assert_assistant_target(p_user);
  if p_day is null or p_end_time is null then
    raise exception 'pick a date and shift end time' using errcode = '22023';
  end if;
  insert into public.assistant_shift_end_overrides (
    user_id, day, end_time, updated_at, updated_by
  )
  values (p_user, p_day, p_end_time, now(), auth.uid())
  on conflict (user_id, day) do update
    set end_time = excluded.end_time,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by;
end;
$$;

alter function public.set_assistant_shift_end_override(uuid, date, time) owner to postgres;
revoke all on function public.set_assistant_shift_end_override(uuid, date, time)
  from public, anon;
grant execute on function public.set_assistant_shift_end_override(uuid, date, time)
  to authenticated;

create or replace function public.clear_assistant_shift_end_override(
  p_user uuid,
  p_day date
)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform private.assert_assistant_target(p_user);
  delete from public.assistant_shift_end_overrides
  where user_id = p_user and day = p_day;
end;
$$;

alter function public.clear_assistant_shift_end_override(uuid, date) owner to postgres;
revoke all on function public.clear_assistant_shift_end_override(uuid, date)
  from public, anon;
grant execute on function public.clear_assistant_shift_end_override(uuid, date)
  to authenticated;

-- ---------- Break rules snapshot ----------
create or replace function private.break_rules_row(p_user uuid)
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  shift_started_at timestamptz,
  shift_ends_at timestamptz,
  cutoff_at timestamptz,
  work_seconds integer,
  work_to_main_seconds integer,
  main_status text,
  main_unlocked_at timestamptz,
  main_deadline_at timestamptz,
  main_window_left_seconds integer,
  can_break boolean,
  break_kind text,
  max_break_seconds integer,
  remaining_break_seconds integer,
  break_limit_minutes integer,
  effective_cap_minutes integer,
  break_used_seconds integer,
  cooldown_ends_at timestamptz,
  cooldown_left_seconds integer,
  current_break_kind text,
  current_break_started_at timestamptz,
  current_break_max_seconds integer,
  standing_end_time time,
  override_end_time time,
  override_day date,
  message text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_prof record;
  v_state public.assistant_break_rule_state%rowtype;
  v_start timestamptz;
  v_end timestamptz;
  v_cutoff timestamptz;
  v_work integer := 0;
  v_cd timestamptz;
  v_remain integer;
  v_can boolean := false;
  v_kind text := null;
  v_max integer := null;
  v_msg text := null;
  v_row public.assistant_work_status;
  v_today date := private.tirane_day(now());
begin
  select p.id, p.full_name, p.public_name into v_prof
  from public.profiles p where p.id = p_user;
  if v_prof.id is null then
    return;
  end if;

  perform private.enforce_break_auto_end(p_user);
  v_state := private.sync_break_rule_state(p_user);
  v_start := coalesce(v_state.shift_started_at, private.current_open_shift_started_at(p_user));

  if v_start is not null then
    v_work := private.shift_work_seconds(p_user, v_start, now());
    v_end := private.resolve_shift_end_at(p_user, v_start);
    if v_end is not null then
      v_cutoff := v_end - make_interval(secs => private.break_rule_cutoff_before_end_seconds());
    end if;
  end if;

  if v_state.user_id is not null then
    v_cd := private.cooldown_ends_at(v_state);
    v_remain := private.remaining_break_seconds(p_user, v_state);
  end if;

  select s.* into v_row
  from public.assistant_work_status s
  where s.user_id = p_user;

  begin
    if v_row.status is distinct from 'break' then
      v_kind := private.assert_can_start_break(p_user);
      v_can := true;
      v_max := case
        when v_kind = 'main' then private.break_rule_main_max_seconds()
        else private.break_rule_short_max_seconds()
      end;
      v_msg := case
        when v_kind = 'main' then 'Main break available (up to 30 minutes)'
        else 'Short break available (up to 15 minutes)'
      end;
    else
      v_can := false;
      v_kind := coalesce(v_state.current_break_kind, 'short');
      v_max := case
        when v_kind = 'main' then private.break_rule_main_max_seconds()
        else private.break_rule_short_max_seconds()
      end;
      v_msg := 'On break';
    end if;
  exception
    when others then
      v_can := false;
      v_msg := SQLERRM;
      if v_state is not null and v_state.main_status = 'available' then
        v_kind := 'main';
        v_max := private.break_rule_main_max_seconds();
      else
        v_kind := 'short';
        v_max := private.break_rule_short_max_seconds();
      end if;
  end;

  user_id := p_user;
  full_name := v_prof.full_name;
  public_name := v_prof.public_name;
  shift_started_at := v_start;
  shift_ends_at := v_end;
  cutoff_at := v_cutoff;
  work_seconds := v_work;
  work_to_main_seconds := greatest(0, private.break_rule_main_work_seconds() - v_work);
  main_status := coalesce(v_state.main_status, 'n_a');
  main_unlocked_at := v_state.main_unlocked_at;
  main_deadline_at := v_state.main_deadline_at;
  main_window_left_seconds := case
    when v_state.main_status = 'available' and v_state.main_deadline_at is not null
      then greatest(0, floor(extract(epoch from (v_state.main_deadline_at - now())))::integer)
    else null
  end;
  can_break := v_can;
  break_kind := v_kind;
  max_break_seconds := v_max;
  remaining_break_seconds := v_remain;
  break_limit_minutes := private.daily_break_limit_minutes(p_user);
  effective_cap_minutes := case
    when v_state.user_id is null then private.daily_break_limit_minutes(p_user)
    else private.effective_break_cap_minutes(p_user, v_state)
  end;
  break_used_seconds := private.break_used_seconds_today(p_user);
  cooldown_ends_at := v_cd;
  cooldown_left_seconds := case
    when v_cd is not null and v_cd > now()
      then floor(extract(epoch from (v_cd - now())))::integer
    else 0
  end;
  current_break_kind := v_state.current_break_kind;
  current_break_started_at := case
    when v_row.status = 'break' then v_row.status_since else null
  end;
  current_break_max_seconds := case
    when v_row.status = 'break' then v_max else null
  end;
  standing_end_time := (
    select se.end_time from public.assistant_shift_ends se where se.user_id = p_user
  );
  override_day := v_today;
  override_end_time := (
    select o.end_time from public.assistant_shift_end_overrides o
    where o.user_id = p_user and o.day = v_today
  );
  message := v_msg;
  return next;
end;
$$;

alter function private.break_rules_row(uuid) owner to postgres;

create or replace function public.get_my_break_rules()
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  shift_started_at timestamptz,
  shift_ends_at timestamptz,
  cutoff_at timestamptz,
  work_seconds integer,
  work_to_main_seconds integer,
  main_status text,
  main_unlocked_at timestamptz,
  main_deadline_at timestamptz,
  main_window_left_seconds integer,
  can_break boolean,
  break_kind text,
  max_break_seconds integer,
  remaining_break_seconds integer,
  break_limit_minutes integer,
  effective_cap_minutes integer,
  break_used_seconds integer,
  cooldown_ends_at timestamptz,
  cooldown_left_seconds integer,
  current_break_kind text,
  current_break_started_at timestamptz,
  current_break_max_seconds integer,
  standing_end_time time,
  override_end_time time,
  override_day date,
  message text
)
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
    raise exception 'permission denied' using errcode = '42501';
  end if;
  return query select * from private.break_rules_row(v_me);
end;
$$;

alter function public.get_my_break_rules() owner to postgres;
revoke all on function public.get_my_break_rules() from public, anon;
grant execute on function public.get_my_break_rules() to authenticated;

create or replace function public.list_assistant_break_rules()
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  shift_started_at timestamptz,
  shift_ends_at timestamptz,
  cutoff_at timestamptz,
  work_seconds integer,
  work_to_main_seconds integer,
  main_status text,
  main_unlocked_at timestamptz,
  main_deadline_at timestamptz,
  main_window_left_seconds integer,
  can_break boolean,
  break_kind text,
  max_break_seconds integer,
  remaining_break_seconds integer,
  break_limit_minutes integer,
  effective_cap_minutes integer,
  break_used_seconds integer,
  cooldown_ends_at timestamptz,
  cooldown_left_seconds integer,
  current_break_kind text,
  current_break_started_at timestamptz,
  current_break_max_seconds integer,
  standing_end_time time,
  override_end_time time,
  override_day date,
  message text
)
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  r record;
begin
  perform private.assert_clock_supervisor();
  for r in
    select p.id
    from public.profiles p
    where p.is_active and p.role = 'assistant'
    order by p.full_name
  loop
    return query select * from private.break_rules_row(r.id);
  end loop;
end;
$$;

alter function public.list_assistant_break_rules() owner to postgres;
revoke all on function public.list_assistant_break_rules() from public, anon;
grant execute on function public.list_assistant_break_rules() to authenticated;

-- ---------- Replace set_assistant_status with break gate ----------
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
  v_kind text;
  v_state public.assistant_break_rule_state%rowtype;
  v_start timestamptz;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    raise exception 'only assistants and managers can set this status'
      using errcode = '42501';
  end if;
  if v_status not in ('working', 'break', 'off_work') then
    raise exception 'status must be Working, Break, or Off Work'
      using errcode = '22023';
  end if;

  perform private.enforce_break_auto_end(v_me);
  select * into v_row from public.assistant_work_status where user_id = v_me;
  if v_row.status is not distinct from v_status then
    return v_row;
  end if;

  if v_status = 'break' then
    v_kind := private.assert_can_start_break(v_me);
    v_start := private.current_open_shift_started_at(v_me);
    perform private.sync_break_rule_state(v_me);
    update public.assistant_break_rule_state
    set current_break_kind = v_kind,
        main_started_at = case
          when v_kind = 'main' then now()
          else main_started_at
        end,
        main_status = case
          when v_kind = 'main' then 'taken'
          else main_status
        end,
        updated_at = now()
    where user_id = v_me and shift_started_at = v_start;
  end if;

  return private.apply_assistant_status(v_me, v_status, now());
end;
$$;

alter function public.set_assistant_status(text) owner to postgres;
revoke all on function public.set_assistant_status(text) from public, anon;
grant execute on function public.set_assistant_status(text) to authenticated;

-- Auto-end on presence heartbeat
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
  perform private.enforce_break_auto_end(v_me);
end;
$$;

alter function public.touch_my_clock_presence() owner to postgres;
revoke all on function public.touch_my_clock_presence() from public, anon;
grant execute on function public.touch_my_clock_presence() to authenticated;

-- Offline clock close: if on Break, end Break → Off Work at close time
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
  v_status text;
  v_closed_any boolean;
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

    v_closed_any := false;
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
      v_closed_any := true;
      insert into public.staff_clock_events (user_id, room_id, clocked_in, created_at)
      values (u.user_id, rec.room_id, false, v_close);

      insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
      values (u.user_id, rec.room_id, false, v_close)
      on conflict (user_id, room_id) do update
        set clocked_in = false,
            updated_at = excluded.updated_at
        where public.staff_clock.updated_at <= excluded.updated_at;
    end loop;

    if v_closed_any then
      select s.status into v_status
      from public.assistant_work_status s
      where s.user_id = u.user_id;
      if v_status = 'break' then
        perform private.apply_assistant_status(u.user_id, 'off_work', v_close);
      end if;
    end if;

    update public.assistant_clock_presence
    set pending_close_at = null
    where user_id = u.user_id;
  end loop;
end;
$$;

alter function public.sweep_stale_clocks() owner to postgres;
revoke all on function public.sweep_stale_clocks() from public, anon;
grant execute on function public.sweep_stale_clocks() to authenticated;

-- Status reads also auto-end long breaks
create or replace function public.get_my_assistant_status()
returns table (
  status text,
  status_since timestamptz,
  working_minutes integer,
  break_minutes integer,
  minutes_day date
)
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_row public.assistant_work_status;
  v_day date := private.shift_day(now());
  v_live record;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;
  perform private.enforce_break_auto_end(v_me);
  perform private.ensure_assistant_work_row(v_me);
  select * into v_row from public.assistant_work_status where user_id = v_me;
  select * into v_live from private.live_status_minutes(
    v_row.status, v_row.status_since, v_row.working_minutes, v_row.break_minutes, v_row.minutes_day
  );
  return query
    select v_row.status, v_row.status_since, v_live.working_minutes, v_live.break_minutes, v_day;
end;
$$;

alter function public.get_my_assistant_status() owner to postgres;
revoke all on function public.get_my_assistant_status() from public, anon;
grant execute on function public.get_my_assistant_status() to authenticated;

notify pgrst, 'reload schema';
