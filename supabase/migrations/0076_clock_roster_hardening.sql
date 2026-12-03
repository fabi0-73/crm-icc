-- 0076: Clock roster / period / realtime hardening
-- 1) list_staff_clock uses period for "groups clocked into"
-- 3) Supervisors can SELECT staff_clock (realtime on Clock board)
-- 6) Return currently-active rooms separately from period rooms
-- 7) Re-clock-in while already in is a no-op (no duplicate message/event)
-- 8) Tirane-aware week/month for private.period_start
-- Skip #2 (no auto clock-out on offline)

-- ---------- 8. period_start in Tirane shift-day space ----------
create or replace function private.period_start(p_period text)
returns date
language sql
stable
set search_path = public
as $$
  select case lower(btrim(coalesce(p_period, '')))
    when 'today' then private.shift_day(now())
    when 'week' then (
      -- ISO week (Mon–Sun) of the current Tirane shift day.
      select (d::timestamp - make_interval(days => (extract(isodow from d)::integer - 1)))::date
      from (select private.shift_day(now()) as d) s
    )
    when 'month' then (
      select make_date(extract(year from d)::integer, extract(month from d)::integer, 1)
      from (select private.shift_day(now()) as d) s
    )
    else '2000-01-01'::date
  end
$$;

alter function private.period_start(text) owner to postgres;

-- ---------- 3. Supervisors can read all clock rows (for realtime) ----------
drop policy if exists staff_clock_select_supervisor on public.staff_clock;
create policy staff_clock_select_supervisor on public.staff_clock
  for select to authenticated
  using (private.current_user_role() in ('admin', 'owner', 'manager'));

-- ---------- 7. No duplicate clock-in message when already in ----------
create or replace function public.set_staff_clock(p_room uuid, p_clocked_in boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_body text;
  v_was_in boolean;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    raise exception 'only assistants and managers can clock in or out'
      using errcode = '42501';
  end if;
  if p_clocked_in is null then
    raise exception 'clock state is required' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.rooms r
    where r.id = p_room
      and r.type = 'agent_workspace'
      and private.is_room_member(p_room, v_me)
  ) then
    raise exception 'clock in and out from an agent group you belong to'
      using errcode = '42501';
  end if;

  v_was_in := coalesce(
    (
      select c.clocked_in
      from public.staff_clock c
      where c.user_id = v_me
        and c.room_id = p_room
    ),
    true
  );
  v_body := case when p_clocked_in then 'Clocking in!' else 'Clocked out!' end;

  if p_clocked_in then
    -- Already clocked in: no second message / event.
    if v_was_in then
      return true;
    end if;

    insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
    values (v_me, p_room, true, now())
    on conflict (user_id, room_id) do update
      set clocked_in = true,
          updated_at = excluded.updated_at;

    insert into public.staff_clock_events (user_id, room_id, clocked_in)
    values (v_me, p_room, true);

    insert into public.messages (room_id, sender_id, kind, body, metadata)
    values (
      p_room,
      v_me,
      'text',
      v_body,
      jsonb_build_object('event', 'clock', 'clocked_in', true)
    );
  else
    if not v_was_in then
      return false;
    end if;

    -- Post while still "in" so reject_clocked_out_assistant allows the message.
    insert into public.messages (room_id, sender_id, kind, body, metadata)
    values (
      p_room,
      v_me,
      'text',
      v_body,
      jsonb_build_object('event', 'clock', 'clocked_in', false)
    );

    insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
    values (v_me, p_room, false, now())
    on conflict (user_id, room_id) do update
      set clocked_in = false,
          updated_at = excluded.updated_at;

    insert into public.staff_clock_events (user_id, room_id, clocked_in)
    values (v_me, p_room, false);
  end if;

  return p_clocked_in;
end;
$$;

alter function public.set_staff_clock(uuid, boolean) owner to postgres;
revoke all on function public.set_staff_clock(uuid, boolean) from public, anon;
grant execute on function public.set_staff_clock(uuid, boolean) to authenticated;

-- ---------- 1 + 6. Period groups + current active rooms ----------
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
    -- Currently clocked in to at least one agent group they belong to.
    exists (
      select 1
      from public.room_members rm
      join public.rooms r on r.id = rm.room_id and r.type = 'agent_workspace'
      left join public.staff_clock c
        on c.user_id = p.id and c.room_id = rm.room_id
      where rm.user_id = p.id
        and coalesce(c.clocked_in, true)
    ),
    coalesce(s.status, 'off_work'),
    -- Groups they clocked into during the selected period (date filter).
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
    -- Groups they are in right now.
    coalesce((
      select array_agg(x.name order by x.name)
      from (
        select distinct r.name
        from public.room_members rm
        join public.rooms r on r.id = rm.room_id and r.type = 'agent_workspace'
        left join public.staff_clock c
          on c.user_id = p.id and c.room_id = rm.room_id
        where rm.user_id = p.id
          and coalesce(c.clocked_in, true)
      ) x
    ), '{}'::text[]),
    (
      select count(*)::integer
      from public.room_members rm
      join public.rooms r on r.id = rm.room_id and r.type = 'agent_workspace'
      left join public.staff_clock c
        on c.user_id = p.id and c.room_id = rm.room_id
      where rm.user_id = p.id
        and coalesce(c.clocked_in, true)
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

notify pgrst, 'reload schema';
