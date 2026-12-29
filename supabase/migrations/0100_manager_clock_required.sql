-- Managers: Working / Break only while clocked into a group.
-- They are not on the assistant main/short break rules.
-- Stale Working while clocked out is cleared to Off Work.

create or replace function private.manager_is_clocked_in(p_user uuid)
returns boolean
language sql
stable
as $$
  select exists (
    select 1 from public.staff_clock c
    where c.user_id = p_user and c.clocked_in
  )
$$;

alter function private.manager_is_clocked_in(uuid) owner to postgres;

create or replace function private.reconcile_manager_status(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
  v_status text;
begin
  select role into v_role from public.profiles where id = p_user and is_active;
  if v_role is distinct from 'manager' then
    return;
  end if;
  if private.manager_is_clocked_in(p_user) then
    return;
  end if;
  select s.status into v_status
  from public.assistant_work_status s
  where s.user_id = p_user;
  if v_status in ('working', 'break') then
    perform private.apply_assistant_status(p_user, 'off_work', now());
  end if;
end;
$$;

alter function private.reconcile_manager_status(uuid) owner to postgres;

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
  perform private.reconcile_manager_status(v_me);

  select * into v_row from public.assistant_work_status where user_id = v_me;
  if v_row.status is not distinct from v_status then
    return v_row;
  end if;

  -- Managers: Working / Break only after clock-in. No assistant break-rule gate.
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

-- Managers do not use assistant break-rule snapshots.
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
  v_prof record;
  v_clocked boolean;
  v_status text;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  if v_role = 'manager' then
    perform private.reconcile_manager_status(v_me);
    select p.id, p.full_name, p.public_name into v_prof
    from public.profiles p where p.id = v_me;
    v_clocked := private.manager_is_clocked_in(v_me);
    select s.status into v_status from public.assistant_work_status s where s.user_id = v_me;
    user_id := v_me;
    full_name := v_prof.full_name;
    public_name := v_prof.public_name;
    shift_started_at := null;
    shift_ends_at := null;
    cutoff_at := null;
    work_seconds := 0;
    work_to_main_seconds := 0;
    main_status := 'n_a';
    main_unlocked_at := null;
    main_deadline_at := null;
    main_window_left_seconds := null;
    -- No assistant break-rule UI for managers; buttons stay available when clocked in.
    can_break := false;
    break_kind := null;
    max_break_seconds := null;
    remaining_break_seconds := null;
    break_limit_minutes := null;
    effective_cap_minutes := null;
    break_used_seconds := 0;
    cooldown_ends_at := null;
    cooldown_left_seconds := 0;
    current_break_kind := null;
    current_break_started_at := null;
    current_break_max_seconds := null;
    standing_end_time := null;
    override_end_time := null;
    override_day := null;
    message := case
      when not v_clocked then 'Clock in to set Working or Break'
      else null
    end;
    return next;
    return;
  end if;

  return query select * from private.break_rules_row(v_me);
end;
$$;

alter function public.get_my_break_rules() owner to postgres;
revoke all on function public.get_my_break_rules() from public, anon;
grant execute on function public.get_my_break_rules() to authenticated;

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
  perform private.reconcile_manager_status(v_me);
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

-- Clock board: managers who are not clocked in never show Working / Break.
create or replace function public.list_staff_clock(
  p_period text default 'today',
  p_day date default null
)
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  role text,
  clocked_in boolean,
  work_status text,
  clocked_rooms text[],
  active_rooms text[],
  active_room_count integer,
  last_clock_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_period text := lower(btrim(coalesce(p_period, 'today')));
  v_from date;
  v_to date;
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  if v_period = 'custom' then
    if p_day is null then
      raise exception 'pick a date' using errcode = '22023';
    end if;
    v_from := p_day;
    v_to := p_day;
  elsif v_period = 'today' then
    v_from := private.shift_day(now());
    v_to := v_from;
  elsif v_period = 'week' then
    v_to := private.shift_day(now());
    v_from := v_to - (extract(isodow from v_to)::integer - 1);
  elsif v_period = 'month' then
    v_to := private.shift_day(now());
    v_from := date_trunc('month', v_to::timestamp)::date;
  elsif v_period = 'all' then
    v_from := date '2000-01-01';
    v_to := private.shift_day(now());
  else
    raise exception 'unknown period' using errcode = '22023';
  end if;

  return query
  select
    p.id,
    p.full_name,
    p.public_name,
    p.role,
    exists (
      select 1
      from public.room_members rm
      join public.rooms r on r.id = rm.room_id and r.type = 'agent_workspace'
      left join public.staff_clock c
        on c.user_id = p.id and c.room_id = rm.room_id
      where rm.user_id = p.id
        and case
          when p.role = 'manager' then coalesce(c.clocked_in, false)
          else coalesce(c.clocked_in, true)
        end
    ),
    case
      when p.role = 'manager'
           and not exists (
             select 1 from public.staff_clock c
             where c.user_id = p.id and c.clocked_in
           )
        then 'off_work'
      else coalesce(s.status, 'off_work')
    end,
    coalesce((
      select array_agg(x.name order by x.name)
      from (
        select distinct r.name
        from public.staff_clock_events e
        join public.rooms r on r.id = e.room_id
        where e.user_id = p.id
          and e.clocked_in = true
          and e.room_id is not null
          and private.shift_day(e.created_at) between v_from and v_to
      ) x
    ), '{}'::text[]),
    coalesce((
      select array_agg(x.name order by x.name)
      from (
        select distinct r.name
        from public.room_members rm
        join public.rooms r on r.id = rm.room_id and r.type = 'agent_workspace'
        left join public.staff_clock c
          on c.user_id = p.id and c.room_id = rm.room_id
        where rm.user_id = p.id
          and case
            when p.role = 'manager' then coalesce(c.clocked_in, false)
            else coalesce(c.clocked_in, true)
          end
      ) x
    ), '{}'::text[]),
    (
      select count(*)::integer
      from public.room_members rm
      join public.rooms r on r.id = rm.room_id and r.type = 'agent_workspace'
      left join public.staff_clock c
        on c.user_id = p.id and c.room_id = rm.room_id
      where rm.user_id = p.id
        and case
          when p.role = 'manager' then coalesce(c.clocked_in, false)
          else coalesce(c.clocked_in, true)
        end
    ),
    coalesce(
      (
        select max(e.created_at)
        from public.staff_clock_events e
        where e.user_id = p.id
      ),
      (
        select max(c.updated_at)
        from public.staff_clock c
        where c.user_id = p.id
      )
    )
  from public.profiles p
  left join public.assistant_work_status s on s.user_id = p.id
  where p.is_active
    and p.role in ('assistant', 'manager')
  order by p.role, p.full_name;
end;
$$;

alter function public.list_staff_clock(text, date) owner to postgres;
revoke all on function public.list_staff_clock(text, date) from public, anon;
grant execute on function public.list_staff_clock(text, date) to authenticated;

-- Clear managers who are Working/Break while clocked out right now.
do $$
declare
  r record;
begin
  for r in
    select p.id
    from public.profiles p
    join public.assistant_work_status s on s.user_id = p.id
    where p.role = 'manager'
      and p.is_active
      and s.status in ('working', 'break')
      and not exists (
        select 1 from public.staff_clock c
        where c.user_id = p.id and c.clocked_in
      )
  loop
    perform private.apply_assistant_status(r.id, 'off_work', now());
  end loop;
end $$;

notify pgrst, 'reload schema';
