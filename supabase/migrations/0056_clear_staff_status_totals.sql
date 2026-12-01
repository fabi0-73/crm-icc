-- Clear Working / Break / Off Work spans for the selected Clock period.

create or replace function public.clear_staff_status_totals(
  p_period text default 'today',
  p_day date default null
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_period text := lower(btrim(coalesce(p_period, 'today')));
  v_from date;
  v_to date;
  v_start timestamptz;
  v_end timestamptz;
  v_now timestamptz := now();
  v_includes_now boolean;
  v_today date := private.shift_day(now());
  r record;
  v_deleted integer := 0;
  v_n integer;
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
    v_to := v_today;
  elsif v_period in ('today', 'week', 'month') then
    v_from := private.period_start(v_period);
    v_to := v_today;
  else
    raise exception 'unknown period' using errcode = '22023';
  end if;

  v_start := ((v_from::timestamp + interval '12 hours') at time zone 'Europe/Tirane');
  v_end := (((v_to + 1)::timestamp + interval '12 hours') at time zone 'Europe/Tirane');
  v_includes_now := v_now >= v_start and v_now < v_end;

  -- Fully inside closed spans.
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

  -- Starts before, ends inside.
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

  -- Starts inside, ends after.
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

  -- Closed spans that straddle the window.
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

  -- Open spans overlapping the window.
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

  -- Live counters for today when this period includes the current shift day.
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

revoke all on function public.clear_staff_status_totals(text, date) from public, anon;
grant execute on function public.clear_staff_status_totals(text, date) to authenticated;

notify pgrst, 'reload schema';
