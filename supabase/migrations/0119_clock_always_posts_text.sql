-- Every real group Clocking in! / Clocked out! must post the chat line.
-- Assistants with no staff_clock row used to count as already in, so the
-- first Clocking in! was a silent no-op (no message). Everyone now starts
-- out until they punch; missing row = out for typing too.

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
  -- No row = clocked out (must press Clocking in! → posts chat text).
  if not v_has_row then
    v_was_in := false;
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

-- Missing row = out (was true for assistants).
create or replace function public.get_my_staff_clock(p_room uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (
      select c.clocked_in
      from public.staff_clock c
      where c.user_id = auth.uid()
        and c.room_id = p_room
    ),
    false
  );
$$;

alter function public.get_my_staff_clock(uuid) owner to postgres;
revoke all on function public.get_my_staff_clock(uuid) from public, anon;
grant execute on function public.get_my_staff_clock(uuid) to authenticated;

-- Missing staff_clock row blocks typing the same as clocked_in = false.
create or replace function private.reject_clocked_out_assistant()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if private.current_user_role() = 'assistant'
     and exists (
       select 1 from public.rooms r
       where r.id = new.room_id and r.type = 'agent_workspace'
     )
     and not exists (
       select 1 from public.assistant_typing_access a
       where a.user_id = auth.uid()
         and a.room_id = new.room_id
     )
     and not exists (
       select 1 from public.staff_clock c
       where c.user_id = auth.uid()
         and c.room_id = new.room_id
         and c.clocked_in = true
     )
  then
    raise exception 'You are clocked out' using errcode = '42501';
  end if;
  return new;
end;
$$;

alter function private.reject_clocked_out_assistant() owner to postgres;

notify pgrst, 'reload schema';
