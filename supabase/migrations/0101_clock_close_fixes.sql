-- Clock close hardening (no chat messages on auto-close):
-- 1) Returning after a pending/stale close finalizes that gap before clearing.
-- 2) Sweep / auto-close sets Off Work for Working and Break (manual clock-out parity).
-- 3) Assistants: "still clocked in" respects default-in (missing row = in).
-- 4) Longer pending-close grace (2m) so phone app-switch is less likely to punch out.
-- 5) set_staff_clock: advisory lock + skip no-op clock-in when already default-in.
-- Manual Clocking in! / Clocked out! chat lines stay only in set_staff_clock.

-- Pending close grace: 2 minutes (was 30s). Pure idle stale stays 3 minutes.
create or replace function private.clock_closed_at(p_user uuid)
returns timestamptz
language sql
stable
as $$
  select case
    when p.pending_close_at is not null
         and p.pending_close_at <= now() - interval '2 minutes'
         and p.last_seen_at <= p.pending_close_at + interval '5 seconds'
      then p.pending_close_at
    when p.last_seen_at <= now() - interval '3 minutes'
      then p.last_seen_at
    else null
  end
  from public.assistant_clock_presence p
  where p.user_id = p_user
$$;

alter function private.clock_closed_at(uuid) owner to postgres;

