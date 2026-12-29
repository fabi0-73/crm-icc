-- Fix break-rule gaps found in audit:
-- 1) Default-in assistants with no staff_clock row had no shift / could not break.
-- 2) Missing the main break is for the Albanian day, not cleared by re-clocking.
-- 3) Only one main break per Albanian day.
-- 4) Cooldown carries across re-clocks the same day.
-- 5) Break length is capped by remaining minutes; auto-end uses that cap.

create or replace function private.ensure_default_clock_session(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
  v_room uuid;
  v_at timestamptz;
begin
  select role into v_role from public.profiles where id = p_user and is_active;
  -- Assistants are treated as clocked in when they have no row. Materialize one
  -- silent punch so shift work time and break rules have a real session.
  if v_role is distinct from 'assistant' then
    return;
  end if;
  if exists (select 1 from public.staff_clock c where c.user_id = p_user) then
    return;
  end if;
  if exists (select 1 from public.staff_clock_events e where e.user_id = p_user) then
    return;
  end if;

  select m.room_id into v_room
  from public.room_members m
  join public.rooms r on r.id = m.room_id
  where m.user_id = p_user
    and r.type = 'agent_workspace'
  order by m.room_id
  limit 1;
  if v_room is null then
    return;
  end if;

  select case
    when s.status in ('working', 'break') then s.status_since
    else now()
  end into v_at
  from public.assistant_work_status s
  where s.user_id = p_user;
  v_at := coalesce(v_at, now());

  insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
  values (p_user, v_room, true, v_at)
  on conflict (user_id, room_id) do update
    set clocked_in = true,
        updated_at = excluded.updated_at;

  insert into public.staff_clock_events (user_id, room_id, clocked_in, created_at)
  values (p_user, v_room, true, v_at);
end;
$$;

alter function private.ensure_default_clock_session(uuid) owner to postgres;

create or replace function private.day_break_flags(p_user uuid, p_day date)
returns table (
  main_status text,
  effective_cap_minutes integer,
  last_break_ended_at timestamptz,
  last_break_kind text,
  last_break_seconds integer
)
language sql
stable
as $$
  select
    case
      when bool_or(s.main_status = 'missed') then 'missed'
      when bool_or(s.main_status = 'taken') then 'taken'
      when bool_or(s.main_status = 'available') then 'available'
      when bool_or(s.main_status = 'pending') then 'pending'
      else null
    end,
    max(s.effective_cap_minutes),
    max(s.last_break_ended_at),
    (array_agg(s.last_break_kind order by s.last_break_ended_at desc nulls last))[1],
    (array_agg(s.last_break_seconds order by s.last_break_ended_at desc nulls last))[1]
  from public.assistant_break_rule_state s
  where s.user_id = p_user
    and s.day = p_day
$$;

alter function private.day_break_flags(uuid, date) owner to postgres;

create or replace function private.sync_break_rule_state(p_user uuid)
returns public.assistant_break_rule_state
language plpgsql
security definer
set search_path = public
as $$
declare
  v_start timestamptz;
  v_day date;
  v_work integer;
  v_state public.assistant_break_rule_state%rowtype;
  v_now timestamptz := now();
  v_flags record;
begin
  perform private.ensure_default_clock_session(p_user);
  v_start := private.current_open_shift_started_at(p_user);
  if v_start is null then
    return null;
  end if;
  v_day := private.tirane_day(v_start);
  select * into v_flags from private.day_break_flags(p_user, v_day);

  insert into public.assistant_break_rule_state (
    user_id, shift_started_at, day, main_status,
    effective_cap_minutes,
    last_break_ended_at, last_break_kind, last_break_seconds,
    updated_at
  )
  values (
    p_user, v_start, v_day,
    case
      when v_flags.main_status = 'missed' then 'missed'
      when v_flags.main_status = 'taken' then 'taken'
      else 'pending'
    end,
    case
      when v_flags.main_status = 'missed' then private.break_rule_miss_cap_minutes()
      else v_flags.effective_cap_minutes
    end,
    v_flags.last_break_ended_at,
    v_flags.last_break_kind,
    v_flags.last_break_seconds,
    v_now
  )
  on conflict (user_id, shift_started_at) do update
    set day = excluded.day,
        -- Inherit day-level miss / taken if this row is still open.
        main_status = case
          when public.assistant_break_rule_state.main_status in ('missed', 'taken')
            then public.assistant_break_rule_state.main_status
          when excluded.main_status in ('missed', 'taken')
            then excluded.main_status
          else public.assistant_break_rule_state.main_status
        end,
        effective_cap_minutes = coalesce(
          public.assistant_break_rule_state.effective_cap_minutes,
          excluded.effective_cap_minutes
        ),
        last_break_ended_at = coalesce(
          public.assistant_break_rule_state.last_break_ended_at,
          excluded.last_break_ended_at
        ),
        last_break_kind = coalesce(
          public.assistant_break_rule_state.last_break_kind,
          excluded.last_break_kind
        ),
        last_break_seconds = coalesce(
          public.assistant_break_rule_state.last_break_seconds,
          excluded.last_break_seconds
        ),
        updated_at = excluded.updated_at
  returning * into v_state;

  -- If another shift today already missed/taken, lock this row to that.
  if v_flags.main_status = 'missed' and v_state.main_status is distinct from 'missed' then
    update public.assistant_break_rule_state
    set main_status = 'missed',
        effective_cap_minutes = private.break_rule_miss_cap_minutes(),
        updated_at = v_now
    where user_id = p_user and shift_started_at = v_start
    returning * into v_state;
  elsif v_flags.main_status = 'taken'
        and v_state.main_status in ('pending', 'available') then
    update public.assistant_break_rule_state
    set main_status = 'taken',
        updated_at = v_now
    where user_id = p_user and shift_started_at = v_start
    returning * into v_state;
  end if;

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

    -- Stamp every shift row today so re-clock keeps the day miss.
    update public.assistant_break_rule_state
    set main_status = 'missed',
        effective_cap_minutes = private.break_rule_miss_cap_minutes(),
        updated_at = v_now
    where user_id = p_user
      and day = v_day
      and main_status is distinct from 'taken';
  end if;

  return v_state;
end;
$$;

alter function private.sync_break_rule_state(uuid) owner to postgres;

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
  v_limit integer;
  v_used integer;
begin
  perform private.enforce_break_auto_end(p_user);
  perform private.ensure_default_clock_session(p_user);

  if not private.is_clocked_in_anywhere(p_user) then
    raise exception 'clock in before taking a break' using errcode = '22023';
  end if;

  v_state := private.sync_break_rule_state(p_user);
  if v_state.user_id is null then
    raise exception 'clock in before taking a break' using errcode = '22023';
  end if;

  v_cd := private.cooldown_ends_at(v_state);
  if v_cd is not null and now() < v_cd then
    raise exception 'break cooldown until %', to_char(v_cd at time zone 'Europe/Tirane', 'HH24:MI')
      using errcode = '22023';
  end if;

  if v_state.main_status = 'available' then
    v_kind := 'main';
  else
    v_kind := 'short';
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
  v_limit := private.daily_break_limit_minutes(p_user);
  v_used := private.break_used_seconds_today(p_user);

  if v_kind = 'main' then
    -- Main takes up to 30m from the daily budget (or uncapped if no limit).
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

-- Remember the allowed max when a break starts (remaining-capped).
alter table public.assistant_break_rule_state
  add column if not exists current_break_max_seconds integer;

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
  v_start timestamptz;
  v_remain integer;
  v_max integer;
  v_state public.assistant_break_rule_state%rowtype;
  v_limit integer;
  v_used integer;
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
    v_state := private.sync_break_rule_state(v_me);
    v_remain := private.remaining_break_seconds(v_me, v_state);
    v_limit := private.daily_break_limit_minutes(v_me);
    v_used := private.break_used_seconds_today(v_me);

    if v_kind = 'main' then
      v_max := private.break_rule_main_max_seconds();
      if v_limit is not null then
        v_max := least(v_max, greatest(0, v_limit * 60 - v_used));
      end if;
    else
      v_max := private.break_rule_short_max_seconds();
      if v_remain is not null then
        v_max := least(v_max, v_remain);
      end if;
    end if;
    if v_max <= 0 then
      raise exception 'no break minutes left' using errcode = '22023';
    end if;

    update public.assistant_break_rule_state
    set current_break_kind = v_kind,
        current_break_max_seconds = v_max,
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

    -- Day-wide: mark other shifts today as taken when main starts.
    if v_kind = 'main' then
      update public.assistant_break_rule_state
      set main_status = 'taken',
          updated_at = now()
      where user_id = v_me
        and day = private.tirane_day(v_start)
        and main_status in ('pending', 'available');
    end if;
  end if;

  return private.apply_assistant_status(v_me, v_status, now());
end;
$$;

alter function public.set_assistant_status(text) owner to postgres;
revoke all on function public.set_assistant_status(text) from public, anon;
grant execute on function public.set_assistant_status(text) to authenticated;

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

  if found and v_state.current_break_max_seconds is not null then
    v_max := v_state.current_break_max_seconds;
  elsif found and v_state.current_break_kind = 'main' then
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
      if v_state.current_break_max_seconds is not null then
        v_secs := least(v_secs, v_state.current_break_max_seconds);
      end if;
      update public.assistant_break_rule_state
      set last_break_ended_at = p_at,
          last_break_kind = v_kind,
          last_break_seconds = v_secs,
          current_break_kind = null,
          current_break_max_seconds = null,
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

notify pgrst, 'reload schema';
