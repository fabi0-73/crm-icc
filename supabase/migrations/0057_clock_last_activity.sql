-- Expose last clock in/out time so Clock can flag stale staff.

drop function if exists public.list_staff_clock(text, date);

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
  elsif v_period = 'all' then
    v_from := '2000-01-01'::date;
    v_to := private.shift_day(now());
  elsif v_period in ('today', 'week', 'month') then
    v_from := private.period_start(v_period);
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
    coalesce(c.clocked_in, true),
    coalesce(s.status, 'off_work'),
    coalesce((
      select array_agg(x.name order by x.name)
      from (
        select distinct r.name
        from public.staff_clock_events e
        join public.rooms r on r.id = e.room_id
        where e.user_id = p.id
          and e.clocked_in = true
          and private.shift_day(e.created_at) between v_from and v_to
      ) x
    ), '{}'::text[]),
    coalesce(
      (
        select max(e.created_at)
        from public.staff_clock_events e
        where e.user_id = p.id
      ),
      c.updated_at
    )
  from public.profiles p
  left join public.staff_clock c on c.user_id = p.id
  left join public.assistant_work_status s on s.user_id = p.id
  where p.is_active
    and p.role in ('assistant', 'manager')
  order by p.role, p.full_name;
end;
$$;

revoke all on function public.list_staff_clock(text, date) from public, anon;
grant execute on function public.list_staff_clock(text, date) to authenticated;

notify pgrst, 'reload schema';
