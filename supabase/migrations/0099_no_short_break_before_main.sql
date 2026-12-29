-- Short breaks only after the main break is taken or missed.
-- Before 2 hours of work, Break stays locked (main is not available yet).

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
  v_to_main integer;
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
    v_end := private.resolve_shift_end_at(p_user, v_state.shift_started_at);
    if v_end is not null then
      v_cutoff := v_end - make_interval(secs => private.break_rule_cutoff_before_end_seconds());
      if now() >= v_cutoff then
        raise exception 'too close to the end of the shift for a break'
          using errcode = '22023';
      end if;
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

notify pgrst, 'reload schema';
