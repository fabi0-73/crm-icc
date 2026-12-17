-- Custom period: start day + end day (Eastern calendar dates).

drop function if exists private.hour_period_bounds(text, date);
drop function if exists private.hour_period_bounds(text, date, date);

create or replace function private.hour_period_bounds(
  p_period text,
  p_day date default null,
  p_end_day date default null,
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
      raise exception 'pick a start date' using errcode = '22023';
    end if;
    d0 := p_day;
    d1 := coalesce(p_end_day, p_day);
    if d1 < d0 then
      d0 := d1;
      d1 := p_day;
    end if;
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

alter function private.hour_period_bounds(text, date, date) owner to postgres;

drop function if exists public.list_assistant_hour_board(text, date);
create or replace function public.list_assistant_hour_board(
  p_period text default 'today',
  p_day date default null,
  p_end_day date default null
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
  select * into bounds from private.hour_period_bounds(p_period, p_day, p_end_day);
  if lower(btrim(coalesce(p_period, 'today'))) = 'today' then
    v_break_day := bounds.d0;
  elsif lower(btrim(coalesce(p_period, 'today'))) = 'custom' then
    v_break_day := bounds.d1;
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

alter function public.list_assistant_hour_board(text, date, date) owner to postgres;
revoke all on function public.list_assistant_hour_board(text, date, date) from public, anon;
grant execute on function public.list_assistant_hour_board(text, date, date) to authenticated;

drop function if exists public.list_assistant_hour_days(text, date);
create or replace function public.list_assistant_hour_days(
  p_period text default 'today',
  p_day date default null,
  p_end_day date default null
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
  select * into bounds from private.hour_period_bounds(p_period, p_day, p_end_day);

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

alter function public.list_assistant_hour_days(text, date, date) owner to postgres;
revoke all on function public.list_assistant_hour_days(text, date, date) from public, anon;
grant execute on function public.list_assistant_hour_days(text, date, date) to authenticated;

drop function if exists public.list_staff_clock(text, date);
create or replace function public.list_staff_clock(
  p_period text default 'today',
  p_day date default null,
  p_end_day date default null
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
  bounds record;
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  select * into bounds from private.hour_period_bounds(p_period, p_day, p_end_day);

  return query
  select
    p.id,
    p.full_name,
    p.public_name,
    p.role,
    private.is_office_clocked_in(p.id),
    coalesce(s.status, 'off_work'),
    coalesce((
      select array_agg(x.name order by x.name)
      from (
        select distinct r.name
        from public.staff_clock_events e
        join public.rooms r on r.id = e.room_id
        where e.user_id = p.id
          and e.clocked_in = true
          and e.room_id is not null
          and private.eastern_day(e.created_at) between bounds.d0 and bounds.d1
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
        from public.office_clock_events e
        where e.user_id = p.id
      ),
      (
        select max(c.updated_at)
        from public.office_clock c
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

alter function public.list_staff_clock(text, date, date) owner to postgres;
revoke all on function public.list_staff_clock(text, date, date) from public, anon;
grant execute on function public.list_staff_clock(text, date, date) to authenticated;

drop function if exists public.list_staff_status_totals(text, date);
create or replace function public.list_staff_status_totals(
  p_period text default 'today',
  p_day date default null,
  p_end_day date default null
)
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  role text,
  working_minutes integer,
  break_minutes integer,
  off_work_minutes integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  bounds record;
  v_start timestamptz;
  v_end timestamptz;
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  select * into bounds from private.hour_period_bounds(p_period, p_day, p_end_day);
  v_start := private.eastern_day_start(bounds.d0);
  v_end := private.eastern_day_start(bounds.d1 + 1);

  return query
  with break_clipped as (
    select
      sp.user_id,
      extract(epoch from (
        least(coalesce(sp.ended_at, now()), v_end)
        - greatest(sp.started_at, v_start)
      )) as secs
    from public.assistant_status_spans sp
    where sp.started_at < v_end
      and coalesce(sp.ended_at, now()) > v_start
      and sp.status = 'break'
  ),
  break_totals as (
    select
      b.user_id,
      coalesce(sum(b.secs), 0) as break_secs
    from break_clipped b
    where b.secs > 0
    group by b.user_id
  )
  select
    p.id,
    p.full_name,
    p.public_name,
    p.role,
    greatest(
      0,
      floor(private.clock_work_seconds(p.id, v_start, v_end) / 60.0)::integer
    ),
    case
      when coalesce(bt.break_secs, 0) <= 0 then 0
      else floor(bt.break_secs / 60.0)::integer
    end,
    0::integer
  from public.profiles p
  left join break_totals bt on bt.user_id = p.id
  where p.is_active
    and p.role in ('assistant', 'manager')
  order by p.role, p.full_name;
end;
$$;

alter function public.list_staff_status_totals(text, date, date) owner to postgres;
revoke all on function public.list_staff_status_totals(text, date, date) from public, anon;
grant execute on function public.list_staff_status_totals(text, date, date) to authenticated;

drop function if exists public.clear_staff_status_totals(text, date);
create or replace function public.clear_staff_status_totals(
  p_period text default 'today',
  p_day date default null,
  p_end_day date default null
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  bounds record;
  v_from date;
  v_to date;
  v_start timestamptz;
  v_end timestamptz;
  v_now timestamptz := now();
  v_includes_now boolean;
  v_today date := private.eastern_day(now());
  r record;
  v_deleted integer := 0;
  v_n integer;
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  select * into bounds from private.hour_period_bounds(p_period, p_day, p_end_day);
  v_from := bounds.d0;
  v_to := bounds.d1;
  v_start := private.eastern_day_start(v_from);
  v_end := private.eastern_day_start(v_to + 1);
  v_includes_now := v_now >= v_start and v_now < v_end;

  delete from public.assistant_status_spans sp
  using public.profiles p
  where sp.user_id = p.id
    and p.is_active
    and p.role in ('assistant', 'manager')
    and sp.ended_at is not null
    and sp.started_at >= v_start
    and sp.ended_at <= v_end;
  get diagnostics v_n = row_count;
  v_deleted := v_deleted + v_n;

  update public.assistant_status_spans sp
  set ended_at = v_start
  from public.profiles p
  where sp.user_id = p.id
    and p.is_active
    and p.role in ('assistant', 'manager')
    and sp.ended_at is not null
    and sp.started_at < v_start
    and sp.ended_at > v_start
    and sp.ended_at <= v_end;
  get diagnostics v_n = row_count;
  v_deleted := v_deleted + v_n;

  update public.assistant_status_spans sp
  set started_at = v_end
  from public.profiles p
  where sp.user_id = p.id
    and p.is_active
    and p.role in ('assistant', 'manager')
    and sp.ended_at is not null
    and sp.started_at >= v_start
    and sp.started_at < v_end
    and sp.ended_at > v_end;
  get diagnostics v_n = row_count;
  v_deleted := v_deleted + v_n;

  for r in
    select sp.id, sp.user_id, sp.status, sp.ended_at
    from public.assistant_status_spans sp
    join public.profiles p on p.id = sp.user_id
    where p.is_active
      and p.role in ('assistant', 'manager')
      and sp.ended_at is not null
      and sp.started_at < v_start
      and sp.ended_at > v_end
  loop
    update public.assistant_status_spans
    set ended_at = v_start
    where id = r.id;
    insert into public.assistant_status_spans (user_id, status, started_at, ended_at)
    values (r.user_id, r.status, v_end, r.ended_at);
    v_deleted := v_deleted + 1;
  end loop;

  for r in
    select sp.id, sp.user_id, sp.status, sp.started_at
    from public.assistant_status_spans sp
    join public.profiles p on p.id = sp.user_id
    where p.is_active
      and p.role in ('assistant', 'manager')
      and sp.ended_at is null
      and sp.started_at < v_end
  loop
    if r.started_at < v_start then
      update public.assistant_status_spans
      set ended_at = v_start
      where id = r.id;
      insert into public.assistant_status_spans (user_id, status, started_at)
      values (
        r.user_id,
        r.status,
        case when v_includes_now then v_now else v_end end
      );
    else
      update public.assistant_status_spans
      set started_at = case when v_includes_now then v_now else v_end end
      where id = r.id;
    end if;
    v_deleted := v_deleted + 1;
  end loop;

  if v_from <= v_today and v_to >= v_today then
    update public.assistant_work_status s
    set
      working_minutes = 0,
      break_minutes = 0,
      status_since = v_now,
      minutes_day = v_today,
      updated_at = v_now
    from public.profiles p
    where s.user_id = p.id
      and p.is_active
      and p.role in ('assistant', 'manager');
  end if;

  return v_deleted;
end;
$$;

alter function public.clear_staff_status_totals(text, date, date) owner to postgres;
revoke all on function public.clear_staff_status_totals(text, date, date) from public, anon;
grant execute on function public.clear_staff_status_totals(text, date, date) to authenticated;

notify pgrst, 'reload schema';
