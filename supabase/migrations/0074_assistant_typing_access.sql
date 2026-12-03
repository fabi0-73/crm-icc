-- 0074: Managers/Admins/Owners may grant a clocked-out Assistant
-- permission to type in one agent group. Does not change clock status.
-- Enforced in private.reject_clocked_out_assistant (messages INSERT).

create table if not exists public.assistant_typing_access (
  user_id    uuid not null references public.profiles (id) on delete cascade,
  room_id    uuid not null references public.rooms (id) on delete cascade,
  granted_by uuid not null references public.profiles (id) on delete restrict,
  granted_at timestamptz not null default now(),
  primary key (user_id, room_id)
);

alter table public.assistant_typing_access owner to postgres;
alter table public.assistant_typing_access enable row level security;

revoke all on public.assistant_typing_access from anon, authenticated;
grant select on public.assistant_typing_access to authenticated;

-- Own row (Assistant needs this for realtime + hydrate).
drop policy if exists assistant_typing_access_select_own
  on public.assistant_typing_access;
create policy assistant_typing_access_select_own
  on public.assistant_typing_access
  for select to authenticated
  using (user_id = auth.uid());

-- Supervisors in the same agent group can see grants for that room.
drop policy if exists assistant_typing_access_select_supervisor
  on public.assistant_typing_access;
create policy assistant_typing_access_select_supervisor
  on public.assistant_typing_access
  for select to authenticated
  using (
    private.current_user_role() in ('admin', 'owner', 'manager')
    and private.is_room_member(room_id, auth.uid())
  );

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'assistant_typing_access'
  ) then
    alter publication supabase_realtime add table public.assistant_typing_access;
  end if;
end $$;

create or replace function public.set_assistant_typing_access(
  p_room uuid,
  p_user uuid,
  p_allowed boolean
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null
     or private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  if p_room is null or p_user is null or p_allowed is null then
    raise exception 'room, user, and allowed are required' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.rooms r
    where r.id = p_room
      and r.type = 'agent_workspace'
      and private.is_room_member(p_room, v_me)
  ) then
    raise exception 'not an agent group you belong to' using errcode = '42501';
  end if;
  if not exists (
    select 1
    from public.room_members rm
    join public.profiles p on p.id = rm.user_id
    where rm.room_id = p_room
      and rm.user_id = p_user
      and p.role = 'assistant'
      and p.is_active
  ) then
    raise exception 'target must be an active assistant in this group'
      using errcode = '22023';
  end if;

  if p_allowed then
    insert into public.assistant_typing_access (user_id, room_id, granted_by, granted_at)
    values (p_user, p_room, v_me, now())
    on conflict (user_id, room_id) do update
      set granted_by = excluded.granted_by,
          granted_at = excluded.granted_at;
  else
    delete from public.assistant_typing_access
    where user_id = p_user
      and room_id = p_room;
  end if;

  return p_allowed;
end;
$$;

alter function public.set_assistant_typing_access(uuid, uuid, boolean) owner to postgres;
revoke all on function public.set_assistant_typing_access(uuid, uuid, boolean)
  from public, anon;
grant execute on function public.set_assistant_typing_access(uuid, uuid, boolean)
  to authenticated;

-- Assistant: do I currently have typing access in this room?
create or replace function public.get_my_typing_access(p_room uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.assistant_typing_access a
    where a.user_id = auth.uid()
      and a.room_id = p_room
  );
$$;

alter function public.get_my_typing_access(uuid) owner to postgres;
revoke all on function public.get_my_typing_access(uuid) from public, anon;
grant execute on function public.get_my_typing_access(uuid) to authenticated;

-- Supervisors: which assistants in this room currently have access.
create or replace function public.list_room_typing_access(p_room uuid)
returns table (user_id uuid)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null
     or private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  if not private.is_room_member(p_room, auth.uid()) then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  return query
    select a.user_id
    from public.assistant_typing_access a
    where a.room_id = p_room;
end;
$$;

alter function public.list_room_typing_access(uuid) owner to postgres;
revoke all on function public.list_room_typing_access(uuid) from public, anon;
grant execute on function public.list_room_typing_access(uuid) to authenticated;

-- Clocked-out Assistants may still post when a grant exists for this room.
create or replace function private.reject_clocked_out_assistant()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if private.current_user_role() = 'assistant'
     and exists (
       select 1 from public.rooms r
       where r.id = new.room_id and r.type = 'agent_workspace'
     )
     and exists (
       select 1 from public.staff_clock c
       where c.user_id = auth.uid()
         and c.room_id = new.room_id
         and c.clocked_in = false
     )
     and not exists (
       select 1 from public.assistant_typing_access a
       where a.user_id = auth.uid()
         and a.room_id = new.room_id
     )
  then
    raise exception 'You are clocked out' using errcode = '42501';
  end if;
  return new;
end;
$$;

notify pgrst, 'reload schema';
