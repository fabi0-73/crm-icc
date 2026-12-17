-- Hours = Office clock in → Office clock out only (Eastern day attribution).
-- Neutralize every leftover silent punch-out / hour-cap path.

-- 1) Latent landmine from 0101: must never insert staff outs or force Off Work.
create or replace function private.finalize_stale_clock_close(
  p_user uuid,
  p_close timestamptz
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Intentionally empty. Presence / tab-close must never punch clocks.
  if p_user is not null then
    update public.assistant_clock_presence
    set pending_close_at = null
    where user_id = p_user;
  end if;
  return false;
end;
$$;

alter function private.finalize_stale_clock_close(uuid, timestamptz) owner to postgres;

-- 2) Keep close_my_open_clocks as a hard no-op (also in 0110).
create or replace function public.close_my_open_clocks()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  return;
end;
$$;

alter function public.close_my_open_clocks() owner to postgres;
revoke all on function public.close_my_open_clocks() from public, anon;
grant execute on function public.close_my_open_clocks() to authenticated;

-- 3) Last-tab offline beacon: never change status or clocks.
create or replace function public.assistant_went_offline()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  return;
end;
$$;

alter function public.assistant_went_offline() owner to postgres;
revoke all on function public.assistant_went_offline() from public, anon;
grant execute on function public.assistant_went_offline() to authenticated;

-- 4) Presence never implies a close time for hours.
create or replace function private.clock_closed_at(p_user uuid)
returns timestamptz
language sql
stable
as $$
  select null::timestamptz
$$;

alter function private.clock_closed_at(uuid) owner to postgres;

-- 5) Hours math: office_clock_events only. No staff events, no presence cap.
-- Breaks still subtract from overlapping office spans.
create or replace function private.clock_work_seconds(
  p_user uuid,
  p_from timestamptz,
  p_to timestamptz
)
returns integer
language plpgsql
stable
as $$
declare
  c record;
  b record;
  v_secs numeric := 0;
  v_break numeric;
  v_cap timestamptz := now();
begin
  if p_to <= p_from then
    return 0;
  end if;

  for c in
    select * from private.merged_clock_spans(p_user, v_cap)
  loop
    -- Whole session on the Eastern day it started (overnight stays one block).
    if c.started_at < p_from or c.started_at >= p_to or c.ended_at <= c.started_at then
      continue;
    end if;
    v_break := 0;
    for b in
      select * from private.merged_break_spans(p_user, v_cap)
    loop
      v_break := v_break + private.overlap_seconds(
        c.started_at, c.ended_at, b.started_at, b.ended_at
      );
    end loop;
    v_secs := v_secs + private.overlap_seconds(
      c.started_at, c.ended_at, c.started_at, c.ended_at
    ) - v_break;
  end loop;

  if v_secs < 0 then
    v_secs := 0;
  end if;
  return floor(v_secs)::integer;
end;
$$;

alter function private.clock_work_seconds(uuid, timestamptz, timestamptz) owner to postgres;

-- 6) Office clock is the only hour punch + Working/Off Work driver.
create or replace function public.set_office_clock(p_clocked_in boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_was boolean;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    raise exception 'only assistants and managers can use the office clock'
      using errcode = '42501';
  end if;
  if p_clocked_in is null then
    raise exception 'clock state is required' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(871002, hashtext(v_me::text));

  select c.clocked_in into v_was
  from public.office_clock c
  where c.user_id = v_me;
  if not found then
    v_was := false;
  end if;

  -- Idempotent: already in / already out → no extra event.
  if p_clocked_in and v_was then
    return true;
  end if;
  if not p_clocked_in and not v_was then
    return false;
  end if;

  insert into public.office_clock (user_id, clocked_in, updated_at)
  values (v_me, p_clocked_in, now())
  on conflict (user_id) do update
    set clocked_in = excluded.clocked_in,
        updated_at = excluded.updated_at;

  insert into public.office_clock_events (user_id, clocked_in)
  values (v_me, p_clocked_in);

  if p_clocked_in then
    perform public.set_assistant_status('working');
  else
    perform public.set_assistant_status('off_work');
  end if;

  return p_clocked_in;
end;
$$;

alter function public.set_office_clock(boolean) owner to postgres;
revoke all on function public.set_office_clock(boolean) from public, anon;
grant execute on function public.set_office_clock(boolean) to authenticated;

-- 7) Group clock stays typing-only (chat line + staff row). Never touches
-- office hours or Working/Off Work.
-- (Body unchanged from 0106; re-assert so live cannot drift.)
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

notify pgrst, 'reload schema';
