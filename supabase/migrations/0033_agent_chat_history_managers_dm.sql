-- ============================================================
-- 0033 — admin clears an agent's workspace history; agents may
--        have several managers; agents may DM admins/managers
-- ============================================================

-- ------------------------------------------------------------
-- 1. Soft-delete every message in one agent's workspace.
--    Admin only. Other agents' rooms and other tables are left alone.
-- ------------------------------------------------------------
create or replace function public.delete_agent_chat_history(p_agent_id uuid)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_actor uuid := private.assert_admin();
  v_room  uuid;
begin
  if p_agent_id is null then
    raise exception 'agent is required';
  end if;

  select r.id into v_room
  from public.rooms r
  where r.agent_id = p_agent_id
    and r.type = 'agent_workspace';
  if v_room is null then
    raise exception 'agent % has no workspace', p_agent_id;
  end if;

  -- Same soft-delete shape as delete_message: body cleared, row kept, so
  -- appointments/reports that point at a message stay valid and no other
  -- table is written.
  update public.messages
  set deleted_at = coalesce(deleted_at, now()),
      body = '',
      metadata = null
  where room_id = v_room
    and deleted_at is null;

  perform private.audit(
    v_actor,
    'agent.chat_history_deleted',
    'agent',
    p_agent_id,
    v_room,
    '{}'::jsonb
  );
end;
$$;

alter function public.delete_agent_chat_history(uuid) owner to postgres;
revoke all on function public.delete_agent_chat_history(uuid) from public, anon;
grant execute on function public.delete_agent_chat_history(uuid) to authenticated;

-- ------------------------------------------------------------
-- 2. Several managers per agent (join table). Existing manager_id
--    values are copied in; the column stays as a sync of one manager
--    for anything that still reads it, but writes go through the table.
-- ------------------------------------------------------------
create table if not exists public.agent_managers (
  agent_id    uuid not null references public.agents (id) on delete cascade,
  manager_id  uuid not null references public.profiles (id) on delete cascade,
  assigned_at timestamptz not null default now(),
  assigned_by uuid references public.profiles (id),
  primary key (agent_id, manager_id)
);

create index if not exists agent_managers_by_manager
  on public.agent_managers (manager_id);

alter table public.agent_managers owner to postgres;
alter table public.agent_managers enable row level security;
revoke all on public.agent_managers from anon, authenticated;
grant select on public.agent_managers to authenticated;

drop policy if exists agent_managers_select on public.agent_managers;
create policy agent_managers_select on public.agent_managers for select using (
  private.current_user_role() is not null
  and (
    private.current_user_role() = 'admin'
    or manager_id = auth.uid()
  )
);

insert into public.agent_managers (agent_id, manager_id)
select a.id, a.manager_id
from public.agents a
where a.manager_id is not null
on conflict do nothing;

-- ------------------------------------------------------------
-- 3. Agents may DM admins and managers (and the reverse). Other
--    pairing rules stay as they are.
-- ------------------------------------------------------------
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
    or (v_actor_role = 'agent'      and v_other_role = 'assistant')
    or (v_actor_role = 'assistant'  and v_other_role = 'agent')
    or (v_actor_role = 'agent'      and v_other_role in ('admin', 'manager'))
    or (v_actor_role in ('admin', 'manager') and v_other_role = 'agent');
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

-- Agents need to see admins and managers in the people picker so they
-- can start those DMs. Shared-room visibility for everyone else is
-- unchanged.
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select using (
  id = auth.uid()
  or private.current_user_role() in ('admin', 'manager', 'assistant')
  or (
    private.current_user_role() = 'agent'
    and (
      profiles.role in ('admin', 'manager')
      or exists (
        select 1
        from public.room_members mine
        join public.room_members theirs on theirs.room_id = mine.room_id
        where mine.user_id = auth.uid()
          and theirs.user_id = profiles.id
      )
    )
  )
);
