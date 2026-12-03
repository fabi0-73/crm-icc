-- 0068: Owner parity with admin on reads/reviews; membership history cutoff
-- applies even when the member is an admin/owner; restore owners on new groups.
-- Widen-only / replace-only — no destructive drops of user data.

-- ---------- messages: owner oversight + member cutoff for admin/owner ----------
drop policy if exists messages_select on public.messages;
create policy messages_select on public.messages for select using (
  private.current_user_role() is not null
  and (
    (
      private.current_user_role() in ('admin', 'owner')
      and not private.is_room_member(messages.room_id, auth.uid())
    )
    or exists (
      select 1 from public.room_members rm
      where rm.room_id = messages.room_id
        and rm.user_id = auth.uid()
        and (rm.can_view_history_from is null
             or messages.created_at >= rm.can_view_history_from)
        and (
          not private.room_own_messages_only(messages.room_id)
          or messages.sender_id = auth.uid()
          or messages.sender_id is null
          or private.drop_box_reviewer(auth.uid())
        )
    )
  )
);

drop policy if exists room_members_select on public.room_members;
create policy room_members_select on public.room_members for select using (
  private.current_user_role() is not null
  and (
    private.is_room_member(room_id, auth.uid())
    or private.current_user_role() in ('admin', 'owner', 'manager')
  )
);

drop policy if exists agents_select on public.agents;
create policy agents_select on public.agents for select using (
  private.current_user_role() is not null
  and (
    private.current_user_role() in ('admin', 'owner')
    or user_id = auth.uid()
    or exists (
      select 1 from public.assignments a
      where a.agent_id = agents.id
        and a.assistant_id = auth.uid()
        and a.removed_at is null
    )
  )
);

drop policy if exists assignments_select on public.assignments;
create policy assignments_select on public.assignments for select using (
  private.current_user_role() is not null
  and (
    private.current_user_role() in ('admin', 'owner')
    or assistant_id = auth.uid()
  )
);

drop policy if exists agent_managers_select on public.agent_managers;
create policy agent_managers_select on public.agent_managers for select using (
  private.current_user_role() is not null
  and (
    private.current_user_role() in ('admin', 'owner')
    or manager_id = auth.uid()
  )
);

drop policy if exists audit_logs_select on public.audit_logs;
create policy audit_logs_select on public.audit_logs for select using (
  private.current_user_role() in ('admin', 'owner', 'manager')
);

-- ---------- agent-group review includes owner ----------
create or replace function private.can_review_agent_group(p_room uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from rooms r
    where r.id = p_room and r.type = 'agent_workspace'
      and (
        private.current_user_role() in ('admin', 'owner')
        or (
          private.current_user_role() = 'manager'
          and (
            private.is_room_member(p_room, auth.uid())
            or exists (
              select 1 from agent_managers am
              where am.agent_id = r.agent_id and am.manager_id = auth.uid()
            )
          )
        )
        or (
          private.current_user_role() in ('assistant', 'agent', 'under_agent')
          and private.is_room_member(p_room, auth.uid())
        )
      )
  )
$$;

alter function private.can_review_agent_group(uuid) owner to postgres;

-- ---------- pin / edit / background / delete: owner like admin ----------
create or replace function public.set_message_pinned(p_id uuid, p_pinned boolean)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_role text := private.current_user_role();
  v_msg messages%rowtype;
begin
  if v_actor is null then
    raise exception 'not authenticated';
  end if;
  if v_role is null or v_role not in ('admin', 'owner', 'manager') then
    raise exception 'only admins and managers can pin messages'
      using errcode = '42501';
  end if;

  select * into v_msg from messages where id = p_id;
  if not found then
    raise exception 'message not found';
  end if;
  if v_msg.deleted_at is not null then
    raise exception 'message was deleted';
  end if;
  if v_msg.kind = 'system' then
    raise exception 'system messages cannot be pinned' using errcode = '42501';
  end if;

  if v_role not in ('admin', 'owner')
     and not private.is_room_member(v_msg.room_id, v_actor) then
    raise exception 'you are not in this conversation' using errcode = '42501';
  end if;

  update messages
     set pinned_at = case when p_pinned then now() else null end,
         pinned_by = case when p_pinned then v_actor else null end
   where id = p_id;

  perform private.audit(
    v_actor,
    case when p_pinned then 'message.pinned' else 'message.unpinned' end,
    'message', p_id, v_msg.room_id, '{}'::jsonb);
end;
$$;

revoke execute on function public.set_message_pinned(uuid, boolean) from public, anon;
grant execute on function public.set_message_pinned(uuid, boolean) to authenticated;

create or replace function private.can_edit_form_post(p_room uuid, p_sender uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select private.current_user_role() is not null
     and (
       (p_sender = auth.uid() and private.is_room_member(p_room, auth.uid()))
       or private.current_user_role() in ('admin', 'owner')
       or (private.current_user_role() = 'manager'
           and private.is_room_member(p_room, auth.uid()))
     )
$$;

alter function private.can_edit_form_post(uuid, uuid) owner to postgres;

-- ---------- new groups: auto-join active owners as room admins ----------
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
  v_role text;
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
    select role into v_role from profiles where id = v_uid and is_active;
    if v_role is null then
      raise exception 'user % is not active', v_uid;
    end if;
    if not private.can_invite_to_group(v_role) then
      raise exception 'you cannot invite managers, admins, or owners to a group'
        using errcode = '42501';
    end if;
    insert into room_invites (room_id, invitee_id, invited_by)
    values (v_room, v_uid, v_actor)
    on conflict (room_id, invitee_id) do nothing;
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
    jsonb_build_object('name', trim(p_name), 'invite_ids', p_member_ids));

  return v_room;
end;
$$;

grant execute on function public.create_group_room(text, uuid[], text) to authenticated;

-- Backfill: owners into existing regular groups they are missing from.
insert into public.room_members (room_id, user_id, added_by, role)
select r.id, o.id, o.id, 'admin'
from public.rooms r
cross join public.profiles o
where r.type = 'group'
  and o.role = 'owner' and o.is_active
  and not exists (
    select 1 from public.room_members rm
    where rm.room_id = r.id and rm.user_id = o.id
  )
on conflict (room_id, user_id) do nothing;

-- add_room_member: owner may act like admin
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
  perform private.add_system_message(p_room_id, v_name || ' joined',
    jsonb_build_object('event', 'member_added', 'user_id', p_user_id));
  perform private.audit(v_actor, 'room_member.added', 'room', p_room_id, p_room_id,
    jsonb_build_object('user_id', p_user_id, 'history_from', p_history_from));
end;
$$;

notify pgrst, 'reload schema';
