
-- Short breaks: 10 minutes only (remove 5/15/20 choices).

create or replace function private.break_rule_short_max_seconds()
returns integer language sql immutable
as $$ select 600 $$;

alter function private.break_rule_short_max_seconds() owner to postgres;



CREATE OR REPLACE FUNCTION public.set_assistant_status(p_status text, p_break_minutes integer DEFAULT NULL::integer)
 RETURNS assistant_work_status
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  perform private.reconcile_manager_status(v_me);

  select * into v_row from public.assistant_work_status where user_id = v_me;
  if v_row.status is not distinct from v_status then
    return v_row;
  end if;

  -- Off Work while Office-in → punch Office out (hours stop).
  if v_status = 'off_work' and private.is_office_clocked_in(v_me) then
    perform pg_advisory_xact_lock(871002, hashtext(v_me::text));
    insert into public.office_clock (user_id, clocked_in, updated_at)
    values (v_me, false, now())
    on conflict (user_id) do update
      set clocked_in = false,
          updated_at = now();
    insert into public.office_clock_events (user_id, clocked_in)
    values (v_me, false);
  end if;

  -- Working requires Office in (next shift starts with Office clock in).
  if v_status = 'working' and not private.is_office_clocked_in(v_me) then
    raise exception 'Office clock in before setting Working'
      using errcode = '22023';
  end if;

  if v_role = 'manager' then
    if v_status = 'break' and not private.manager_is_clocked_in(v_me) then
      raise exception 'clock in before setting Break'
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
      if p_break_minutes is null or p_break_minutes is distinct from 10 then
        raise exception 'short breaks are 10 minutes'
          using errcode = '22023';
      end if;
      v_max := p_break_minutes * 60;
      if v_remain is not null then
        v_max := least(v_max, v_remain);
      end if;
      if v_max < p_break_minutes * 60 then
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
$function$;

CREATE OR REPLACE FUNCTION private.break_rules_row(p_user uuid)
 RETURNS TABLE(user_id uuid, full_name text, public_name text, shift_started_at timestamp with time zone, shift_ends_at timestamp with time zone, cutoff_at timestamp with time zone, work_seconds integer, work_to_main_seconds integer, main_status text, main_unlocked_at timestamp with time zone, main_deadline_at timestamp with time zone, main_window_left_seconds integer, can_break boolean, break_kind text, max_break_seconds integer, remaining_break_seconds integer, break_limit_minutes integer, effective_cap_minutes integer, break_used_seconds integer, cooldown_ends_at timestamp with time zone, cooldown_left_seconds integer, current_break_kind text, current_break_started_at timestamp with time zone, current_break_max_seconds integer, standing_end_time time without time zone, override_end_time time without time zone, override_day date, message text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  v_window integer;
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
      if v_kind = 'main' then
        v_window := case
          when v_state.main_deadline_at is null then null
          else greatest(
            0,
            floor(extract(epoch from (v_state.main_deadline_at - now())))::integer
          )
        end;
        v_msg := case
          when v_window is null then '30 min lunch ready — tap Break'
          else format(
            '30 min lunch ready · %s left to start',
            case
              when v_window >= 3600 then
                (v_window / 3600)::text || 'h ' || ((v_window % 3600) / 60)::text || 'm'
              when v_window >= 60 then (v_window / 60)::text || 'm'
              else v_window::text || 's'
            end
          )
        end;
      else
        v_msg := '10 min short break';
      end if;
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
        v_msg := 'Past planned break — leftover still counting. Tap Working when done.';
      else
        v_msg := case
          when v_kind = 'main' then 'On 30 min lunch'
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
    -- Lock short breaks after 6h40m into the Office shift.
    if v_start is not null
       and now() >= v_start + make_interval(secs => private.break_rule_max_shift_seconds_for_break(p_user)) then
      v_can := false;
      v_msg := 'Too close to the end of the shift for a break';
    end if;
  end if;

  user_id := p_user;
  full_name := v_prof.full_name;
  public_name := v_prof.public_name;
  shift_started_at := v_start;
  shift_ends_at := case
    when v_start is null then null
    else v_start + make_interval(secs => private.break_rule_max_shift_seconds_for_break(p_user))
  end;
  cutoff_at := shift_ends_at;
  work_seconds := v_work;
  work_to_main_seconds := greatest(
    0,
    private.break_rule_main_work_seconds() - v_work
  );
  main_status := coalesce(v_state.main_status, 'pending');
  main_unlocked_at := v_state.main_unlocked_at;
  main_deadline_at := v_state.main_deadline_at;
  main_window_left_seconds := case
    when v_state.main_deadline_at is null then null
    else greatest(0, floor(extract(epoch from (v_state.main_deadline_at - now())))::integer)
  end;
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
$function$;

CREATE OR REPLACE FUNCTION public.list_assistant_break_rules()
 RETURNS TABLE(user_id uuid, main_status text, can_break boolean, break_kind text, remaining_break_seconds integer, break_used_seconds integer, effective_cap_minutes integer, cooldown_left_seconds integer, work_to_main_seconds integer, main_window_left_seconds integer, standing_end_time time without time zone, override_end_time time without time zone, override_day date, shift_ends_at timestamp with time zone, message text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
      effective_cap_minutes := null;
      cooldown_left_seconds := 0;
      work_to_main_seconds := null;
      main_window_left_seconds := null;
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
      message := '30 min lunch after 2 hours of work';
    elsif main_status = 'available' then
      can_break := true;
      message := case
        when main_window_left_seconds is null then '30 min lunch ready'
        else '30 min lunch window open'
      end;
    elsif main_status = 'missed' then
      if v_state.shift_started_at is not null
         and now() >= v_state.shift_started_at
           + make_interval(secs => private.break_rule_max_shift_seconds_for_break(r.id)) then
        message := 'Too close to the end of the shift for a break';
      elsif remaining_break_seconds is not null and remaining_break_seconds <= 0 then
        message := 'No break minutes left';
      else
        can_break := true;
        message := 'Lunch window missed · minutes still in budget (10)';
      end if;
    elsif main_status = 'taken' then
      if v_state.shift_started_at is not null
         and now() >= v_state.shift_started_at
           + make_interval(secs => private.break_rule_max_shift_seconds_for_break(r.id)) then
        message := 'Too close to the end of the shift for a break';
      elsif remaining_break_seconds is not null and remaining_break_seconds <= 0 then
        message := 'No break minutes left';
      else
        can_break := true;
        message := 'Short break · 10 min';
      end if;
    else
      message := 'Break not available';
    end if;

    return next;
  end loop;
end;
$function$;


notify pgrst, 'reload schema';
