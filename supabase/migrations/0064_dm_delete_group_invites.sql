-- 0064: Delete DMs; group invites (no admin/manager/owner invitees);
-- only creator / app admin / owner may delete a group.

-- Pending invites to regular groups. Accept adds membership.
create table if not exists public.room_invites (
  id          uuid primary key default gen_random_uuid(),
  room_id     uuid not null references public.rooms (id) on delete cascade,
  invitee_id  uuid not null references public.profiles (id) on delete cascade,
  invited_by  uuid not null references public.profiles (id) on delete cascade,
  created_at  timestamptz not null default now(),
  unique (room_id, invitee_id)
);

create index if not exists room_invites_by_invitee
  on public.room_invites (invitee_id, created_at desc);

alter table public.room_invites enable row level security;
revoke all on public.room_invites from anon, authenticated;
grant select on public.room_invites to authenticated;

drop policy if exists room_invites_select_own on public.room_invites;
create policy room_invites_select_own on public.room_invites
  for select to authenticated
  using (
    invitee_id = auth.uid()
    or invited_by = auth.uid()
    or private.is_room_member(room_id, auth.uid())
  );

create or replace function private.can_invite_to_group(p_role text)
returns boolean
language sql
immutable
as $$
  select p_role in ('assistant', 'under_agent', 'leader')
$$;

-- Create a group: creator joins now; others get invites (not instant membership).
-- Cannot invite admin / manager / owner (or agents).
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
  v_name text;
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

  perform private.add_system_message(v_room, 'Group created',
    jsonb_build_object('event', 'group_created'));
  perform private.audit(v_actor, 'room.created', 'room', v_room, v_room,
    jsonb_build_object('name', trim(p_name), 'invite_ids', p_member_ids));

  return v_room;
end;
$$;

grant execute on function public.create_group_room(text, uuid[], text) to authenticated;

