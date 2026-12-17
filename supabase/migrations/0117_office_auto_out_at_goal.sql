-- When today's Office worked seconds reach the day goal (default 8h, or
-- assistant_day_work_hours), punch Office out at the exact goal moment so
-- hours stop counting — even if they forgot the button (e.g. Fjola).
-- Group staff_clock is unchanged (typing access only).

create or replace function private.enforce_office_goal_clock_out(p_user uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  rec record;
  c record;
  v_open timestamptz;
  v_day date;
  v_goal integer;
  v_accum numeric := 0;
  v_span numeric;
  v_need numeric;
  v_out timestamptz;
begin
  if p_user is null then
    return false;
  end if;
  if not private.is_office_clocked_in(p_user) then
    return false;
  end if;

  perform pg_advisory_xact_lock(871002, hashtext(p_user::text));

  if not private.is_office_clocked_in(p_user) then
    return false;
  end if;

  -- Current open Office-in start (last unpaired in).
  v_open := null;
  for rec in
    select e.clocked_in, e.created_at
    from public.office_clock_events e
    where e.user_id = p_user
    order by e.created_at, e.id
  loop
    if rec.clocked_in then
      if v_open is null then
        v_open := rec.created_at;
      end if;
    else
      v_open := null;
    end if;
  end loop;

  if v_open is null then
    -- Row says in but no open event — force out at now.
    insert into public.office_clock (user_id, clocked_in, updated_at)
    values (p_user, false, now())
    on conflict (user_id) do update
      set clocked_in = false,
          updated_at = now();
    insert into public.office_clock_events (user_id, clocked_in)
    values (p_user, false);
    perform private.apply_assistant_status(p_user, 'off_work', now());
    return true;
  end if;

  -- Goal belongs to the Eastern day the open session started (overnight
  -- sessions stay one block on the start day).
  v_day := private.eastern_day(v_open);
  v_goal := private.day_work_hours(p_user, v_day) * 3600;
  if v_goal <= 0 then
    return false;
  end if;

  -- Walk spans attributed to that day until the goal is crossed.
  for c in
    select * from private.merged_clock_spans(p_user, now())
    order by started_at
  loop
    if private.eastern_day(c.started_at) is distinct from v_day then
      continue;
    end if;
    if c.ended_at <= c.started_at then
      continue;
    end if;
    v_span := extract(epoch from (c.ended_at - c.started_at));
    if v_accum + v_span < v_goal then
      v_accum := v_accum + v_span;
      continue;
    end if;
    v_need := v_goal - v_accum;
    if v_need < 0 then
      v_need := 0;
    end if;
    v_out := c.started_at + make_interval(secs => floor(v_need)::integer);
    exit;
  end loop;

  if v_out is null then
    return false;
  end if;

  -- Never stamp an out before the open in, or after now.
  if v_out <= v_open then
    v_out := v_open + interval '1 second';
  end if;
  if v_out > now() then
    v_out := now();
  end if;

  insert into public.office_clock (user_id, clocked_in, updated_at)
  values (p_user, false, v_out)
  on conflict (user_id) do update
    set clocked_in = false,
        updated_at = excluded.updated_at;

  insert into public.office_clock_events (user_id, clocked_in, created_at)
  values (p_user, false, v_out);

  perform private.apply_assistant_status(p_user, 'off_work', v_out);
  return true;
end;
$$;

alter function private.enforce_office_goal_clock_out(uuid) owner to postgres;

-- Board / presence polls: close anyone past their day goal.
create or replace function public.sweep_stale_clocks()
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  r record;
begin
  if auth.uid() is null then
    return;
  end if;

  update public.assistant_clock_presence
  set pending_close_at = null
  where pending_close_at is not null;

  for r in
    select c.user_id
    from public.office_clock c
    join public.profiles p on p.id = c.user_id
    where c.clocked_in
      and p.is_active
      and p.role in ('assistant', 'manager')
  loop
    perform private.enforce_office_goal_clock_out(r.user_id);
  end loop;
end;
$$;

alter function public.sweep_stale_clocks() owner to postgres;
revoke all on function public.sweep_stale_clocks() from public, anon;
grant execute on function public.sweep_stale_clocks() to authenticated;

-- Self poll every ~15s: enforce before reporting hours.
create or replace function public.get_my_office_clock()
returns table (
  clocked_in boolean,
  updated_at timestamptz,
  day_work_hours integer,
  day_break_minutes integer,
  day_work_seconds integer,
  day_goal_seconds integer,
  shift_ended_notice boolean
)
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_day date;
  v_hours integer;
  v_worked integer;
  v_goal integer;
  v_notice boolean := false;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;

  perform private.enforce_office_goal_clock_out(v_me);

  v_day := private.eastern_day(now());
  v_hours := private.day_work_hours(v_me, v_day);
  v_goal := v_hours * 3600;
  v_worked := private.clock_work_seconds(
    v_me,
    private.eastern_day_start(v_day),
    private.eastern_day_start(v_day + 1)
  );
  if v_worked >= v_goal then
    v_notice := not exists (
      select 1 from public.office_shift_end_notices n
      where n.user_id = v_me and n.day = v_day
    );
  end if;

  return query
  select
    private.is_office_clocked_in(v_me),
    (select c.updated_at from public.office_clock c where c.user_id = v_me),
    v_hours,
    private.break_minutes_for_work_hours(v_hours),
    v_worked,
    v_goal,
    v_notice;
end;
$$;

alter function public.get_my_office_clock() owner to postgres;
revoke all on function public.get_my_office_clock() from public, anon;
grant execute on function public.get_my_office_clock() to authenticated;

-- One-shot repair for anyone already past goal (e.g. forgot Office out).
do $$
declare
  r record;
begin
  for r in
    select c.user_id
    from public.office_clock c
    join public.profiles p on p.id = c.user_id
    where c.clocked_in
      and p.is_active
      and p.role in ('assistant', 'manager')
  loop
    perform private.enforce_office_goal_clock_out(r.user_id);
  end loop;
end $$;

notify pgrst, 'reload schema';
