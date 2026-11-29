-- 0040 — under agents see their group roster; private chat with their
--        assigned agent only (not dialers).

drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select using (
  id = auth.uid()
  or private.current_user_role() in ('admin', 'manager', 'assistant')
  or (
    private.current_user_role() in ('agent', 'under_agent', 'leader')
    and (
      role in ('admin', 'manager')
      or exists (
        select 1
        from room_members mine
        join room_members theirs on theirs.room_id = mine.room_id
        where mine.user_id = auth.uid()
          and theirs.user_id = profiles.id
      )
    )
  )
);

-- True when p_under is an under agent assigned to the agent account p_agent.
create or replace function private.under_agent_of(p_under uuid, p_agent uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1
    from assignments a
    join agents ag on ag.id = a.agent_id
    join profiles ua on ua.id = a.assistant_id and ua.role = 'under_agent'
    join profiles agp on agp.id = ag.user_id and agp.role = 'agent'
    where a.removed_at is null
      and a.assistant_id = p_under
      and ag.user_id = p_agent
  )
$$;

alter function private.under_agent_of(uuid, uuid) owner to postgres;
revoke all on function private.under_agent_of(uuid, uuid) from public, anon;
grant execute on function private.under_agent_of(uuid, uuid) to authenticated;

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
    or (v_actor_role = 'agent' and v_other_role in ('admin', 'manager'))
    or (v_actor_role in ('admin', 'manager') and v_other_role = 'agent')
    or (v_actor_role = 'leader' and v_other_role in ('admin', 'manager'))
    or (v_actor_role in ('admin', 'manager') and v_other_role = 'leader')
    -- Under agents: admins/managers, and their assigned agent only — never dialers.
    or (v_actor_role = 'under_agent' and v_other_role in ('admin', 'manager'))
    or (v_actor_role in ('admin', 'manager') and v_other_role = 'under_agent')
    or (v_actor_role = 'under_agent' and v_other_role = 'agent'
        and private.under_agent_of(v_actor, p_other_user))
    or (v_actor_role = 'agent' and v_other_role = 'under_agent'
        and private.under_agent_of(p_other_user, v_actor));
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

-- Under-agent ↔ assistant DMs stay blocked (dialers). Under-agent ↔ agent
-- must stay open, so do not map under_agent onto agent for that pair.
create or replace function private.is_agent_assistant_dm(p_room uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select coalesce((
    select bool_or(pair = array['agent', 'assistant']::text[])
    from (
      select array_agg(distinct p.role order by p.role) as pair
      from rooms r
      join room_members rm on rm.room_id = r.id
      join profiles p on p.id = rm.user_id
      where r.id = p_room and r.type = 'dm'
    ) roles
  ), false)
  or coalesce((
    -- under agent with a dialer (assistant), including managers who dial
    select exists (
      select 1
      from rooms r
      join room_members rm on rm.room_id = r.id
      join profiles p on p.id = rm.user_id
      where r.id = p_room and r.type = 'dm'
        and p.role = 'under_agent'
    )
    and exists (
      select 1
      from rooms r
      join room_members rm on rm.room_id = r.id
      join profiles p on p.id = rm.user_id
      where r.id = p_room and r.type = 'dm'
        and p.role = 'assistant'
    )
  ), false)
$$;

alter function private.is_agent_assistant_dm(uuid) owner to postgres;

notify pgrst, 'reload schema';
