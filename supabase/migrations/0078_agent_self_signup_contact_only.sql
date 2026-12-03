-- Self-registered agents may only chat with one assigned contact
-- (Enxhi Sulaj). contact_only_user_id marks that lock.

alter table public.profiles
  add column if not exists contact_only_user_id uuid
    references public.profiles (id);

comment on column public.profiles.contact_only_user_id is
  'When set, this account may only have a DM with that person.';

create index if not exists profiles_contact_only_user_idx
  on public.profiles (contact_only_user_id)
  where contact_only_user_id is not null;

-- Refuse membership in any room that is not the locked DM.
create or replace function private.guard_contact_only_membership()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_contact uuid;
  v_type text;
  v_key text;
begin
  select contact_only_user_id into v_contact
  from public.profiles
  where id = new.user_id;

  if v_contact is null then
    return new;
  end if;

  select type, dm_key into v_type, v_key
  from public.rooms
  where id = new.room_id;

  if v_type is distinct from 'dm'
     or v_key is null
     or position(v_contact::text in v_key) = 0 then
    raise exception 'this account can only chat with their assigned contact'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

alter function private.guard_contact_only_membership() owner to postgres;

drop trigger if exists room_members_contact_only on public.room_members;
create trigger room_members_contact_only
  before insert on public.room_members
  for each row
  execute function private.guard_contact_only_membership();

-- DM picker: locked agents only see their assigned contact.
create or replace function public.list_dm_candidates()
returns table (
  id uuid,
  full_name text,
  public_name text,
  role text
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_contact uuid;
begin
  if v_me is null or v_role is null then
    return;
  end if;

  select contact_only_user_id into v_contact
  from public.profiles
  where id = v_me;

  if v_contact is not null then
    return query
    select p.id, p.full_name, p.public_name, p.role::text
    from public.profiles p
    where p.id = v_contact
      and p.is_active;
    return;
  end if;

  if v_role = 'under_agent' then
    return query
    select p.id, p.full_name, p.public_name, p.role::text
    from public.profiles p
    where p.is_active
      and p.id <> v_me
      and (
        p.role in ('admin', 'manager', 'owner')
        or (
          p.role = 'agent'
          and exists (
            select 1
            from public.assignments a
            join public.agents ag on ag.id = a.agent_id
            where a.assistant_id = v_me
              and a.removed_at is null
              and ag.user_id = p.id
          )
        )
      )
    order by p.full_name;
    return;
  end if;

  if v_role in ('agent', 'leader') then
    return query
    select p.id, p.full_name, p.public_name, p.role::text
    from public.profiles p
    where p.is_active
      and p.id <> v_me
      and p.role in ('admin', 'manager', 'owner')
    order by p.full_name;
    return;
  end if;

  return query
  select p.id, p.full_name, p.public_name, p.role::text
  from public.profiles p
  where p.is_active
    and p.id <> v_me
    and p.role in ('admin', 'manager', 'assistant', 'owner')
  order by p.full_name;
end;
$$;

alter function public.list_dm_candidates() owner to postgres;
revoke all on function public.list_dm_candidates() from public, anon;
grant execute on function public.list_dm_candidates() to authenticated;

-- Opening a DM: locked agents may only open the assigned contact.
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
  v_actor_contact uuid;
  v_other_contact uuid;
  v_key   text;
  v_room  uuid;
  v_ok    boolean;
begin
  if v_actor is null then raise exception 'not authenticated'; end if;
  if p_other_user is null or p_other_user = v_actor then
    raise exception 'cannot open a direct message with yourself';
  end if;

  select role, contact_only_user_id
    into v_actor_role, v_actor_contact
  from profiles
  where id = v_actor and is_active;

  select role, contact_only_user_id
    into v_other_role, v_other_contact
  from profiles
  where id = p_other_user and is_active;

  if v_actor_role is null then raise exception 'permission denied' using errcode = '42501'; end if;
  if v_other_role is null then raise exception 'user % is not active', p_other_user; end if;

  if v_actor_contact is not null and p_other_user is distinct from v_actor_contact then
    raise exception 'this account can only chat with their assigned contact'
      using errcode = '42501';
  end if;

  if v_other_contact is not null and v_actor is distinct from v_other_contact then
    raise exception 'that account can only chat with their assigned contact'
      using errcode = '42501';
  end if;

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

alter function public.get_or_create_dm(uuid) owner to postgres;
grant execute on function public.get_or_create_dm(uuid) to authenticated;
