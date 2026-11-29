-- Owner role: kristal is owner; owners join every group an admin creates.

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
  check (role in (
    'admin', 'manager', 'assistant', 'agent', 'under_agent', 'leader', 'owner'
  ));

-- Kristal (username kristal) becomes the owner.
update public.profiles
set role = 'owner'
where id = '0cc5e8ed-0402-4e03-9a17-70fd98909583';

-- Owners can read the staff directory like other staff.
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select using (
    id = auth.uid()
    or private.current_user_role() = any (
      array['admin'::text, 'manager'::text, 'assistant'::text, 'owner'::text]
    )
    or (
      private.current_user_role() = any (
        array['agent'::text, 'under_agent'::text, 'leader'::text]
      )
      and (
        role = any (array['admin'::text, 'manager'::text, 'owner'::text])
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

create or replace function public.get_or_create_dm(p_other_user uuid)
returns uuid
language plpgsql
security definer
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
    (v_actor_role in ('admin','manager','assistant','owner')
       and v_other_role in ('admin','manager','assistant','owner'))
    or (v_actor_role = 'agent' and v_other_role in ('admin', 'manager', 'owner'))
    or (v_actor_role in ('admin', 'manager', 'owner') and v_other_role = 'agent')
    or (v_actor_role = 'leader' and v_other_role in ('admin', 'manager', 'owner'))
    or (v_actor_role in ('admin', 'manager', 'owner') and v_other_role = 'leader')
    or (v_actor_role = 'under_agent' and v_other_role in ('admin', 'manager', 'owner'))
    or (v_actor_role in ('admin', 'manager', 'owner') and v_other_role = 'under_agent')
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

grant execute on function public.get_or_create_dm(uuid) to authenticated;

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
  v_actor_role text := private.current_user_role();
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
        and role in ('admin', 'manager', 'assistant', 'owner')
    ) then
      raise exception 'user % is not active staff (agents cannot join groups)', v_uid;
    end if;
    insert into room_members (room_id, user_id, added_by, role)
    values (v_room, v_uid, v_actor, 'member')
    on conflict (room_id, user_id) do nothing;
  end loop;

  if v_actor_role = 'admin' then
    for v_owner in
      select id from public.profiles
      where role = 'owner' and is_active and id is distinct from v_actor
    loop
      insert into room_members (room_id, user_id, added_by, role)
      values (v_room, v_owner, v_actor, 'member')
      on conflict (room_id, user_id) do nothing;
    end loop;
  end if;

  perform private.add_system_message(v_room, 'Group created',
    jsonb_build_object('event', 'group_created'));
  perform private.audit(v_actor, 'room.created', 'room', v_room, v_room,
    jsonb_build_object('name', trim(p_name), 'member_ids', p_member_ids));

  return v_room;
end;
$$;

grant execute on function public.create_group_room(text, uuid[], text) to authenticated;

-- Backfill owners into groups created by an admin account, including groups
-- Kristal created while she was still admin.
insert into public.room_members (room_id, user_id, added_by, role)
select r.id, o.id, o.id, 'member'
from public.rooms r
join public.profiles creator on creator.id = r.created_by
join public.profiles o on o.role = 'owner' and o.is_active
where r.type = 'group'
  and (
    creator.role = 'admin'
    or creator.id = '0cc5e8ed-0402-4e03-9a17-70fd98909583'
  )
on conflict (room_id, user_id) do nothing;
