-- Agent group chats: do not post or show history for
-- 1) admin/owner adding (or swapping) someone onto the agent group
-- 2) admin/owner renaming the group / assistant display name in that group
-- Also: changing an assistant alias must not rewrite past appointment messages.

-- 1) Soft-hide existing notices in agent workspaces
update public.messages m
set deleted_at = coalesce(m.deleted_at, now())
from public.rooms r
where m.room_id = r.id
  and r.type = 'agent_workspace'
  and m.kind = 'system'
  and m.deleted_at is null
  and coalesce(m.metadata->>'event', '') in (
    'member_added',
    'member_removed',
    'swap',
    'room_renamed'
  );

-- 2) swap_assistants: same assignment logic, no chat system line
create or replace function public.swap_assistants(
  p_agent_id uuid,
  p_remove_ids uuid[] default '{}',
  p_additions jsonb default '[]'::jsonb,
  p_reason text default null
) returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_actor uuid := private.assert_admin();
  v_room uuid;
  v_uid uuid;
  v_hist timestamptz;
  v_assignment uuid;
  v_name text;
  v_alias text;
  v_role text;
  v_add jsonb;
begin
  select r.id into v_room
  from rooms r
  where r.agent_id = p_agent_id and r.type = 'agent_workspace';
  if v_room is null then
    raise exception 'agent % has no workspace room', p_agent_id;
  end if;

  foreach v_uid in array coalesce(p_remove_ids, '{}') loop
    update assignments
    set removed_at = now(), removed_by = v_actor, removal_reason = p_reason
    where agent_id = p_agent_id and assistant_id = v_uid and removed_at is null
    returning id into v_assignment;
    if v_assignment is null then
      raise exception 'no active assignment for user % on agent %', v_uid, p_agent_id;
    end if;

    delete from room_members where room_id = v_room and user_id = v_uid;

    select full_name into v_name from profiles where id = v_uid;

    perform private.audit(v_actor, 'assignment.removed', 'assignment', v_assignment, v_room,
      jsonb_build_object('agent_id', p_agent_id, 'assistant_id', v_uid, 'reason', p_reason));
    v_assignment := null;
  end loop;

  for v_add in select * from jsonb_array_elements(coalesce(p_additions, '[]'::jsonb)) loop
    v_uid := (v_add ->> 'user_id')::uuid;
    v_hist := (v_add ->> 'history_from')::timestamptz;
    v_alias := nullif(regexp_replace(btrim(coalesce(v_add ->> 'alias', '')), '\s+', ' ', 'g'), '');

    select role into v_role
    from profiles
    where id = v_uid and is_active
      and role in ('assistant', 'manager', 'under_agent', 'leader');
    if v_role is null then
      raise exception 'that account cannot be assigned here' using errcode = '22023';
    end if;
    if v_role in ('under_agent', 'leader') and exists (
      select 1 from assignments
      where assistant_id = v_uid and removed_at is null and agent_id <> p_agent_id
    ) then
      raise exception 'that account can only be assigned to one agent' using errcode = '22023';
    end if;
    if exists (
      select 1 from assignments
      where agent_id = p_agent_id and assistant_id = v_uid and removed_at is null
    ) then
      raise exception 'that person is already assigned to this agent' using errcode = '22023';
    end if;
    if v_alias is not null and v_role in ('under_agent', 'leader') then
      raise exception 'that account name is not set per group' using errcode = '22023';
    end if;
    if length(coalesce(v_alias, '')) > 80 then
      raise exception 'the name is too long' using errcode = '22023';
    end if;

    insert into assignments (agent_id, assistant_id, assigned_by)
    values (p_agent_id, v_uid, v_actor)
    returning id into v_assignment;

    insert into room_members (room_id, user_id, can_view_history_from, added_by, last_read_at)
    values (v_room, v_uid, v_hist, v_actor, now())
    on conflict (room_id, user_id) do update
      set can_view_history_from = excluded.can_view_history_from,
          added_by = excluded.added_by,
          added_at = now(),
          last_read_at = now();

    if v_alias is not null then
      insert into room_member_aliases (room_id, user_id, alias, updated_by, updated_at)
      values (v_room, v_uid, v_alias, v_actor, now())
      on conflict (room_id, user_id)
      do update set alias = excluded.alias, updated_by = excluded.updated_by,
                    updated_at = excluded.updated_at;
      perform private.refresh_group_dialer_name(v_room, v_uid);
    end if;

    select coalesce(v_alias, full_name) into v_name from profiles where id = v_uid;

    perform private.audit(v_actor, 'assignment.added', 'assignment', v_assignment, v_room,
      jsonb_build_object('agent_id', p_agent_id, 'assistant_id', v_uid,
                         'history_from', v_hist, 'reason', p_reason, 'alias', v_alias));
  end loop;
  -- No system chat line for add/remove on agent groups.
