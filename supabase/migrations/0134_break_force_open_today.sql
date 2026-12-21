-- Supervisor "Open break" must actually let the assistant press Break:
-- same-day force-open skips cooldown, peer slots, near-end lock, and the
-- 2h main wait (emergency short break). Minutes still required.

create table if not exists public.assistant_break_force_open (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  day date not null,
  opened_at timestamptz not null default now(),
  opened_by uuid references public.profiles (id) on delete set null
);

alter table public.assistant_break_force_open owner to postgres;
revoke all on table public.assistant_break_force_open from public, anon;
grant select on table public.assistant_break_force_open to authenticated;

create or replace function private.break_force_open_active(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.assistant_break_force_open f
    where f.user_id = p_user
      and f.day = private.eastern_day(now())
  );
$$;

alter function private.break_force_open_active(uuid) owner to postgres;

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
  v_start timestamptz;
  v_lock_at timestamptz;
  v_peer text;
  v_force boolean := private.break_force_open_active(p_user);
begin
  perform private.enforce_break_auto_end(p_user);

  if not private.is_office_clocked_in(p_user) then
    raise exception 'office clock in before taking a break' using errcode = '22023';
  end if;

  v_state := private.sync_break_rule_state(p_user);
  if v_state.user_id is null then
    raise exception 'office clock in before taking a break' using errcode = '22023';
  end if;

  if not v_force then
    v_cd := private.cooldown_ends_at(v_state);
    if v_cd is not null and now() < v_cd then
      raise exception 'break cooldown until %',
        to_char(v_cd at time zone 'America/New_York', 'HH24:MI')
        using errcode = '22023';
    end if;

    v_peer := private.break_slot_block_message(p_user);
    if v_peer is not null then
      raise exception '%', v_peer using errcode = '22023';
    end if;
  end if;

  if v_state.main_status = 'pending' then
    if v_force then
      -- Supervisor unlock: allow a short break before the 2h lunch unlock.
      v_kind := 'short';
    else
      v_to_main := greatest(
        0,
        private.break_rule_main_work_seconds()
          - private.shift_work_seconds(p_user, v_state.shift_started_at, now())
      );
      raise exception 'main break after 2 hours of work (% left)',
        to_char(make_interval(secs => v_to_main), 'HH24:MI:SS')
        using errcode = '22023';
    end if;
  elsif v_state.main_status = 'available' then
    v_kind := 'main';
  elsif v_state.main_status in ('taken', 'missed') then
    v_kind := 'short';
    if not v_force then
      v_start := coalesce(
        private.current_open_shift_started_at(p_user),
        v_state.shift_started_at
      );
      if v_start is null then
        raise exception 'office clock in before taking a break' using errcode = '22023';
      end if;
      v_lock_at := v_start
        + make_interval(secs => private.break_rule_max_shift_seconds_for_break(p_user));
      if now() >= v_lock_at then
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

-- Skip re-applying near-end / peer after assert when force-open is active.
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
  v_peer text;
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
  v_force boolean := private.break_force_open_active(p_user);
  v_window integer;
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
      if v_kind = 'main' then
        v_window := case
          when v_state.main_deadline_at is null then null
          else greatest(
            0,
            floor(extract(epoch from (v_state.main_deadline_at - now())))::integer
          )
        end;
        v_msg := case
          when v_force then 'Opened by supervisor · 30 min lunch'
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
        v_msg := case
          when v_force then 'Opened by supervisor · choose 5 or 10 min'
          else 'Choose 5 or 10 min'
        end;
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
      elsif v_force then
        v_kind := 'short';
        v_max := private.break_rule_short_max_seconds();
      else
        v_kind := null;
        v_max := null;
      end if;
  end;

  if v_can and v_kind = 'short' and not v_force then
    if v_start is not null
       and now() >= v_start + make_interval(secs => private.break_rule_max_shift_seconds_for_break(p_user)) then
      v_can := false;
      v_msg := 'Too close to the end of the shift for a break';
    end if;
  end if;

  if v_can and not v_force then
    v_peer := private.break_slot_block_message(p_user);
    if v_peer is not null then
      v_can := false;
      v_msg := v_peer;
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
  cooldown_ends_at := case when v_force then null else v_cd end;
  cooldown_left_seconds := case
    when v_force then 0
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
  v_peer text;
  r record;
  v_state public.assistant_break_rule_state%rowtype;
  v_cd timestamptz;
  v_day date := private.eastern_day(now());
  v_force boolean;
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
    v_force := private.break_force_open_active(r.id);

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
      when v_force then 0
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
      when v_force then 'short'
      else null
    end;

    shift_ends_at := case
      when v_state.shift_started_at is null then null
      else v_state.shift_started_at
        + make_interval(secs => private.break_rule_max_shift_seconds_for_break(r.id))
    end;

    can_break := false;
    message := null;
    if v_force then
      if remaining_break_seconds is not null and remaining_break_seconds <= 0 then
        message := 'No break minutes left';
      else
        can_break := true;
        message := case
          when main_status = 'available' then 'Opened by supervisor · 30 min lunch'
          else 'Opened by supervisor · choose 5 or 10 min'
        end;
      end if;
    elsif cooldown_left_seconds > 0 then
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
        message := 'Lunch window missed · minutes still in budget (5/10)';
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
        message := 'Short break · choose 5 or 10 min';
      end if;
    else
      message := 'Break not available';
    end if;

    if can_break and not v_force then
      v_peer := private.break_slot_block_message(r.id);
      if v_peer is not null then
        can_break := false;
        message := v_peer;
      end if;
    end if;

    return next;
  end loop;
