-- Fix list_assistant_break_rules: use v_state.shift_started_at (not a bare column).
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
        message := 'Lunch window missed · minutes still in budget (5/10/15/20)';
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
        message := 'Short break · choose 5, 10, 15, or 20 min';
      end if;
    else
      message := 'Break not available';
    end if;

    return next;
  end loop;
end;
$function$;


notify pgrst, 'reload schema';
