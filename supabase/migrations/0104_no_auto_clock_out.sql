-- Clock stays open until a manual Clocked out! (set_staff_clock).
-- Closing / restarting the app or a stale presence heartbeat must NOT
-- punch anyone out or flip them to Off Work.

-- Presence never implies a close time for hours or sweeps.
create or replace function private.clock_closed_at(p_user uuid)
returns timestamptz
language sql
stable
as $$
  select null::timestamptz
$$;

alter function private.clock_closed_at(uuid) owner to postgres;

-- App close beacon: clear any pending flag only; never schedule an auto-out.
create or replace function public.note_my_clock_close()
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
    set pending_close_at = null;
end;
$$;

alter function public.note_my_clock_close() owner to postgres;
revoke all on function public.note_my_clock_close() from public, anon;
grant execute on function public.note_my_clock_close() to authenticated;

-- No presence-based finalize. Keep as a safe no-op for callers.
create or replace function public.sweep_stale_clocks()
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    return;
  end if;
  update public.assistant_clock_presence
  set pending_close_at = null
  where pending_close_at is not null;
end;
$$;

alter function public.sweep_stale_clocks() owner to postgres;
revoke all on function public.sweep_stale_clocks() from public, anon;
grant execute on function public.sweep_stale_clocks() to authenticated;

-- Heartbeat: refresh last_seen only. Never finalize a close.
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

  perform public.sweep_stale_clocks();
  perform private.enforce_break_auto_end(v_me);
end;
$$;

alter function public.touch_my_clock_presence() owner to postgres;
revoke all on function public.touch_my_clock_presence() from public, anon;
grant execute on function public.touch_my_clock_presence() to authenticated;

notify pgrst, 'reload schema';
