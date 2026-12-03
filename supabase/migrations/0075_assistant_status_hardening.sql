-- 0075: Harden Working / Break / Off Work
-- 1) Restore assistant_went_offline (client calls only when last tab leaves)
-- 2) Clip minute totals to the current shift day (noon Tirane)
-- 3) Align Break day bounds with shift_day
-- 4) Owner can SELECT assistant_work_status (realtime)
-- 5) Break list: current break for today; historical for past days
-- 9/10) Consistent minute floor; no-op when status unchanged
-- 7) Clock status totals no longer count Off Work minutes

-- ---------- 4. Owner realtime SELECT ----------
drop policy if exists assistant_work_status_select on public.assistant_work_status;
create policy assistant_work_status_select on public.assistant_work_status
  for select using (
    user_id = auth.uid()
    or private.current_user_role() in ('admin', 'owner', 'manager')
  );

-- ---------- 2. Clip elapsed minutes to current shift day ----------
create or replace function private.shift_day_start(p_day date)
returns timestamptz
language sql
immutable
as $$
  -- Shift day D runs noon Tirane on D → noon Tirane on D+1.
  select ((p_day::timestamp + interval '12 hours') at time zone 'Europe/Tirane')
$$;

alter function private.shift_day_start(date) owner to postgres;

create or replace function private.flush_assistant_status(p_user uuid)
returns public.assistant_work_status
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.assistant_work_status;
  v_day date := private.shift_day(now());
  v_day_start timestamptz := private.shift_day_start(v_day);
  v_mins integer;
  v_from timestamptz;
begin
  perform private.ensure_assistant_work_row(p_user);
  select * into v_row from public.assistant_work_status where user_id = p_user for update;

  if v_row.minutes_day is distinct from v_day then
    v_row.working_minutes := 0;
    v_row.break_minutes := 0;
    v_row.minutes_day := v_day;
  end if;

  -- Only count time inside the current shift day (fixes overnight inflation).
  v_from := greatest(v_row.status_since, v_day_start);
  v_mins := greatest(0, floor(extract(epoch from (now() - v_from)) / 60.0)::integer);

  if v_row.status = 'working' then
    v_row.working_minutes := v_row.working_minutes + v_mins;
  elsif v_row.status = 'break' then
    v_row.break_minutes := v_row.break_minutes + v_mins;
  end if;
  -- off_work: never accumulates minutes here

  v_row.status_since := now();
  v_row.updated_at := now();

  update public.assistant_work_status set
    status = v_row.status,
    status_since = v_row.status_since,
    working_minutes = v_row.working_minutes,
    break_minutes = v_row.break_minutes,
    minutes_day = v_row.minutes_day,
    updated_at = v_row.updated_at
  where user_id = p_user;

  return v_row;
end;
$$;

create or replace function private.live_status_minutes(
  p_status text,
  p_status_since timestamptz,
  p_working integer,
  p_break integer,
  p_minutes_day date
)
returns table (working_minutes integer, break_minutes integer)
language plpgsql
stable
as $$
declare
  v_day date := private.shift_day(now());
  v_day_start timestamptz := private.shift_day_start(v_day);
  v_working integer := coalesce(p_working, 0);
  v_break integer := coalesce(p_break, 0);
  v_from timestamptz;
  v_mins integer;
begin
  if p_minutes_day is distinct from v_day then
    v_working := 0;
    v_break := 0;
  end if;

  v_from := greatest(coalesce(p_status_since, now()), v_day_start);
  v_mins := greatest(0, floor(extract(epoch from (now() - v_from)) / 60.0)::integer);

  if p_status = 'working' then
    v_working := v_working + v_mins;
  elsif p_status = 'break' then
    v_break := v_break + v_mins;
  end if;

  working_minutes := v_working;
  break_minutes := v_break;
  return next;
end;
$$;

alter function private.live_status_minutes(text, timestamptz, integer, integer, date)
  owner to postgres;

-- ---------- 1. Offline → Off Work (safe; client gates multi-tab / races) ----------
create or replace function public.assistant_went_offline()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_row public.assistant_work_status;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;

  perform private.ensure_assistant_work_row(v_me);
  select * into v_row from public.assistant_work_status where user_id = v_me;
  if v_row.status is not distinct from 'off_work' then
    return;
  end if;

  perform public.set_assistant_status('off_work');
end;
$$;

alter function public.assistant_went_offline() owner to postgres;
revoke all on function public.assistant_went_offline() from public, anon;
grant execute on function public.assistant_went_offline() to authenticated;

-- ---------- 10. Same-status no-op + span bookkeeping ----------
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
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    raise exception 'only assistants and managers can set this status'
      using errcode = '42501';
  end if;
  if v_status not in ('working', 'break', 'off_work') then
    raise exception 'status must be Working, Break, or Off Work'
      using errcode = '22023';
  end if;

  perform private.ensure_assistant_work_row(v_me);
  select * into v_row from public.assistant_work_status where user_id = v_me for update;

  -- Same status: do not flush or open a new span.
  if v_row.status is not distinct from v_status then
    return v_row;
  end if;

  perform private.flush_assistant_status(v_me);
  update public.assistant_work_status set
    status = v_status,
    status_since = now(),
    updated_at = now()
  where user_id = v_me
  returning * into v_row;

  update public.assistant_status_spans
  set ended_at = v_row.status_since
  where user_id = v_me and ended_at is null;

  insert into public.assistant_status_spans (user_id, status, started_at)
  values (v_me, v_row.status, v_row.status_since);

  return v_row;
end;
$$;

alter function public.set_assistant_status(text) owner to postgres;
revoke all on function public.set_assistant_status(text) from public, anon;
grant execute on function public.set_assistant_status(text) to authenticated;

