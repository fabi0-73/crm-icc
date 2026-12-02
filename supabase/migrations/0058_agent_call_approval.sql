-- Agent → assistant voice calls require a manager's approval first.
-- The agent waits; managers approve/deny; the first decision wins for everyone.

create table if not exists public.call_approval_requests (
  id              uuid primary key default gen_random_uuid(),
  room_id         uuid not null references public.rooms (id) on delete cascade,
  agent_user_id   uuid not null references public.profiles (id) on delete cascade,
  assistant_id    uuid not null references public.profiles (id) on delete cascade,
  agent_name      text not null default '',
  assistant_name  text not null default '',
  room_name       text not null default '',
  status          text not null default 'pending'
                    check (status in ('pending', 'approved', 'denied', 'cancelled', 'expired')),
  decided_by      uuid references public.profiles (id) on delete set null,
  decided_at      timestamptz,
  created_at      timestamptz not null default now()
);

create index if not exists call_approval_requests_pending_idx
  on public.call_approval_requests (status, created_at desc)
  where status = 'pending';

create index if not exists call_approval_requests_agent_idx
  on public.call_approval_requests (agent_user_id, created_at desc);

alter table public.call_approval_requests enable row level security;
revoke all on public.call_approval_requests from public, anon, authenticated;

-- Who may see a request: the calling agent, admins/owners, or a manager of that agent.
create or replace function private.can_see_call_approval(p_agent_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    auth.uid() = p_agent_user
    or private.current_user_role() in ('admin', 'owner')
    or exists (
      select 1
      from public.agents a
      join public.agent_managers am on am.agent_id = a.id
      where a.user_id = p_agent_user
        and am.manager_id = auth.uid()
    );
$$;

alter function private.can_see_call_approval(uuid) owner to postgres;

create policy call_approval_requests_select on public.call_approval_requests
  for select to authenticated
  using (private.can_see_call_approval(agent_user_id));

grant select on public.call_approval_requests to authenticated;

-- Agent asks to call an assistant in their agent workspace.
create or replace function public.request_assistant_call(
  p_room uuid,
  p_assistant uuid
)
returns public.call_approval_requests
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_room public.rooms%rowtype;
  v_agent public.agents%rowtype;
  v_assistant public.profiles%rowtype;
  v_me_profile public.profiles%rowtype;
  v_row public.call_approval_requests;
begin
  if v_me is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if v_role is distinct from 'agent' then
    raise exception 'only agents can request these calls' using errcode = '42501';
  end if;

  select * into v_room from public.rooms where id = p_room;
  if v_room.id is null or v_room.type is distinct from 'agent_workspace' then
    raise exception 'call from the agent group' using errcode = '22023';
  end if;

  select * into v_agent from public.agents where id = v_room.agent_id;
  if v_agent.id is null or v_agent.user_id is distinct from v_me then
    raise exception 'not your agent group' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.room_members rm
    where rm.room_id = p_room and rm.user_id = v_me
  ) then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  select * into v_assistant
  from public.profiles
  where id = p_assistant and is_active and role = 'assistant';
  if v_assistant.id is null then
    raise exception 'pick an assistant' using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.room_members rm
    where rm.room_id = p_room and rm.user_id = p_assistant
  ) then
    raise exception 'assistant is not in this group' using errcode = '22023';
  end if;

  -- One open request at a time for this agent.
  if exists (
    select 1 from public.call_approval_requests r
    where r.agent_user_id = v_me and r.status = 'pending'
  ) then
    raise exception 'already waiting for manager approval' using errcode = 'P0001';
  end if;

  select * into v_me_profile from public.profiles where id = v_me;

  insert into public.call_approval_requests (
    room_id, agent_user_id, assistant_id,
    agent_name, assistant_name, room_name, status
  ) values (
    p_room,
    v_me,
    p_assistant,
    coalesce(nullif(btrim(v_me_profile.public_name), ''), v_me_profile.full_name, 'Agent'),
    coalesce(nullif(btrim(v_assistant.public_name), ''), v_assistant.full_name, 'Assistant'),
    coalesce(v_room.name, 'Agent group'),
    'pending'
  )
  returning * into v_row;

  return v_row;
end;
$$;

revoke all on function public.request_assistant_call(uuid, uuid) from public, anon;
grant execute on function public.request_assistant_call(uuid, uuid) to authenticated;

-- First manager/admin/owner decision wins; later decisions are no-ops.
create or replace function public.decide_assistant_call(
  p_request uuid,
  p_approve boolean
)
returns public.call_approval_requests
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_row public.call_approval_requests;
  v_next text := case when p_approve then 'approved' else 'denied' end;
begin
  if v_me is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select * into v_row from public.call_approval_requests where id = p_request for update;
  if v_row.id is null then
    raise exception 'request not found' using errcode = 'P0002';
  end if;

  if v_row.status is distinct from 'pending' then
    return v_row;
  end if;

  if v_role not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  if v_role = 'manager' and not exists (
    select 1
    from public.agents a
    join public.agent_managers am on am.agent_id = a.id
    where a.user_id = v_row.agent_user_id
      and am.manager_id = v_me
  ) then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  update public.call_approval_requests
  set
    status = v_next,
    decided_by = v_me,
    decided_at = now()
  where id = p_request
    and status = 'pending'
  returning * into v_row;

  -- Race: another manager already decided.
  if v_row.id is null then
    select * into v_row from public.call_approval_requests where id = p_request;
  end if;

  return v_row;
end;
$$;

revoke all on function public.decide_assistant_call(uuid, boolean) from public, anon;
grant execute on function public.decide_assistant_call(uuid, boolean) to authenticated;

-- Agent cancels while waiting (hang up before a manager answers).
create or replace function public.cancel_assistant_call(p_request uuid)
returns public.call_approval_requests
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_row public.call_approval_requests;
begin
  if v_me is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  update public.call_approval_requests
  set
    status = 'cancelled',
    decided_by = v_me,
    decided_at = now()
  where id = p_request
    and agent_user_id = v_me
    and status = 'pending'
  returning * into v_row;

  if v_row.id is null then
    select * into v_row from public.call_approval_requests where id = p_request;
    if v_row.id is null or v_row.agent_user_id is distinct from v_me then
      raise exception 'permission denied' using errcode = '42501';
    end if;
  end if;

  return v_row;
end;
$$;

revoke all on function public.cancel_assistant_call(uuid) from public, anon;
grant execute on function public.cancel_assistant_call(uuid) to authenticated;

-- Expire a stuck pending request (agent client timeout).
create or replace function public.expire_assistant_call(p_request uuid)
returns public.call_approval_requests
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_row public.call_approval_requests;
begin
  if v_me is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  update public.call_approval_requests
  set
    status = 'expired',
    decided_by = v_me,
    decided_at = now()
  where id = p_request
    and agent_user_id = v_me
    and status = 'pending'
  returning * into v_row;

  if v_row.id is null then
    select * into v_row from public.call_approval_requests where id = p_request;
  end if;

  return v_row;
end;
$$;

revoke all on function public.expire_assistant_call(uuid) from public, anon;
grant execute on function public.expire_assistant_call(uuid) to authenticated;

do $$
begin
  alter publication supabase_realtime add table public.call_approval_requests;
exception
  when duplicate_object then null;
end $$;

notify pgrst, 'reload schema';
