-- Totals for Working / Break / Off Work over the same Clock periods.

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

  -- Shift day D runs noon Tirane on D → noon Tirane on D+1.
  v_start := ((v_from::timestamp + interval '12 hours') at time zone 'Europe/Tirane');
  v_end := (((v_to + 1)::timestamp + interval '12 hours') at time zone 'Europe/Tirane');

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
      and sp.status in ('working', 'break', 'off_work')
  ),
  totals as (
    select
      c.user_id,
      coalesce(sum(c.secs) filter (where c.status = 'working'), 0) as working_secs,
      coalesce(sum(c.secs) filter (where c.status = 'break'), 0) as break_secs,
      coalesce(sum(c.secs) filter (where c.status = 'off_work'), 0) as off_work_secs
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
      else greatest(1, floor(t.working_secs / 60.0)::integer)
    end,
    case
      when coalesce(t.break_secs, 0) <= 0 then 0
      else greatest(1, floor(t.break_secs / 60.0)::integer)
    end,
    case
      when coalesce(t.off_work_secs, 0) <= 0 then 0
      else greatest(1, floor(t.off_work_secs / 60.0)::integer)
    end
  from public.profiles p
  left join totals t on t.user_id = p.id
  where p.is_active
    and p.role in ('assistant', 'manager')
  order by p.role, p.full_name;
end;
$$;

revoke all on function public.list_staff_status_totals(text, date) from public, anon;
grant execute on function public.list_staff_status_totals(text, date) to authenticated;

notify pgrst, 'reload schema';
