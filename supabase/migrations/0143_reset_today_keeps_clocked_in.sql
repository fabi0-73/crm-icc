-- Reset today clears that day's Office hours, but if the assistant is
-- still on shift it must not clock them out or send them to Off Work.
-- Re-open the Office clock at the reset moment so hours start again from 0.

create or replace function public.reset_assistant_office_day(
  p_user uuid,
  p_day date default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_day date := coalesce(p_day, private.eastern_day(now()));
  v_start timestamptz := private.eastern_day_start(v_day);
  v_end timestamptz := private.eastern_day_start(v_day + 1);
  v_now timestamptz := now();
  rec record;
  v_open_at timestamptz;
  v_open_id bigint;
  v_del bigint[] := array[]::bigint[];
  v_still_in boolean := false;
  v_was_in boolean := false;
  v_prev_status text;
begin
  perform private.assert_clock_supervisor();
  perform private.assert_assistant_target(p_user);

  perform pg_advisory_xact_lock(871002, hashtext(p_user::text));

  select coalesce(c.clocked_in, false) into v_was_in
  from public.office_clock c
  where c.user_id = p_user;
  if not found then
    v_was_in := false;
  end if;

  select s.status into v_prev_status
  from public.assistant_work_status s
  where s.user_id = p_user;

  -- Walk the event stream. Delete punches that belong to sessions which
  -- started on v_day. Keep a same-day "out" that only closes a prior-day in.
  for rec in
    select e.id, e.clocked_in, e.created_at
    from public.office_clock_events e
    where e.user_id = p_user
    order by e.created_at, e.id
  loop
    if rec.clocked_in then
      v_open_at := rec.created_at;
      v_open_id := rec.id;
    else
      if v_open_at is not null then
        if v_open_at >= v_start and v_open_at < v_end then
          v_del := v_del || v_open_id;
          if rec.created_at >= v_start and rec.created_at < v_end then
            v_del := v_del || rec.id;
          end if;
        end if;
      end if;
      v_open_at := null;
      v_open_id := null;
    end if;
  end loop;

  -- Still clocked in from a session that started on v_day.
  if v_open_at is not null and v_open_at >= v_start and v_open_at < v_end then
    v_del := v_del || v_open_id;
  end if;

  if coalesce(array_length(v_del, 1), 0) > 0 then
    delete from public.office_clock_events e
    where e.user_id = p_user
      and e.id = any (v_del);
  end if;

  -- If they were on shift, put the Office clock back in at the reset time
  -- so today's hours restart at 0 without sending them Off Work.
  if v_was_in and v_day = private.eastern_day(v_now) then
    insert into public.office_clock_events (user_id, clocked_in, created_at)
    values (p_user, true, v_now);
  end if;

  -- Rebuild current Office flag from whatever events remain.
  v_still_in := false;
  for rec in
    select e.clocked_in
    from public.office_clock_events e
    where e.user_id = p_user
    order by e.created_at, e.id
  loop
    v_still_in := rec.clocked_in;
  end loop;

  insert into public.office_clock (user_id, clocked_in, updated_at)
  values (p_user, v_still_in, v_now)
  on conflict (user_id) do update
    set clocked_in = excluded.clocked_in,
        updated_at = excluded.updated_at;

  -- Status spans wholly inside the day.
  delete from public.assistant_status_spans sp
  where sp.user_id = p_user
    and sp.ended_at is not null
    and sp.started_at >= v_start
    and sp.ended_at <= v_end;

  update public.assistant_status_spans sp
  set ended_at = v_start
  where sp.user_id = p_user
    and sp.ended_at is not null
    and sp.started_at < v_start
    and sp.ended_at > v_start
    and sp.ended_at <= v_end;

  update public.assistant_status_spans sp
  set started_at = v_end
  where sp.user_id = p_user
    and sp.ended_at is not null
    and sp.started_at >= v_start
    and sp.started_at < v_end
    and sp.ended_at > v_end;

  update public.assistant_status_spans sp
  set ended_at = case
    when sp.started_at < v_start then v_start
    else least(v_now, v_end)
  end
  where sp.user_id = p_user
    and sp.ended_at is null
    and sp.started_at < v_end;

  perform private.ensure_assistant_work_row(p_user);

  update public.assistant_work_status s
  set
    working_minutes = 0,
    break_minutes = 0,
    minutes_day = v_day,
    updated_at = v_now
  where s.user_id = p_user;

  if v_still_in then
    if v_prev_status = 'break' then
      perform private.apply_assistant_status(p_user, 'break', v_now);
    else
      perform private.apply_assistant_status(p_user, 'working', v_now);
    end if;
  else
    perform private.apply_assistant_status(p_user, 'off_work', v_now);
  end if;

  -- apply_assistant_status is a no-op when the status did not change, but
  -- the reset closed the open span. Keep a live span from the reset time.
  if not exists (
    select 1 from public.assistant_status_spans sp
    where sp.user_id = p_user and sp.ended_at is null
  ) then
    insert into public.assistant_status_spans (user_id, status, started_at)
    select p_user, s.status, v_now
    from public.assistant_work_status s
    where s.user_id = p_user;
  end if;

  delete from public.office_shift_end_notices n
  where n.user_id = p_user and n.day = v_day;
end;
$$;

alter function public.reset_assistant_office_day(uuid, date) owner to postgres;
revoke all on function public.reset_assistant_office_day(uuid, date) from public, anon;
grant execute on function public.reset_assistant_office_day(uuid, date) to authenticated;

notify pgrst, 'reload schema';
