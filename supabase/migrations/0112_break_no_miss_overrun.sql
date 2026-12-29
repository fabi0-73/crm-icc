-- Break policy updates:
-- 1) Main unlocks after 2h of work; no miss window (stays available until taken).
-- 2) Chosen break length is a plan, not a hard auto-return. After it elapses,
--    stay on Break and keep consuming remaining daily break minutes until the
--    assistant taps Working (or the daily break budget is exhausted).

-- ---------- No miss window ----------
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
  v_day := private.eastern_day(v_start);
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
      when v_flags.main_status = 'taken' then 'taken'
      when v_flags.main_status = 'missed' then 'missed'
      else 'pending'
    end,
    case
      when v_flags.effective_cap_minutes is distinct from private.break_rule_miss_cap_minutes()
        then v_flags.effective_cap_minutes
      else null
    end,
    v_flags.last_break_ended_at,
    v_flags.last_break_kind,
    v_flags.last_break_seconds,
    v_now
  )
  on conflict (user_id, shift_started_at) do update
    set day = excluded.day,
        main_status = case
          when public.assistant_break_rule_state.main_status in ('taken', 'missed')
            then public.assistant_break_rule_state.main_status
          when excluded.main_status in ('taken', 'missed')
            then excluded.main_status
          else public.assistant_break_rule_state.main_status
        end,
        effective_cap_minutes = case
          when public.assistant_break_rule_state.effective_cap_minutes
                 is distinct from private.break_rule_miss_cap_minutes()
            then public.assistant_break_rule_state.effective_cap_minutes
          when excluded.effective_cap_minutes
                 is distinct from private.break_rule_miss_cap_minutes()
            then excluded.effective_cap_minutes
          else null
        end,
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

  if v_flags.main_status = 'taken'
     and v_state.main_status in ('pending', 'available') then
    update public.assistant_break_rule_state
    set main_status = 'taken',
        updated_at = v_now
    where user_id = p_user and shift_started_at = v_start
    returning * into v_state;
  end if;

  v_work := private.shift_work_seconds(p_user, v_start, v_now);

  -- Unlock main after 2h; keep available until taken (no deadline / miss).
  if v_state.main_status = 'pending'
     and v_work >= private.break_rule_main_work_seconds() then
    update public.assistant_break_rule_state
    set main_status = 'available',
        main_unlocked_at = coalesce(main_unlocked_at, v_now),
        main_deadline_at = null,
        updated_at = v_now
    where user_id = p_user and shift_started_at = v_start
    returning * into v_state;
  end if;

  -- Clear any old deadline so the UI stops showing a miss countdown.
  if v_state.main_status = 'available' and v_state.main_deadline_at is not null then
    update public.assistant_break_rule_state
    set main_deadline_at = null,
        updated_at = v_now
    where user_id = p_user and shift_started_at = v_start
    returning * into v_state;
  end if;

  return v_state;
end;
$$;

alter function private.sync_break_rule_state(uuid) owner to postgres;

