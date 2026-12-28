-- Each open tab heartbeats every 10 seconds. The heartbeat used to sweep
-- every clocked-in assistant and manager, and each sweep walked that
-- person's Office clock history. With a full shift online, that work
-- multiplied until the database saturated. The heartbeat now checks only
-- the caller. The full sweep still runs, at most once every 30 seconds.

create table if not exists private.clock_sweep_gate (
  id integer primary key default 1 check (id = 1),
  last_run timestamptz not null default '-infinity'
);

insert into private.clock_sweep_gate (id, last_run)
values (1, '-infinity')
on conflict (id) do nothing;

alter table private.clock_sweep_gate owner to postgres;
revoke all on table private.clock_sweep_gate from public, anon, authenticated;

create or replace function public.sweep_stale_clocks()
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  r record;
  v_claimed boolean := false;
begin
  if auth.uid() is null then
    return;
  end if;

  update private.clock_sweep_gate
  set last_run = now()
  where id = 1
    and last_run <= now() - interval '30 seconds'
  returning true into v_claimed;

  if not coalesce(v_claimed, false) then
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

create or replace function public.touch_my_clock_presence()
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;

  insert into public.assistant_clock_presence (user_id, last_seen_at, pending_close_at)
  values (v_me, now(), null)
  on conflict (user_id) do update
    set last_seen_at = excluded.last_seen_at,
        pending_close_at = null;

  -- Own day-goal clock-out stays on the heartbeat. The sweep of everyone
  -- else is throttled inside sweep_stale_clocks.
  perform private.enforce_office_goal_clock_out(v_me);
  perform public.sweep_stale_clocks();
  perform private.enforce_break_auto_end(v_me);
end;
$$;

alter function public.touch_my_clock_presence() owner to postgres;
revoke all on function public.touch_my_clock_presence() from public, anon;
grant execute on function public.touch_my_clock_presence() to authenticated;

notify pgrst, 'reload schema';
