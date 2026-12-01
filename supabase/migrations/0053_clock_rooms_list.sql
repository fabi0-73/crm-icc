-- Clock roster shows which agent groups someone clocked into for the
-- current clocked-in stretch. Clocking in again while already in adds
-- that group (and posts the chat message there).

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

  v_was_in := coalesce(
    (select c.clocked_in from public.staff_clock c where c.user_id = v_me),
    false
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

drop function if exists public.list_staff_clock();

create or replace function public.list_staff_clock()
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  role text,
  clocked_in boolean,
  work_status text,
  clocked_rooms text[]
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  return query
  select
    p.id,
    p.full_name,
    p.public_name,
    p.role,
    coalesce(c.clocked_in, true),
    coalesce(s.status, 'off_work'),
    case
      when coalesce(c.clocked_in, true) then coalesce((
        select array_agg(x.name order by x.name)
        from (
          select distinct r.name
          from public.staff_clock_events e
          join public.rooms r on r.id = e.room_id
          where e.user_id = p.id
            and e.clocked_in = true
            and e.created_at > coalesce((
              select max(o.created_at)
              from public.staff_clock_events o
              where o.user_id = p.id and o.clocked_in = false
            ), '-infinity'::timestamptz)
        ) x
      ), '{}'::text[])
      else '{}'::text[]
    end
  from public.profiles p
  left join public.staff_clock c on c.user_id = p.id
  left join public.assistant_work_status s on s.user_id = p.id
  where p.is_active
    and p.role in ('assistant', 'manager')
  order by p.role, p.full_name;
end;
$$;

revoke all on function public.list_staff_clock() from public, anon;
grant execute on function public.list_staff_clock() to authenticated;

notify pgrst, 'reload schema';
