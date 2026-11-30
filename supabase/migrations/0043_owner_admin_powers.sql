-- Owner has admin privileges and belongs to every group / agent workspace.

create or replace function private.assert_admin()
returns uuid
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if private.current_user_role() not in ('admin', 'owner') then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  return auth.uid();
end;
$$;

create or replace function private.assert_staff()
returns uuid
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_role text := private.current_user_role();
begin
  if v_role is null or v_role not in ('admin', 'owner', 'manager', 'assistant') then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  return auth.uid();
end;
$$;

create or replace function private.drop_box_reviewer(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = p_user
      and is_active
      and role in ('admin', 'owner', 'manager')
  )
$$;

-- Owners see every room the way admins do (even before membership lands).
drop policy if exists rooms_select on public.rooms;
create policy rooms_select on public.rooms
  for select using (
    private.current_user_role() is not null
    and (
      private.is_room_member(id, auth.uid())
      or private.current_user_role() = any (array['admin'::text, 'owner'::text, 'manager'::text])
    )
  );

create or replace function public.list_assistant_statuses()
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  status text,
  status_since timestamptz,
  working_minutes integer,
  break_minutes integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_day date := private.shift_day(now());
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  return query
  select
    p.id,
    p.full_name,
    p.public_name,
    coalesce(s.status, 'off_work'),
    coalesce(s.status_since, p.created_at),
    case
      when s.user_id is null then 0
      when s.minutes_day is distinct from v_day then
        case when s.status = 'working'
          then greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
          else 0 end
      when s.status = 'working' then
        s.working_minutes + greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
      else coalesce(s.working_minutes, 0)
    end,
    case
      when s.user_id is null then 0
      when s.minutes_day is distinct from v_day then
        case when s.status = 'break'
          then greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
          else 0 end
      when s.status = 'break' then
        s.break_minutes + greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
      else coalesce(s.break_minutes, 0)
    end
  from public.profiles p
  left join public.assistant_work_status s on s.user_id = p.id
  where p.role = 'assistant' and p.is_active
  order by p.full_name;
end;
$$;

grant execute on function public.list_assistant_statuses() to authenticated;

-- Every new regular group: owners join as room admins.
create or replace function public.create_group_room(
  p_name text,
  p_member_ids uuid[] default '{}'::uuid[],
  p_avatar_url text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := private.assert_staff();
  v_room uuid;
  v_uid uuid;
  v_owner uuid;
begin
  if coalesce(trim(p_name), '') = '' then
    raise exception 'group name is required';
  end if;

  insert into rooms (type, name, created_by, avatar_url)
  values ('group', trim(p_name), v_actor, nullif(trim(coalesce(p_avatar_url, '')), ''))
  returning id into v_room;

  insert into room_members (room_id, user_id, added_by, role)
  values (v_room, v_actor, v_actor, 'admin');

  foreach v_uid in array coalesce(p_member_ids, '{}') loop
    if v_uid = v_actor then continue; end if;
    if not exists (
      select 1 from profiles
      where id = v_uid and is_active
        and role in ('admin', 'owner', 'manager', 'assistant')
    ) then
      raise exception 'user % is not active staff (agents cannot join groups)', v_uid;
    end if;
    insert into room_members (room_id, user_id, added_by, role)
    values (v_room, v_uid, v_actor, 'member')
    on conflict (room_id, user_id) do nothing;
  end loop;

  for v_owner in
    select id from public.profiles
    where role = 'owner' and is_active and id is distinct from v_actor
  loop
    insert into room_members (room_id, user_id, added_by, role)
    values (v_room, v_owner, v_actor, 'admin')
    on conflict (room_id, user_id) do update
      set role = excluded.role;
  end loop;

  perform private.add_system_message(v_room, 'Group created',
    jsonb_build_object('event', 'group_created'));
  perform private.audit(v_actor, 'room.created', 'room', v_room, v_room,
    jsonb_build_object('name', trim(p_name), 'member_ids', p_member_ids));

  return v_room;
end;
$$;

grant execute on function public.create_group_room(text, uuid[], text) to authenticated;

-- Every new agent workspace: owners join as room admins.
create or replace function public.create_agent_with_room(p_user_id uuid, p_display_name text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := private.assert_admin();
  v_agent uuid;
  v_room  uuid;
  v_owner uuid;
begin
  if not exists (
    select 1 from profiles where id = p_user_id and role = 'agent' and is_active
  ) then
    raise exception 'profile % is not an active agent account', p_user_id;
  end if;

  insert into agents (user_id, display_name, created_by)
  values (p_user_id, p_display_name, v_actor)
  returning id into v_agent;

  insert into rooms (type, agent_id, name, created_by)
  values ('agent_workspace', v_agent, p_display_name, v_actor)
  returning id into v_room;

  insert into room_members (room_id, user_id, can_view_history_from, added_by)
  values (v_room, p_user_id, null, v_actor);

  if v_actor is distinct from p_user_id then
    insert into room_members (room_id, user_id, can_view_history_from, added_by)
    values (v_room, v_actor, null, v_actor);
  end if;

  for v_owner in
    select id from public.profiles
    where role = 'owner' and is_active
      and id is distinct from v_actor
      and id is distinct from p_user_id
  loop
    insert into room_members (room_id, user_id, can_view_history_from, added_by, role)
    values (v_room, v_owner, null, v_actor, 'admin')
    on conflict (room_id, user_id) do update
      set role = excluded.role;
  end loop;

  perform private.add_system_message(
    v_room, 'Workspace created',
    jsonb_build_object('event', 'workspace_created')
  );
  perform private.audit(v_actor, 'agent.created', 'agent', v_agent, v_room,
    jsonb_build_object('display_name', p_display_name, 'user_id', p_user_id));

  return v_agent;
end;
$$;

grant execute on function public.create_agent_with_room(uuid, text) to authenticated;

-- Backfill: owners on every existing group and agent workspace, as room admins.
insert into public.room_members (room_id, user_id, added_by, role)
select r.id, o.id, o.id, 'admin'
from public.rooms r
cross join public.profiles o
where o.role = 'owner'
  and o.is_active
  and r.type in ('group', 'agent_workspace')
on conflict (room_id, user_id) do update
  set role = 'admin';
