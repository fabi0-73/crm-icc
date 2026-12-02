-- 0060: First-time "Clocked out!" must work.
-- get_my_staff_clock / list_staff_clock treat a missing staff_clock row as
-- clocked IN (coalesce true). set_staff_clock used coalesce false for the
-- same case, so the first clock-out returned early and wrote nothing — the
-- UI flipped to out, then snapped back to in after refresh.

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

  -- Must match get_my_staff_clock: no row means treated as clocked in.
  v_was_in := coalesce(
    (select c.clocked_in from public.staff_clock c where c.user_id = v_me),
    true
  );
  v_body := case when p_clocked_in then 'Clocking in!' else 'Clocked out!' end;

  if p_clocked_in then
    insert into public.staff_clock (user_id, clocked_in, updated_at)
    values (v_me, true, now())
    on conflict (user_id) do update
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

    insert into public.staff_clock (user_id, clocked_in, updated_at)
    values (v_me, false, now())
    on conflict (user_id) do update
      set clocked_in = false,
          updated_at = excluded.updated_at;

    insert into public.staff_clock_events (user_id, room_id, clocked_in)
    values (v_me, p_room, false);
  end if;

  return p_clocked_in;
end;
$$;

revoke all on function public.set_staff_clock(uuid, boolean) from public, anon;
grant execute on function public.set_staff_clock(uuid, boolean) to authenticated;

notify pgrst, 'reload schema';
