-- The 30-second clock sweep updated one gate row and then walked every
-- clocked-in person. That row stayed locked until the walk finished.
-- Every other heartbeat waited on the same row, hit the 8 second lock
-- timeout, and the desk could not load profiles. A failed profile load
-- was shown as a deactivated account.
--
-- The sweep now takes a transaction lock without waiting. If another
-- sweep is already running, this heartbeat returns at once. A person
-- whose own clock lock is busy is skipped and picked up on the next sweep.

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

  if not pg_try_advisory_xact_lock(871003, 1) then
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
    -- 871002 is the per-person clock lock taken by
    -- enforce_office_goal_clock_out. Skip anyone a heartbeat is
    -- already updating, instead of waiting behind them.
    if pg_try_advisory_xact_lock(871002, hashtext(r.user_id::text)) then
      perform private.enforce_office_goal_clock_out(r.user_id);
    end if;
  end loop;
end;
$$;

alter function public.sweep_stale_clocks() owner to postgres;
revoke all on function public.sweep_stale_clocks() from public, anon;
grant execute on function public.sweep_stale_clocks() to authenticated;

notify pgrst, 'reload schema';
