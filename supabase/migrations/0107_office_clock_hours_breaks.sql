-- Hour board / break rules / short-break cutoff for Office clock + Eastern days.

-- Short breaks only while more than 1h30m of today's work goal remains.
create or replace function private.assert_can_start_break(p_user uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_state public.assistant_break_rule_state%rowtype;
  v_cd timestamptz;
  v_remain integer;
  v_kind text;
  v_limit integer;
  v_used integer;
  v_to_main integer;
  v_day date;
  v_goal integer;
  v_worked integer;
  v_left integer;
begin
  perform private.enforce_break_auto_end(p_user);

  if not private.is_office_clocked_in(p_user) then
    raise exception 'office clock in before taking a break' using errcode = '22023';
  end if;

  v_state := private.sync_break_rule_state(p_user);
  if v_state.user_id is null then
    raise exception 'office clock in before taking a break' using errcode = '22023';
  end if;

  v_cd := private.cooldown_ends_at(v_state);
  if v_cd is not null and now() < v_cd then
    raise exception 'break cooldown until %',
      to_char(v_cd at time zone 'America/New_York', 'HH24:MI')
      using errcode = '22023';
  end if;

  if v_state.main_status = 'pending' then
    v_to_main := greatest(
      0,
      private.break_rule_main_work_seconds()
        - private.shift_work_seconds(p_user, v_state.shift_started_at, now())
    );
    raise exception 'main break after 2 hours of work (% left)',
      to_char(make_interval(secs => v_to_main), 'HH24:MI:SS')
      using errcode = '22023';
  end if;

  if v_state.main_status = 'available' then
    v_kind := 'main';
  elsif v_state.main_status in ('taken', 'missed') then
    v_kind := 'short';
    v_day := private.eastern_day(now());
    v_goal := private.day_work_hours(p_user, v_day) * 3600;
    v_worked := private.clock_work_seconds(
      p_user,
      private.eastern_day_start(v_day),
      private.eastern_day_start(v_day + 1)
    );
    v_left := v_goal - v_worked;
    if v_left <= private.break_rule_cutoff_before_end_seconds() then
      raise exception 'too close to the end of the shift for a break'
        using errcode = '22023';
    end if;
  else
    raise exception 'break not available' using errcode = '22023';
  end if;

  v_remain := private.remaining_break_seconds(p_user, v_state);
  v_limit := private.daily_break_limit_minutes(p_user);
  v_used := private.break_used_seconds_today(p_user);

  if v_kind = 'main' then
    if v_limit is not null and v_used >= v_limit * 60 then
      raise exception 'no break minutes left' using errcode = '22023';
    end if;
  elsif v_remain is not null and v_remain <= 0 then
    raise exception 'no break minutes left' using errcode = '22023';
  end if;

  return v_kind;
end;
$$;

alter function private.assert_can_start_break(uuid) owner to postgres;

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
  v_today date := private.eastern_day(now());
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
    select least(coalesce(min(private.eastern_day(e.created_at)), v_today), v_today)
      into d0
    from public.office_clock_events e
    join public.profiles p on p.id = e.user_id and p.role in ('assistant', 'manager');
    d0 := coalesce(d0, v_today);
    d1 := v_today;
  else
    raise exception 'unknown period' using errcode = '22023';
  end if;
end;
$$;

alter function private.hour_period_bounds(text, date) owner to postgres;

create or replace function public.set_assistant_day_work_hours(
  p_user uuid,
  p_day date,
  p_hours integer
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
begin
  perform private.assert_clock_supervisor();
  perform private.assert_assistant_target(p_user);
  if p_day is null then
    raise exception 'pick a date' using errcode = '22023';
  end if;
  if p_hours is null or p_hours < 4 or p_hours > 16 then
    raise exception 'work hours must be a whole number from 4 to 16'
      using errcode = '22023';
  end if;

  insert into public.assistant_day_work_hours (user_id, day, hours, updated_at, updated_by)
  values (p_user, p_day, p_hours, now(), v_actor)
  on conflict (user_id, day) do update
    set hours = excluded.hours,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by;
end;
$$;

alter function public.set_assistant_day_work_hours(uuid, date, integer) owner to postgres;
revoke all on function public.set_assistant_day_work_hours(uuid, date, integer) from public, anon;
grant execute on function public.set_assistant_day_work_hours(uuid, date, integer) to authenticated;

create or replace function public.clear_assistant_day_work_hours(
  p_user uuid,
  p_day date
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform private.assert_clock_supervisor();
  perform private.assert_assistant_target(p_user);
  delete from public.assistant_day_work_hours
  where user_id = p_user and day = p_day;
end;
$$;

alter function public.clear_assistant_day_work_hours(uuid, date) owner to postgres;
revoke all on function public.clear_assistant_day_work_hours(uuid, date) from public, anon;
grant execute on function public.clear_assistant_day_work_hours(uuid, date) to authenticated;

-- Allow managers as targets for day work hours (same as assistants)
create or replace function private.assert_assistant_target(p_user uuid)
returns void
language plpgsql
stable
as $$
begin
  if not exists (
    select 1 from public.profiles p
    where p.id = p_user and p.is_active and p.role in ('assistant', 'manager')
  ) then
    raise exception 'pick an assistant or manager' using errcode = '22023';
  end if;
end;
$$;

alter function private.assert_assistant_target(uuid) owner to postgres;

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
  v_today date := private.eastern_day(now());
  v_break_day date;
  v_hours integer;
  r record;
begin
  perform private.assert_clock_supervisor();
  select * into bounds from private.hour_period_bounds(p_period, p_day);
  if lower(btrim(coalesce(p_period, 'today'))) in ('today', 'custom') then
    v_break_day := bounds.d0;
  else
    v_break_day := v_today;
  end if;

  for r in
    select p.id, p.full_name, p.public_name
    from public.profiles p
    where p.is_active and p.role in ('assistant', 'manager')
    order by p.full_name
  loop
    v_hours := private.day_work_hours(r.id, v_break_day);
    user_id := r.id;
    full_name := r.full_name;
    public_name := r.public_name;
    period_work_seconds := private.clock_work_seconds(
      r.id,
      private.eastern_day_start(bounds.d0),
      private.eastern_day_start(bounds.d1 + 1)
    );
    -- Reuse week_counted_seconds as "hours worked on break_day" for day progress UI
    week_counted_seconds := private.clock_work_seconds(
      r.id,
      private.eastern_day_start(v_break_day),
      private.eastern_day_start(v_break_day + 1)
    );
    goal_minutes := v_hours * 60;
    goal_start_dow := null;
    goal_end_dow := null;
    break_day := v_break_day;
    break_used_seconds := private.break_seconds(
      r.id,
      private.eastern_day_start(v_break_day),
      private.eastern_day_start(v_break_day + 1)
    );
    break_limit_minutes := private.break_minutes_for_work_hours(v_hours);
    return next;
  end loop;
end;
$$;

alter function public.list_assistant_hour_board(text, date) owner to postgres;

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
  v_hours integer;
  v_work integer;
  v_break integer;
begin
  perform private.assert_clock_supervisor();
  select * into bounds from private.hour_period_bounds(p_period, p_day);

  for r in
    select p.id, p.full_name, p.public_name
    from public.profiles p
    where p.is_active and p.role in ('assistant', 'manager')
    order by p.full_name
  loop
    d := bounds.d0;
    while d <= bounds.d1 loop
      v_hours := private.day_work_hours(r.id, d);
      v_work := private.clock_work_seconds(
        r.id,
        private.eastern_day_start(d),
        private.eastern_day_start(d + 1)
      );
      v_break := private.break_seconds(
        r.id,
        private.eastern_day_start(d),
        private.eastern_day_start(d + 1)
      );
      if lower(btrim(coalesce(p_period, 'today'))) = 'all'
         and v_work = 0 and v_break = 0 then
        d := d + 1;
        continue;
      end if;
      user_id := r.id;
      full_name := r.full_name;
      public_name := r.public_name;
      day := d;
      work_seconds := v_work;
      break_seconds := v_break;
      break_limit_minutes := private.break_minutes_for_work_hours(v_hours);
      goal_minutes := v_hours * 60;
      goal_start_dow := null;
      goal_end_dow := null;
      return next;
      d := d + 1;
    end loop;
  end loop;
end;
$$;

alter function public.list_assistant_hour_days(text, date) owner to postgres;

-- Break rules board: drop shift end fields usage for short-break display
drop function if exists public.list_assistant_break_rules();
create or replace function public.list_assistant_break_rules()
returns table (
  user_id uuid,
  main_status text,
  can_break boolean,
  break_kind text,
  remaining_break_seconds integer,
  break_used_seconds integer,
  effective_cap_minutes integer,
  cooldown_left_seconds integer,
  work_to_main_seconds integer,
  main_window_left_seconds integer,
  standing_end_time time,
  override_end_time time,
  override_day date,
  shift_ends_at timestamptz,
  message text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_state public.assistant_break_rule_state%rowtype;
  v_cd timestamptz;
  v_day date := private.eastern_day(now());
  v_goal integer;
  v_worked integer;
  v_left integer;
begin
  perform private.assert_clock_supervisor();
  for r in
    select p.id
    from public.profiles p
    where p.is_active and p.role in ('assistant', 'manager')
    order by p.full_name
  loop
    user_id := r.id;
    standing_end_time := null;
    override_end_time := null;
    override_day := null;
    shift_ends_at := null;

    if not private.is_office_clocked_in(r.id) then
      main_status := 'n_a';
      can_break := false;
      break_kind := null;
      remaining_break_seconds := null;
      break_used_seconds := private.break_used_seconds_today(r.id);
      effective_cap_minutes := private.daily_break_limit_minutes(r.id);
      cooldown_left_seconds := 0;
      work_to_main_seconds := 0;
      main_window_left_seconds := null;
      message := 'Office clock in before taking a break';
      return next;
      continue;
    end if;

    v_state := private.sync_break_rule_state(r.id);
    main_status := coalesce(v_state.main_status, 'pending');
    break_used_seconds := private.break_used_seconds_today(r.id);
    effective_cap_minutes := coalesce(
      v_state.effective_cap_minutes,
      private.daily_break_limit_minutes(r.id)
    );
    remaining_break_seconds := private.remaining_break_seconds(r.id, v_state);
    v_cd := private.cooldown_ends_at(v_state);
    cooldown_left_seconds := case
      when v_cd is null or v_cd <= now() then 0
      else greatest(0, floor(extract(epoch from (v_cd - now())))::integer)
    end;
    work_to_main_seconds := greatest(
      0,
      private.break_rule_main_work_seconds()
        - private.shift_work_seconds(r.id, v_state.shift_started_at, now())
    );
    main_window_left_seconds := case
      when v_state.main_deadline_at is null then null
      else greatest(0, floor(extract(epoch from (v_state.main_deadline_at - now())))::integer)
    end;

    break_kind := case
      when main_status = 'available' then 'main'
      when main_status in ('taken', 'missed') then 'short'
      else null
    end;

    v_goal := private.day_work_hours(r.id, v_day) * 3600;
    v_worked := private.clock_work_seconds(
      r.id,
      private.eastern_day_start(v_day),
      private.eastern_day_start(v_day + 1)
    );
    v_left := v_goal - v_worked;

    can_break := false;
    message := null;
    if cooldown_left_seconds > 0 then
      message := 'Break cooldown';
    elsif main_status = 'pending' then
      message := 'Main break after 2 hours of work';
    elsif main_status = 'available' then
      can_break := true;
      message := 'Main break window is open';
    elsif main_status in ('taken', 'missed') then
      if v_left <= private.break_rule_cutoff_before_end_seconds() then
        message := 'Too close to the end of the shift for a break';
      elsif remaining_break_seconds is not null and remaining_break_seconds <= 0 then
        message := 'No break minutes left';
      else
        can_break := true;
      end if;
    else
      message := 'Break not available';
    end if;

    return next;
  end loop;
end;
$$;

alter function public.list_assistant_break_rules() owner to postgres;

notify pgrst, 'reload schema';