-- Assistants: missing staff_clock row on a membership = still clocked in.
-- Managers: only an explicit clocked_in = true row counts.
create or replace function private.is_clocked_in_anywhere(p_user uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_role text;
begin
  select role into v_role
  from public.profiles
  where id = p_user and is_active;

  if v_role is null then
    return false;
  end if;

  if v_role = 'manager' then
    return exists (
      select 1
      from public.staff_clock c
      where c.user_id = p_user
        and c.clocked_in
    );
  end if;

  return exists (
    select 1
    from public.room_members rm
    join public.rooms r
      on r.id = rm.room_id
     and r.type = 'agent_workspace'
    left join public.staff_clock c
      on c.user_id = p_user
     and c.room_id = rm.room_id
    where rm.user_id = p_user
      and coalesce(c.clocked_in, true)
  );
end;
$$;

alter function private.is_clocked_in_anywhere(uuid) owner to postgres;

-- Silent finalize: events + staff_clock only. Never posts chat messages.
-- Returns true when at least one open group was closed.
create or replace function private.finalize_stale_clock_close(
  p_user uuid,
  p_close timestamptz
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  rec record;
  v_closed_any boolean := false;
  v_status text;
begin
  if p_user is null or p_close is null then
    return false;
  end if;

  -- A newer punch means they already re-opened; do not rewind.
  if exists (
    select 1
    from public.staff_clock_events e
    where e.user_id = p_user
      and e.created_at > p_close
  ) then
    update public.assistant_clock_presence
    set pending_close_at = null
    where user_id = p_user;
    return false;
  end if;

  for rec in
    select e.room_id
    from (
      select distinct on (e.room_id) e.room_id, e.clocked_in, e.created_at
      from public.staff_clock_events e
      where e.user_id = p_user
        and e.room_id is not null
      order by e.room_id, e.created_at desc, e.id desc
    ) e
    where e.clocked_in
      and e.created_at <= p_close
  loop
    v_closed_any := true;
    insert into public.staff_clock_events (user_id, room_id, clocked_in, created_at)
    values (p_user, rec.room_id, false, p_close);

    insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
    values (p_user, rec.room_id, false, p_close)
    on conflict (user_id, room_id) do update
      set clocked_in = false,
          updated_at = excluded.updated_at
      where public.staff_clock.updated_at <= excluded.updated_at;
  end loop;

  -- Assistants still "in" by missing row: mark staff_clock out only (no
  -- chat message, no synthetic event — they never had an open punch row).
  for rec in
    select rm.room_id
    from public.room_members rm
    join public.rooms r
      on r.id = rm.room_id
     and r.type = 'agent_workspace'
    join public.profiles p on p.id = rm.user_id
    left join public.staff_clock c
      on c.user_id = rm.user_id
     and c.room_id = rm.room_id
    where rm.user_id = p_user
      and p.role = 'assistant'
      and c.user_id is null
  loop
    v_closed_any := true;
    insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
    values (p_user, rec.room_id, false, p_close)
    on conflict (user_id, room_id) do update
      set clocked_in = false,
          updated_at = excluded.updated_at
      where public.staff_clock.updated_at <= excluded.updated_at;
  end loop;

  if v_closed_any then
    select s.status into v_status
    from public.assistant_work_status s
    where s.user_id = p_user;
    -- Match manual last clock-out: Working or Break → Off Work at close time.
    if v_status in ('working', 'break') then
      perform private.apply_assistant_status(p_user, 'off_work', p_close);
    end if;
  end if;

  update public.assistant_clock_presence
  set pending_close_at = null
  where user_id = p_user;

  return v_closed_any;
end;
$$;

alter function private.finalize_stale_clock_close(uuid, timestamptz) owner to postgres;

create or replace function public.sweep_stale_clocks()
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  u record;
  v_close timestamptz;
begin
  if auth.uid() is null then
    return;
  end if;
  for u in
    select p.user_id
    from public.assistant_clock_presence p
    join public.profiles pr on pr.id = p.user_id
    where pr.role in ('assistant', 'manager')
  loop
    v_close := private.clock_closed_at(u.user_id);
    if v_close is null then
      continue;
    end if;
    perform private.finalize_stale_clock_close(u.user_id, v_close);
  end loop;
end;
$$;

alter function public.sweep_stale_clocks() owner to postgres;
revoke all on function public.sweep_stale_clocks() from public, anon;
grant execute on function public.sweep_stale_clocks() to authenticated;

-- Heartbeat: finalize THIS user if their pending/stale close already matured,
-- then refresh last_seen (so returning does not erase unpaid gap hours).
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
  v_pending timestamptz;
  v_last timestamptz;
  v_close timestamptz;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;

  select p.pending_close_at, p.last_seen_at
  into v_pending, v_last
  from public.assistant_clock_presence p
  where p.user_id = v_me;

  if v_pending is not null
     and v_pending <= now() - interval '2 minutes'
     and coalesce(v_last, v_pending) <= v_pending + interval '5 seconds'
  then
    perform private.finalize_stale_clock_close(v_me, v_pending);
  elsif v_last is not null
     and v_last <= now() - interval '3 minutes'
  then
    perform private.finalize_stale_clock_close(v_me, v_last);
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
  v_default_in boolean := v_role <> 'manager';
  v_was_in boolean;
  v_has_row boolean := false;
  v_still_in boolean;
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

  -- Serialize multi-device clock-outs so the last group correctly sets Off Work.
  perform pg_advisory_xact_lock(871001, hashtext(v_me::text));

  select c.clocked_in
  into v_was_in
  from public.staff_clock c
  where c.user_id = v_me
    and c.room_id = p_room;
  v_has_row := found;
  if not v_has_row then
    v_was_in := v_default_in;
  end if;
  v_body := case when p_clocked_in then 'Clocking in!' else 'Clocked out!' end;

  if p_clocked_in then
    -- Already in (including assistant default-in with no row): no second punch/message.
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

    perform public.set_assistant_status('working');
  else
    if not v_was_in then
      return false;
    end if;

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

    v_still_in := private.is_clocked_in_anywhere(v_me);

    if not v_still_in then
      perform public.set_assistant_status('off_work');
    end if;
  end if;

  return p_clocked_in;
end;
$$;

alter function public.set_staff_clock(uuid, boolean) owner to postgres;
revoke all on function public.set_staff_clock(uuid, boolean) from public, anon;
grant execute on function public.set_staff_clock(uuid, boolean) to authenticated;

notify pgrst, 'reload schema';