create or replace function public.get_my_assistant_status()
returns table (
  status text,
  status_since timestamptz,
  working_minutes integer,
  break_minutes integer,
  minutes_day date
)
language plpgsql
stable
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
  perform private.ensure_assistant_work_row(v_me);
  select * into v_row from public.assistant_work_status where user_id = v_me;

  select * into v_live
  from private.live_status_minutes(
    v_row.status, v_row.status_since, v_row.working_minutes, v_row.break_minutes, v_row.minutes_day
  );

  return query
    select v_row.status, v_row.status_since, v_live.working_minutes, v_live.break_minutes, v_day;
end;
$$;

alter function public.get_my_assistant_status() owner to postgres;
revoke all on function public.get_my_assistant_status() from public, anon;
grant execute on function public.get_my_assistant_status() to authenticated;

create or replace function public.list_assistant_statuses()
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  status text,
  status_since timestamptz,
  working_minutes integer,
  break_minutes integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  return query
  select
    p.id,
    p.full_name,
    p.public_name,
    coalesce(s.status, 'off_work'),
    coalesce(s.status_since, p.created_at),
    live.working_minutes,
    live.break_minutes
  from public.profiles p
  left join public.assistant_work_status s on s.user_id = p.id
  left join lateral private.live_status_minutes(
    s.status, s.status_since, s.working_minutes, s.break_minutes, s.minutes_day
  ) live on true
  where p.role in ('assistant', 'manager') and p.is_active
  order by p.role, p.full_name;
end;
$$;

alter function public.list_assistant_statuses() owner to postgres;
revoke all on function public.list_assistant_statuses() from public, anon;
grant execute on function public.list_assistant_statuses() to authenticated;

-- ---------- 3 + 5. Break list on shift day; today = currently on break ----------
create or replace function public.list_breaks_on_day(p_day date default null)
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  break_minutes integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_day date := coalesce(p_day, private.shift_day(now()));
  v_start timestamptz := private.shift_day_start(v_day);
  v_end timestamptz := private.shift_day_start(v_day + 1);
  v_today date := private.shift_day(now());
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  return query
  select
    p.id,
    p.full_name,
    p.public_name,
    case
      when sum(extract(epoch from (
        least(coalesce(sp.ended_at, now()), v_end)
        - greatest(sp.started_at, v_start)
      ))) <= 0 then 0
      else floor(sum(extract(epoch from (
        least(coalesce(sp.ended_at, now()), v_end)
        - greatest(sp.started_at, v_start)
      ))) / 60.0)::integer
    end
  from public.assistant_status_spans sp
  join public.profiles p on p.id = sp.user_id
  where sp.status = 'break'
    and p.is_active
    and p.role in ('assistant', 'manager')
    and sp.started_at < v_end
    and coalesce(sp.ended_at, now()) > v_start
    -- Today (current shift day): only people still on Break.
    and (
      v_day is distinct from v_today
      or sp.ended_at is null
    )
  group by p.id, p.full_name, p.public_name
  having sum(extract(epoch from (
    least(coalesce(sp.ended_at, now()), v_end)
    - greatest(sp.started_at, v_start)
  ))) > 0
  order by p.full_name;
end;
$$;

alter function public.list_breaks_on_day(date) owner to postgres;
revoke all on function public.list_breaks_on_day(date) from public, anon;
grant execute on function public.list_breaks_on_day(date) to authenticated;

-- ---------- 7. Clock totals: Working + Break only (no Off Work) ----------
create or replace function public.list_staff_status_totals(
  p_period text default 'today',
  p_day date default null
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
  v_period text := lower(btrim(coalesce(p_period, 'today')));
  v_from date;
  v_to date;
  v_start timestamptz;
  v_end timestamptz;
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
  elsif v_period = 'all' then
    v_from := '2000-01-01'::date;
    v_to := private.shift_day(now());
  elsif v_period in ('today', 'week', 'month') then
    v_from := private.period_start(v_period);
    v_to := private.shift_day(now());
  else
    raise exception 'unknown period' using errcode = '22023';
  end if;

  v_start := private.shift_day_start(v_from);
  v_end := private.shift_day_start(v_to + 1);

  return query
  with clipped as (
    select
      sp.user_id,
      sp.status,
      extract(epoch from (
        least(coalesce(sp.ended_at, now()), v_end)
        - greatest(sp.started_at, v_start)
      )) as secs
    from public.assistant_status_spans sp
    where sp.started_at < v_end
      and coalesce(sp.ended_at, now()) > v_start
      and sp.status in ('working', 'break')
  ),
  totals as (
    select
      c.user_id,
      coalesce(sum(c.secs) filter (where c.status = 'working'), 0) as working_secs,
      coalesce(sum(c.secs) filter (where c.status = 'break'), 0) as break_secs
    from clipped c
    group by c.user_id
  )
  select
    p.id,
    p.full_name,
    p.public_name,
    p.role,
    case
      when coalesce(t.working_secs, 0) <= 0 then 0
      else floor(t.working_secs / 60.0)::integer
    end,
    case
      when coalesce(t.break_secs, 0) <= 0 then 0
      else floor(t.break_secs / 60.0)::integer
    end,
    0::integer
  from public.profiles p
  left join totals t on t.user_id = p.id
  where p.is_active
    and p.role in ('assistant', 'manager')
  order by p.role, p.full_name;
end;
$$;

alter function public.list_staff_status_totals(text, date) owner to postgres;
revoke all on function public.list_staff_status_totals(text, date) from public, anon;
grant execute on function public.list_staff_status_totals(text, date) to authenticated;

notify pgrst, 'reload schema';
