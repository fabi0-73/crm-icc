-- "Worked" on the clock board follows clock-in/out (which set Working /
-- Off Work). Status spans alone over-counted people who stayed Working
-- after an auto clock-out. Break minutes still come from status spans.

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

alter function public.list_staff_status_totals(text, date) owner to postgres;
revoke all on function public.list_staff_status_totals(text, date) from public, anon;
grant execute on function public.list_staff_status_totals(text, date) to authenticated;

notify pgrst, 'reload schema';
