-- Office clock owns Working / Off Work:
--   Office in  → Working
--   Office out → Off Work
-- Also: if someone taps Off Work while still Office-in, punch Office out
-- so hours stop. Idempotent Office in/out still re-syncs status.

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

  -- Already in / already out: still force status to match Office.
  if p_clocked_in and v_was then
    perform private.apply_assistant_status(v_me, 'working', now());
    return true;
  end if;
  if not p_clocked_in and not v_was then
    perform private.apply_assistant_status(v_me, 'off_work', now());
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
    perform private.apply_assistant_status(v_me, 'working', now());
  else
    perform private.apply_assistant_status(v_me, 'off_work', now());
  end if;

  return p_clocked_in;
end;
$$;

alter function public.set_office_clock(boolean) owner to postgres;
revoke all on function public.set_office_clock(boolean) from public, anon;
grant execute on function public.set_office_clock(boolean) to authenticated;

-- Keep set_assistant_status in sync with Office for Off Work.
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
      if p_break_minutes is null or p_break_minutes not in (5, 10, 15, 20) then
        raise exception 'pick a 5, 10, 15, or 20 minute break'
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
$$;

alter function public.set_assistant_status(text, integer) owner to postgres;
revoke all on function public.set_assistant_status(text, integer) from public, anon;
grant execute on function public.set_assistant_status(text, integer) to authenticated;

-- Repair anyone currently Office-in but Off Work → Working
do $$
declare
  r record;
begin
  for r in
    select s.user_id
    from public.assistant_work_status s
    join public.profiles p on p.id = s.user_id
    where p.is_active
      and p.role in ('assistant', 'manager')
      and s.status = 'off_work'
      and private.is_office_clocked_in(s.user_id)
  loop
    perform private.apply_assistant_status(r.user_id, 'working', now());
  end loop;
end $$;

notify pgrst, 'reload schema';