end;
$$;

alter function public.list_assistant_break_rules() owner to postgres;
revoke all on function public.list_assistant_break_rules() from public, anon;
grant execute on function public.list_assistant_break_rules() to authenticated;

create or replace function public.open_assistant_break_today(p_user uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_day date := private.eastern_day(now());
  v_start timestamptz;
  v_elapsed numeric;
  v_need integer;
  v_used integer;
  v_limit integer;
  v_remain integer;
  v_state public.assistant_break_rule_state%rowtype;
  v_name text;
begin
  perform private.assert_clock_supervisor();
  perform private.assert_assistant_target(p_user);

  if not private.is_office_clocked_in(p_user) then
    raise exception 'that person must be Office clocked in first'
      using errcode = '22023';
  end if;

  v_start := private.current_open_shift_started_at(p_user);
  if v_start is null then
    raise exception 'that person must be Office clocked in first'
      using errcode = '22023';
  end if;

  -- Same-day force-open: Break button works even with peer/near-end/cooldown.
  insert into public.assistant_break_force_open (user_id, day, opened_at, opened_by)
  values (p_user, v_day, now(), v_actor)
  on conflict (user_id) do update
    set day = excluded.day,
        opened_at = excluded.opened_at,
        opened_by = excluded.opened_by;

  -- Expire any active cooldown for today's shift rows.
  update public.assistant_break_rule_state
  set last_break_ended_at = case
        when last_break_ended_at is null then null
        else now() - interval '2 hours'
      end,
      updated_at = now()
  where user_id = p_user
    and day = v_day
    and last_break_ended_at is not null
    and last_break_ended_at > now() - interval '2 hours';

  -- Raise today's hour goal so the near-end lock stays ahead if force-open expires.
  v_elapsed := extract(epoch from (now() - v_start));
  v_need := ceil((v_elapsed + private.break_rule_cutoff_before_end_seconds() + 3600) / 3600.0)::integer;
  v_need := greatest(v_need, private.day_work_hours(p_user, v_day));
  v_need := least(16, greatest(4, v_need));

  insert into public.assistant_day_work_hours (user_id, day, hours, updated_at, updated_by)
  values (p_user, v_day, v_need, now(), v_actor)
  on conflict (user_id, day) do update
    set hours = greatest(public.assistant_day_work_hours.hours, excluded.hours),
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by;

  select * into v_state
  from public.assistant_break_rule_state s
  where s.user_id = p_user
    and s.shift_started_at = v_start;
  v_used := private.break_used_seconds_today(p_user);
  v_limit := private.daily_break_limit_minutes(p_user);
  v_remain := private.remaining_break_seconds(p_user, v_state);
  if v_remain is null or v_remain < 10 * 60 then
    perform public.set_assistant_break_limit(
      p_user,
      v_day,
      greatest(coalesce(v_limit, 0), ((v_used + 14 * 60) / 60)::integer)
    );
  end if;

  select full_name into v_name from public.profiles where id = p_user;
  perform private.audit(
    v_actor,
    'break.opened_for_day',
    'profile',
    p_user,
    null,
    jsonb_build_object(
      'day', v_day,
      'hours', v_need,
      'full_name', v_name,
      'force_open', true
    )
  );

  return true;
end;
$$;

alter function public.open_assistant_break_today(uuid) owner to postgres;
revoke all on function public.open_assistant_break_today(uuid) from public, anon;
grant execute on function public.open_assistant_break_today(uuid) to authenticated;

notify pgrst, 'reload schema';