end;
$$;

alter function public.swap_assistants(uuid, uuid[], jsonb, text) owner to postgres;

-- 3) add_room_member: no "X joined" line in agent workspaces
create or replace function public.add_room_member(
  p_room_id uuid, p_user_id uuid, p_history_from timestamptz default null
) returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_actor uuid := private.assert_staff();
  v_actor_role text := private.current_user_role();
  v_room rooms%rowtype;
  v_role text;
  v_name text;
begin
  select * into v_room from rooms where id = p_room_id;
  if not found then raise exception 'room not found'; end if;

  if v_room.type = 'dm' then
    raise exception 'direct message rooms have fixed membership';
  end if;

  if not (v_actor_role in ('admin', 'owner', 'manager')
          or private.is_room_admin(p_room_id, v_actor)) then
    raise exception 'only group admins can add members' using errcode = '42501';
  end if;
  if v_room.type = 'agent_workspace'
     and v_actor_role not in ('admin', 'owner')
     and not private.is_room_admin(p_room_id, v_actor) then
    raise exception 'only admins manage agent workspaces' using errcode = '42501';
  end if;

  select role into v_role from profiles where id = p_user_id and is_active;
  if v_role is null then raise exception 'user % is not active', p_user_id; end if;

  if v_role = 'agent' then
    raise exception 'agent accounts only belong to their own workspace';
  end if;
  if v_room.type = 'agent_workspace' and v_role = 'assistant' then
    raise exception 'use swap_assistants to assign assistants to an agent workspace';
  end if;

  insert into room_members (room_id, user_id, can_view_history_from, added_by, last_read_at, role)
  values (p_room_id, p_user_id, p_history_from, v_actor, now(), 'member')
  on conflict (room_id, user_id) do update
    set can_view_history_from = excluded.can_view_history_from,
        added_by = excluded.added_by,
        added_at = now(),
        last_read_at = now();

  select full_name into v_name from profiles where id = p_user_id;
  if v_room.type is distinct from 'agent_workspace' then
    perform private.add_system_message(p_room_id, v_name || ' joined',
      jsonb_build_object('event', 'member_added', 'user_id', p_user_id));
  end if;
  perform private.audit(v_actor, 'room_member.added', 'room', p_room_id, p_room_id,
    jsonb_build_object('user_id', p_user_id, 'history_from', p_history_from));
end;
$$;

alter function public.add_room_member(uuid, uuid, timestamptz) owner to postgres;

-- 4) rename_room: no "Group renamed" line in agent workspaces
create or replace function public.rename_room(p_room_id uuid, p_name text)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_actor uuid := private.assert_admin();
  v_room rooms%rowtype;
begin
  if coalesce(trim(p_name), '') = '' then
    raise exception 'group name is required';
  end if;

  select * into v_room from rooms where id = p_room_id;
  if not found then raise exception 'room not found'; end if;
  if v_room.type not in ('group', 'agent_workspace') then
    raise exception 'only groups can be renamed';
  end if;

  update rooms set name = trim(p_name) where id = p_room_id;

  if v_room.type is distinct from 'agent_workspace' then
    perform private.add_system_message(p_room_id, 'Group renamed to "' || trim(p_name) || '"',
      jsonb_build_object('event', 'room_renamed'));
  end if;
  perform private.audit(v_actor, 'room.renamed', 'room', p_room_id, p_room_id,
    jsonb_build_object('name', trim(p_name)));
end;
$$;

alter function public.rename_room(uuid, text) owner to postgres;

-- 5) Alias / dialer name: update dialer_name only — do not rewrite past chat bodies
create or replace function private.refresh_group_dialer_name(p_room uuid, p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := private.room_display_name(p_room, p_user);
begin
  if v_name is null then
    return;
  end if;
  update appointments
  set dialer_name = v_name
  where room_id = p_room and created_by = p_user;
  -- Intentionally do not rewrite messages.body for past appointments.
end;
$$;

alter function private.refresh_group_dialer_name(uuid, uuid) owner to postgres;
revoke all on function private.refresh_group_dialer_name(uuid, uuid) from public, anon;

notify pgrst, 'reload schema';
