-- Clock in sets Working. Clock out sets Off Work when they are no longer
-- clocked into any agent group. Still-open groups keep their current status.
-- Offline close (close_my_open_clocks / note_my_clock_close) is unchanged.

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
    if v_has_row and v_was_in then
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

    select exists (
      select 1
      from public.staff_clock c
      where c.user_id = v_me
        and c.clocked_in
    ) into v_still_in;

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
