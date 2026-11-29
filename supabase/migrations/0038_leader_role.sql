-- 0038 — Leader: assigned by admin to one agent group for chat only.
-- No appointment booking or appointments list.

do $$
declare
  r record;
begin
  for r in
    select con.conname
    from pg_constraint con
    where con.conrelid = 'public.profiles'::regclass
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%role%'
  loop
    execute format('alter table public.profiles drop constraint %I', r.conname);
  end loop;
end $$;

alter table public.profiles
  add constraint profiles_role_check
  check (role in ('admin', 'manager', 'assistant', 'agent', 'under_agent', 'leader'));

-- under agents and leaders may only join the one agent group they are
-- assigned to, plus direct messages the DM rules already allow.
create or replace function private.guard_under_agent_membership()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
  v_type text;
  v_agent uuid;
begin
  select role into v_role from profiles where id = new.user_id;
  if v_role not in ('under_agent', 'leader') then
    return new;
  end if;

  select type, agent_id into v_type, v_agent from rooms where id = new.room_id;
  if v_type = 'dm' then
    return new;
  end if;
  if v_type is distinct from 'agent_workspace' then
    raise exception 'this account only belongs to their agent group'
      using errcode = '42501';
  end if;
  if not exists (
    select 1 from assignments a
    where a.agent_id = v_agent
      and a.assistant_id = new.user_id
      and a.removed_at is null
  ) then
    raise exception 'this account can only join the agent they are assigned to'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

alter function private.guard_under_agent_membership() owner to postgres;

create or replace function private.is_agent_assistant_dm(p_room uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select coalesce((
    select array_agg(mapped order by mapped) = array['agent', 'assistant']
    from (
      select distinct case
        when p.role in ('under_agent', 'leader') then 'agent'
        else p.role
      end as mapped
      from rooms r
      join room_members rm on rm.room_id = r.id
      join profiles p on p.id = rm.user_id
      where r.id = p_room and r.type = 'dm'
    ) roles
  ), false)
$$;

alter function private.is_agent_assistant_dm(uuid) owner to postgres;

create or replace function public.get_or_create_dm(p_other_user uuid)
returns uuid
language plpgsql security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_actor_role text;
  v_other_role text;
  v_key   text;
  v_room  uuid;
  v_ok    boolean;
begin
  if v_actor is null then raise exception 'not authenticated'; end if;
  if p_other_user is null or p_other_user = v_actor then
    raise exception 'cannot open a direct message with yourself';
  end if;

  select role into v_actor_role from profiles where id = v_actor and is_active;
  select role into v_other_role from profiles where id = p_other_user and is_active;
  if v_actor_role is null then raise exception 'permission denied' using errcode = '42501'; end if;
  if v_other_role is null then raise exception 'user % is not active', p_other_user; end if;

  v_ok :=
    (v_actor_role in ('admin','manager','assistant')
       and v_other_role in ('admin','manager','assistant'))
    or (v_actor_role in ('agent', 'under_agent', 'leader') and v_other_role in ('admin', 'manager'))
    or (v_actor_role in ('admin', 'manager') and v_other_role in ('agent', 'under_agent', 'leader'));
  if not v_ok then
    raise exception 'a direct message is not allowed between these accounts'
      using errcode = '42501';
  end if;

  v_key := least(v_actor, p_other_user)::text || ':' || greatest(v_actor, p_other_user)::text;

  select id into v_room from rooms where type = 'dm' and dm_key = v_key;
  if v_room is not null then
    return v_room;
  end if;

  insert into rooms (type, name, dm_key, created_by)
  values ('dm', '', v_key, v_actor)
  on conflict (dm_key) where type = 'dm' do nothing
  returning id into v_room;

  if v_room is null then
    select id into v_room from rooms where type = 'dm' and dm_key = v_key;
    return v_room;
  end if;

  insert into room_members (room_id, user_id, can_view_history_from, added_by)
  values
    (v_room, v_actor, null, v_actor),
    (v_room, p_other_user, null, v_actor);

  perform private.audit(v_actor, 'dm.created', 'room', v_room, v_room,
    jsonb_build_object('member_ids', array[v_actor, p_other_user]));

  return v_room;
end;
$$;

alter function public.get_or_create_dm(uuid) owner to postgres;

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
  v_removed_names text[] := '{}';
  v_added_names text[] := '{}';
  v_add jsonb;
  v_parts text[] := '{}';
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
    v_removed_names := array_append(v_removed_names, v_name);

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
    v_added_names := array_append(v_added_names, v_name);

    perform private.audit(v_actor, 'assignment.added', 'assignment', v_assignment, v_room,
      jsonb_build_object('agent_id', p_agent_id, 'assistant_id', v_uid,
                         'history_from', v_hist, 'reason', p_reason, 'alias', v_alias));
  end loop;

  if array_length(v_removed_names, 1) > 0 then
    v_parts := array_append(v_parts, array_to_string(v_removed_names, ', ') || ' left the workspace');
  end if;
  if array_length(v_added_names, 1) > 0 then
    v_parts := array_append(v_parts, array_to_string(v_added_names, ', ') || ' joined the workspace');
  end if;
  if array_length(v_parts, 1) > 0 then
    perform private.add_system_message(
      v_room, array_to_string(v_parts, ' · '),
      jsonb_build_object('event', 'swap', 'removed', v_removed_names, 'added', v_added_names)
    );
  end if;
end;
$$;

alter function public.swap_assistants(uuid, uuid[], jsonb, text) owner to postgres;

notify pgrst, 'reload schema';