-- ---------- Overrun: stay on Break past chosen length ----------
create or replace function private.enforce_break_auto_end(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.assistant_work_status;
  v_state public.assistant_break_rule_state%rowtype;
  v_limit integer;
  v_used integer;
  v_budget integer;
begin
  perform private.ensure_assistant_work_row(p_user);
  select * into v_row from public.assistant_work_status where user_id = p_user;
  if v_row.status is distinct from 'break' then
    return;
  end if;

  -- Only force Working when the daily break budget is fully used.
  -- Chosen 5/10/15 (or 30m main) is a plan: after it passes, leftover
  -- break minutes keep being consumed until they tap Working.
  v_limit := private.daily_break_limit_minutes(p_user);
  if v_limit is null then
    return;
  end if;
  v_budget := v_limit * 60;
  v_used := private.break_used_seconds_today(p_user);
  if v_used < v_budget then
    return;
  end if;

  perform private.apply_assistant_status(p_user, 'working', now());
end;
$$;

alter function private.enforce_break_auto_end(uuid) owner to postgres;

-- Allow short break of 5/10/15 OR "use remaining" (any positive minutes
-- that fit the leftover budget).
create or replace function public.set_assistant_status(
  p_status text,
  p_break_minutes integer default null
)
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
  v_use_remaining boolean := false;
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
  perform private.reconcile_manager_status(v_me);

  select * into v_row from public.assistant_work_status where user_id = v_me;
  if v_row.status is not distinct from v_status then
    return v_row;
  end if;

  if v_role = 'manager' then
    if v_status in ('working', 'break')
       and not private.manager_is_clocked_in(v_me) then
      raise exception 'clock in before setting Working or Break'
        using errcode = '22023';
    end if;
    return private.apply_assistant_status(v_me, v_status, now());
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
      if p_break_minutes is null or p_break_minutes <= 0 then
        raise exception 'pick a 5, 10, or 15 minute break' using errcode = '22023';
      end if;
      if p_break_minutes in (5, 10, 15) then
        v_max := p_break_minutes * 60;
      elsif v_remain is not null and p_break_minutes * 60 = v_remain then
        -- Explicit "use remaining" choice.
        v_use_remaining := true;
        v_max := v_remain;
      elsif v_remain is not null
            and p_break_minutes * 60 <= v_remain
            and p_break_minutes not in (5, 10, 15) then
        v_use_remaining := true;
        v_max := p_break_minutes * 60;
      else
        raise exception 'pick a 5, 10, or 15 minute break' using errcode = '22023';
      end if;
      if v_remain is not null then
        v_max := least(v_max, v_remain);
      end if;
      if not v_use_remaining and v_max < p_break_minutes * 60 then
        raise exception 'not enough break minutes left for a % minute break',
          p_break_minutes
          using errcode = '22023';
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

    if v_kind = 'main' then
      update public.assistant_break_rule_state
      set main_status = 'taken',
          updated_at = now()
      where user_id = v_me
        and day = private.eastern_day(v_start)
        and main_status in ('pending', 'available', 'missed');
    end if;
  end if;

  return private.apply_assistant_status(v_me, v_status, now());
end;
$$;

alter function public.set_assistant_status(text, integer) owner to postgres;
revoke all on function public.set_assistant_status(text, integer) from public, anon;
grant execute on function public.set_assistant_status(text, integer) to authenticated;

-- Snapshot: clearer messages, no miss-window countdown.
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
  v_work integer := 0;
  v_cd timestamptz;
  v_remain integer;
  v_can boolean := false;
  v_kind text := null;
  v_max integer := null;
  v_msg text := null;
  v_row public.assistant_work_status;
  v_today date := private.eastern_day(now());
  v_goal integer;
  v_worked integer;
  v_left integer;
  v_elapsed integer;
  v_chosen integer;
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
      if v_kind = 'short' and v_remain is not null then
        v_max := least(v_max, v_remain);
      end if;
      v_msg := case
        when v_kind = 'main' then 'Main break ready (up to 30 min) — tap Break'
        else 'Choose 5, 10, or 15 min (or use remaining)'
      end;
    else
      v_can := false;
      v_kind := coalesce(v_state.current_break_kind, 'short');
      v_chosen := coalesce(
        v_state.current_break_max_seconds,
        case
          when v_kind = 'main' then private.break_rule_main_max_seconds()
          else private.break_rule_short_max_seconds()
        end
      );
      v_max := v_chosen;
      v_elapsed := greatest(
        0,
        floor(extract(epoch from (now() - v_row.status_since)))::integer
      );
      if v_elapsed > v_chosen then
        v_msg := 'Past planned break — leftover break minutes still counting. Tap Working when done.';
      else
        v_msg := case
          when v_kind = 'main' then 'On main break'
          else 'On break'
        end;
      end if;
    end if;
  exception
    when others then
      v_can := false;
      v_msg := SQLERRM;
      if v_state is not null and v_state.main_status = 'available' then
        v_kind := 'main';
        v_max := private.break_rule_main_max_seconds();
      elsif v_state is not null and v_state.main_status in ('taken', 'missed') then
        v_kind := 'short';
        v_max := private.break_rule_short_max_seconds();
      else
        v_kind := null;
        v_max := null;
      end if;
  end;

  if v_can and v_kind = 'short' then
    v_goal := private.day_work_hours(p_user, v_today) * 3600;
    v_worked := private.clock_work_seconds(
      p_user,
      private.eastern_day_start(v_today),
      private.eastern_day_start(v_today + 1)
    );
    v_left := v_goal - v_worked;
    if v_left <= private.break_rule_cutoff_before_end_seconds() then
      v_can := false;
      v_msg := 'Too close to the end of the shift for a break';
    end if;
  end if;

  user_id := p_user;
  full_name := v_prof.full_name;
  public_name := v_prof.public_name;
  shift_started_at := v_start;
  shift_ends_at := null;
  cutoff_at := null;
  work_seconds := v_work;
  work_to_main_seconds := greatest(
    0,
    private.break_rule_main_work_seconds() - v_work
  );
  main_status := coalesce(v_state.main_status, 'pending');
  main_unlocked_at := v_state.main_unlocked_at;
  main_deadline_at := null;
  main_window_left_seconds := null;
  can_break := v_can;
  break_kind := v_kind;
  max_break_seconds := v_max;
  remaining_break_seconds := v_remain;
  break_limit_minutes := private.daily_break_limit_minutes(p_user);
  effective_cap_minutes := private.effective_break_cap_minutes(p_user, v_state);
  break_used_seconds := private.break_used_seconds_today(p_user);
  cooldown_ends_at := v_cd;
  cooldown_left_seconds := case
    when v_cd is null or v_cd <= now() then 0
    else greatest(0, floor(extract(epoch from (v_cd - now())))::integer)
  end;
  current_break_kind := v_state.current_break_kind;
  current_break_started_at := case
    when v_row.status = 'break' then v_row.status_since
    else null
  end;
  current_break_max_seconds := v_state.current_break_max_seconds;
  standing_end_time := null;
  override_end_time := null;
  override_day := null;
  message := v_msg;
  return next;
end;
$$;

alter function private.break_rules_row(uuid) owner to postgres;

-- Board copy: main is ready (no timed miss window).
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
    main_window_left_seconds := null;
    break_kind := null;

    if not private.is_office_clocked_in(r.id) then
      main_status := 'n_a';
      can_break := false;
      remaining_break_seconds := null;
      break_used_seconds := private.break_used_seconds_today(r.id);
      effective_cap_minutes := null;
      cooldown_left_seconds := 0;
      work_to_main_seconds := null;
      message := 'Office clock in before taking a break';
      return next;
      continue;
    end if;

    v_state := private.sync_break_rule_state(r.id);
    main_status := coalesce(v_state.main_status, 'pending');
    break_used_seconds := private.break_used_seconds_today(r.id);
    effective_cap_minutes := private.effective_break_cap_minutes(r.id, v_state);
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
      message := 'Main break ready (up to 30 min)';
    elsif main_status in ('missed', 'taken') then
      if v_left <= private.break_rule_cutoff_before_end_seconds() then
        message := 'Too close to the end of the shift for a break';
      elsif remaining_break_seconds is not null and remaining_break_seconds <= 0 then
        message := 'No break minutes left';
      else
        can_break := true;
        message := 'Short break · choose 5, 10, or 15 minutes (or remaining)';
      end if;
    else
      message := 'Break not available';
    end if;

    return next;
  end loop;
end;
$$;

alter function public.list_assistant_break_rules() owner to postgres;
revoke all on function public.list_assistant_break_rules() from public, anon;
grant execute on function public.list_assistant_break_rules() to authenticated;

notify pgrst, 'reload schema';