-- Room admin / app admin|manager|owner invites someone (pending until accepted).
create or replace function public.invite_to_room(p_room_id uuid, p_user_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_actor_role text := private.current_user_role();
  v_room rooms%rowtype;
  v_role text;
  v_id uuid;
begin
  if v_actor is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  select * into v_room from rooms where id = p_room_id;
  if not found then raise exception 'room not found'; end if;
  if v_room.type <> 'group' then
    raise exception 'you can only invite people to groups' using errcode = '22023';
  end if;
  if not (
    v_actor_role in ('admin', 'owner', 'manager')
    or private.is_room_admin(p_room_id, v_actor)
  ) then
    raise exception 'only group admins can invite members' using errcode = '42501';
  end if;
  if exists (
    select 1 from room_members where room_id = p_room_id and user_id = p_user_id
  ) then
    raise exception 'that person is already in the group' using errcode = '22023';
  end if;

  select role into v_role from profiles where id = p_user_id and is_active;
  if v_role is null then raise exception 'user is not active'; end if;
  if not private.can_invite_to_group(v_role) then
    raise exception 'you cannot invite managers, admins, or owners to a group'
      using errcode = '42501';
  end if;

  insert into room_invites (room_id, invitee_id, invited_by)
  values (p_room_id, p_user_id, v_actor)
  on conflict (room_id, invitee_id) do update
    set invited_by = excluded.invited_by,
        created_at = now()
  returning id into v_id;

  perform private.audit(v_actor, 'room.invite_sent', 'room', p_room_id, p_room_id,
    jsonb_build_object('invitee_id', p_user_id));
  return v_id;
end;
$$;

revoke all on function public.invite_to_room(uuid, uuid) from public, anon;
grant execute on function public.invite_to_room(uuid, uuid) to authenticated;

create or replace function public.list_my_room_invites()
returns table (
  id uuid,
  room_id uuid,
  room_name text,
  invited_by uuid,
  invited_by_name text,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    i.id,
    i.room_id,
    r.name,
    i.invited_by,
    coalesce(nullif(btrim(p.public_name), ''), p.full_name, 'Someone'),
    i.created_at
  from public.room_invites i
  join public.rooms r on r.id = i.room_id and r.type = 'group'
  join public.profiles p on p.id = i.invited_by
  where i.invitee_id = auth.uid()
  order by i.created_at desc
$$;

revoke all on function public.list_my_room_invites() from public, anon;
grant execute on function public.list_my_room_invites() to authenticated;

create or replace function public.accept_room_invite(p_invite uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_inv room_invites%rowtype;
  v_name text;
begin
  if v_me is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  select * into v_inv from room_invites where id = p_invite for update;
  if not found or v_inv.invitee_id is distinct from v_me then
    raise exception 'invite not found' using errcode = 'P0002';
  end if;
  if not exists (select 1 from rooms where id = v_inv.room_id and type = 'group') then
    delete from room_invites where id = p_invite;
    raise exception 'group no longer exists' using errcode = 'P0002';
  end if;

  insert into room_members (room_id, user_id, added_by, role, last_read_at)
  values (v_inv.room_id, v_me, v_inv.invited_by, 'member', now())
  on conflict (room_id, user_id) do nothing;

  delete from room_invites where id = p_invite;

  select coalesce(nullif(btrim(public_name), ''), full_name) into v_name
  from profiles where id = v_me;
  perform private.add_system_message(
    v_inv.room_id,
    coalesce(v_name, 'A member') || ' joined',
    jsonb_build_object('event', 'member_added', 'user_id', v_me)
  );
  perform private.audit(v_me, 'room.invite_accepted', 'room', v_inv.room_id, v_inv.room_id,
    jsonb_build_object('invite_id', p_invite));

  return v_inv.room_id;
end;
$$;

revoke all on function public.accept_room_invite(uuid) from public, anon;
grant execute on function public.accept_room_invite(uuid) to authenticated;

create or replace function public.decline_room_invite(p_invite uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_inv room_invites%rowtype;
begin
  if v_me is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  select * into v_inv from room_invites where id = p_invite for update;
  if not found or v_inv.invitee_id is distinct from v_me then
    raise exception 'invite not found' using errcode = 'P0002';
  end if;
  delete from room_invites where id = p_invite;
  perform private.audit(v_me, 'room.invite_declined', 'room', v_inv.room_id, v_inv.room_id,
    jsonb_build_object('invite_id', p_invite));
end;
$$;

revoke all on function public.decline_room_invite(uuid) from public, anon;
grant execute on function public.decline_room_invite(uuid) to authenticated;

-- Delete: DMs by any member; groups only by creator / admin / owner.
create or replace function public.delete_room(p_room_id uuid)
returns text[]
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_actor_role text := private.current_user_role();
  v_room rooms%rowtype;
  v_paths text[];
begin
  if v_actor is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select * into v_room from rooms where id = p_room_id;
  if not found then
    raise exception 'room not found';
  end if;

  if v_room.type = 'dm' then
    if not private.is_room_member(p_room_id, v_actor) then
      raise exception 'you can only delete a chat you are in' using errcode = '42501';
    end if;
  elsif v_room.type = 'group' then
    if not (
      v_actor_role in ('admin', 'owner')
      or v_room.created_by = v_actor
    ) then
      raise exception 'you can only delete a group you created'
        using errcode = '42501';
    end if;
  else
    raise exception 'only groups and direct messages can be deleted'
      using errcode = '42501';
  end if;

  select coalesce(array_agg(attachment_path), '{}'::text[])
    into v_paths
    from messages
   where room_id = p_room_id and attachment_path is not null;

  perform private.audit(v_actor, 'room.deleted', 'room', p_room_id, null::uuid,
    jsonb_build_object('name', v_room.name, 'type', v_room.type));
  update audit_logs set room_id = null where room_id = p_room_id;

  delete from room_invites where room_id = p_room_id;
  delete from messages where room_id = p_room_id;
  delete from room_members where room_id = p_room_id;
  delete from rooms where id = p_room_id;

  return v_paths;
end;
$$;

revoke all on function public.delete_room(uuid) from public, anon;
grant execute on function public.delete_room(uuid) to authenticated;

-- Any member may leave a regular group they joined.
create or replace function public.leave_room(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_room rooms%rowtype;
  v_name text;
begin
  if v_actor is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  select * into v_room from rooms where id = p_room_id;
  if not found then raise exception 'room not found'; end if;
  if v_room.type <> 'group' then
    raise exception 'you can only leave group chats';
  end if;

  delete from room_members where room_id = p_room_id and user_id = v_actor;
  if not found then raise exception 'you are not a member of this room'; end if;

  select coalesce(nullif(btrim(public_name), ''), full_name) into v_name
  from profiles where id = v_actor;
  perform private.add_system_message(
    p_room_id,
    coalesce(v_name, 'A member') || ' left',
    jsonb_build_object('event', 'member_left', 'user_id', v_actor)
  );
  perform private.audit(v_actor, 'room_member.left', 'room', p_room_id, p_room_id,
    jsonb_build_object('user_id', v_actor));

  perform private.ensure_group_has_admin(p_room_id);
end;
$$;

revoke all on function public.leave_room(uuid) from public, anon;
grant execute on function public.leave_room(uuid) to authenticated;

do $$
begin
  alter publication supabase_realtime add table public.room_invites;
exception
  when duplicate_object then null;
  when undefined_object then null;
  when insufficient_privilege then null;
end $$;

notify pgrst, 'reload schema';
