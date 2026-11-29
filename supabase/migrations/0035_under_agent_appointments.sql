-- 0035 — under agents, who can book and review agent-group appointments,
--        live dialer names, and comments.

-- ------------------------------------------------------------
-- Role
-- ------------------------------------------------------------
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
  check (role in ('admin', 'manager', 'assistant', 'agent', 'under_agent'));

-- ------------------------------------------------------------
-- An under agent may only sit in the one agent group they are assigned
-- to, plus direct messages the DM rules already allow.
-- ------------------------------------------------------------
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
  if v_role is distinct from 'under_agent' then
    return new;
  end if;

  select type, agent_id into v_type, v_agent from rooms where id = new.room_id;
  if v_type = 'dm' then
    return new;
  end if;
  if v_type is distinct from 'agent_workspace' then
    raise exception 'an under agent only belongs to their agent group'
      using errcode = '42501';
  end if;
  if not exists (
    select 1 from assignments a
    where a.agent_id = v_agent
      and a.assistant_id = new.user_id
      and a.removed_at is null
  ) then
    raise exception 'an under agent can only join the agent they are assigned to'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

alter function private.guard_under_agent_membership() owner to postgres;

drop trigger if exists room_members_under_agent_guard on public.room_members;
create trigger room_members_under_agent_guard
  before insert on public.room_members
  for each row execute function private.guard_under_agent_membership();

-- Under agents follow the same direct-message limits as agents.
create or replace function private.is_agent_assistant_dm(p_room uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select coalesce((
    select array_agg(mapped order by mapped) = array['agent', 'assistant']
    from (
      select distinct case
        when p.role = 'under_agent' then 'agent'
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
    or (v_actor_role in ('agent', 'under_agent') and v_other_role in ('admin', 'manager'))
    or (v_actor_role in ('admin', 'manager') and v_other_role in ('agent', 'under_agent'));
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

-- ------------------------------------------------------------
-- Assignment: assistants, managers, and one under agent
-- ------------------------------------------------------------
create or replace function private.refresh_group_dialer_name(p_room uuid, p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := private.room_display_name(p_room, p_user);
  r public.appointments%rowtype;
begin
  if v_name is null then
    return;
  end if;
  update appointments
  set dialer_name = v_name
  where room_id = p_room and created_by = p_user;

  for r in
    select a.* from appointments a
    where a.room_id = p_room and a.created_by = p_user
  loop
    update messages
    set body = private.appointment_body(r)
    where id = r.message_id
      and deleted_at is null
      and body is distinct from private.appointment_body(r);
  end loop;
end;
$$;

alter function private.refresh_group_dialer_name(uuid, uuid) owner to postgres;
revoke all on function private.refresh_group_dialer_name(uuid, uuid) from public, anon;

create or replace function public.set_room_member_alias(
  p_room  uuid,
  p_user  uuid,
  p_alias text
) returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_actor uuid := private.assert_admin();
  v_alias text := nullif(regexp_replace(btrim(coalesce(p_alias, '')), '\s+', ' ', 'g'), '');
begin
  if not exists (select 1 from rooms where id = p_room and type = 'agent_workspace') then
    raise exception 'names can only be set in agent groups' using errcode = '22023';
  end if;
  if not exists (
    select 1 from room_members rm join profiles p on p.id = rm.user_id
    where rm.room_id = p_room and rm.user_id = p_user
      and p.role in ('assistant', 'manager')
  ) then
    raise exception 'that person is not an assistant in this group' using errcode = '22023';
  end if;
  if length(coalesce(v_alias, '')) > 80 then
    raise exception 'the name is too long' using errcode = '22023';
  end if;

  if v_alias is null then
    delete from room_member_aliases where room_id = p_room and user_id = p_user;
  else
    insert into room_member_aliases (room_id, user_id, alias, updated_by, updated_at)
    values (p_room, p_user, v_alias, v_actor, now())
    on conflict (room_id, user_id)
    do update set alias = excluded.alias, updated_by = excluded.updated_by,
                  updated_at = excluded.updated_at;
  end if;

  perform private.refresh_group_dialer_name(p_room, p_user);
  perform private.audit(v_actor, 'room.member_alias_set', 'profile', p_user, p_room,
    jsonb_build_object('alias', v_alias));
end;
$$;

alter function public.set_room_member_alias(uuid, uuid, text) owner to postgres;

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
    where id = v_uid and is_active and role in ('assistant', 'manager', 'under_agent');
    if v_role is null then
      raise exception 'that account cannot be assigned here' using errcode = '22023';
    end if;
    if v_role = 'under_agent' and exists (
      select 1 from assignments
      where assistant_id = v_uid and removed_at is null and agent_id <> p_agent_id
    ) then
      raise exception 'an under agent can only be assigned to one agent' using errcode = '22023';
    end if;
    if exists (
      select 1 from assignments
      where agent_id = p_agent_id and assistant_id = v_uid and removed_at is null
    ) then
      raise exception 'that person is already assigned to this agent' using errcode = '22023';
    end if;
    if v_alias is not null and v_role = 'under_agent' then
      raise exception 'an under agent name is not set per group' using errcode = '22023';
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

-- ------------------------------------------------------------
-- Who can book, who can see the list, and the live Dialer name
-- ------------------------------------------------------------
create or replace function public.create_group_appointment(
  p_room   uuid,
  p_first  text,
  p_last   text,
  p_policy text,
  p_phone  text,
  p_date   date,
  p_time   time,
  p_tz     text default null
) returns uuid
language plpgsql security definer
set search_path = public
as $$
declare
  v_me     uuid := auth.uid();
  v_first  text := nullif(btrim(coalesce(p_first, '')), '');
  v_last   text := nullif(btrim(coalesce(p_last, '')), '');
  v_policy text := nullif(btrim(coalesce(p_policy, '')), '');
  v_phone  text := nullif(btrim(coalesce(p_phone, '')), '');
  v_tz     text := nullif(upper(btrim(coalesce(p_tz, ''))), '');
  v_msg    uuid;
  v_appt   appointments%rowtype;
begin
  if v_me is null
     or private.current_user_role() not in ('assistant', 'manager', 'under_agent')
     or not private.is_room_member(p_room, v_me) then
    raise exception 'only assistants, managers, and under agents in this group can add appointments'
      using errcode = '42501';
  end if;
  if not exists (select 1 from rooms where id = p_room and type = 'agent_workspace') then
    raise exception 'this conversation does not take appointments' using errcode = '22023';
  end if;
  perform private.check_group_appointment(v_first, v_last, v_policy, v_phone, p_date, p_time, v_tz);

  v_appt.created_by        := v_me;
  v_appt.entered_by        := v_me;
  v_appt.shift_day         := private.shift_day(now());
  v_appt.dialer_name       := private.room_display_name(p_room, v_me);
  v_appt.agent_name        := null;
  v_appt.policy_number     := v_policy;
  v_appt.client_first_name := v_first;
  v_appt.client_last_name  := v_last;
  v_appt.client_name       := v_first || ' ' || v_last;
  v_appt.phone             := v_phone;
  v_appt.appt_date         := p_date;
  v_appt.appt_time         := p_time;
  v_appt.appt_tz           := v_tz;

  insert into messages (room_id, sender_id, kind, body, metadata)
  values (p_room, v_me, 'text', private.appointment_body(v_appt),
          jsonb_build_object('event', 'appointment'))
  returning id into v_msg;

  insert into appointments (
    room_id, message_id, created_by, entered_by, shift_day, dialer_name,
    agent_name, policy_number, client_first_name, client_last_name, client_name,
    phone, appt_date, appt_time, appt_tz
  ) values (
    p_room, v_msg, v_me, v_me, v_appt.shift_day, v_appt.dialer_name,
    null, v_policy, v_first, v_last, v_appt.client_name,
    v_phone, p_date, p_time, v_tz
  );

  return v_msg;
end;
$$;

alter function public.create_group_appointment(uuid, text, text, text, text, date, time, text) owner to postgres;

create or replace function private.can_review_agent_group(p_room uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from rooms r
    where r.id = p_room and r.type = 'agent_workspace'
      and (
        private.current_user_role() = 'admin'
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

create or replace function public.can_review_agent_group(p_room uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select private.can_review_agent_group(p_room)
$$;

alter function public.can_review_agent_group(uuid) owner to postgres;
revoke all on function public.can_review_agent_group(uuid) from public, anon;
grant execute on function public.can_review_agent_group(uuid) to authenticated;

create or replace function public.agent_group_appointments(p_room uuid)
returns table (
  id uuid, booked_on date, created_at timestamptz, policy_number text,
  first_name text, last_name text, phone text, appt_date date,
  appt_time time, appt_tz text, status text, booked_by text
)
language sql stable security definer
set search_path = public
as $$
  select a.id, a.shift_day, a.created_at, a.policy_number,
         coalesce(a.client_first_name, a.client_name),
         coalesce(a.client_last_name, ''),
         a.phone, a.appt_date, a.appt_time, a.appt_tz, a.status,
         coalesce(private.room_display_name(a.room_id, a.created_by), a.dialer_name)
  from appointments a
  join messages m on m.id = a.message_id and m.deleted_at is null
  where a.room_id = p_room
    and private.can_review_agent_group(p_room)
  order by a.created_at desc
$$;

alter function public.agent_group_appointments(uuid) owner to postgres;

-- ------------------------------------------------------------
-- Comments. Anyone who can open the list can read them.
-- Assistants add them.
-- ------------------------------------------------------------
create table if not exists public.appointment_comments (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments (id) on delete cascade,
  room_id uuid not null references public.rooms (id) on delete cascade,
  author_id uuid not null references public.profiles (id),
  body text not null,
  created_at timestamptz not null default now(),
  constraint appointment_comments_body_len check (char_length(btrim(body)) between 1 and 2000)
);

alter table public.appointment_comments owner to postgres;
alter table public.appointment_comments enable row level security;
revoke all on public.appointment_comments from anon, authenticated;

create index if not exists appointment_comments_appointment_idx
  on public.appointment_comments (appointment_id, created_at);

create or replace function public.list_appointment_comments(p_room uuid)
returns table (
  id uuid,
  appointment_id uuid,
  author_name text,
  body text,
  created_at timestamptz
)
language sql stable security definer
set search_path = public
as $$
  select c.id, c.appointment_id,
         coalesce(private.room_display_name(c.room_id, c.author_id), 'Unknown'),
         c.body, c.created_at
  from appointment_comments c
  where c.room_id = p_room
    and private.can_review_agent_group(p_room)
  order by c.created_at
$$;

alter function public.list_appointment_comments(uuid) owner to postgres;
revoke all on function public.list_appointment_comments(uuid) from public, anon;
grant execute on function public.list_appointment_comments(uuid) to authenticated;

create or replace function public.add_appointment_comment(p_appointment uuid, p_body text)
returns uuid
language plpgsql security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_room uuid;
  v_body text := nullif(regexp_replace(btrim(coalesce(p_body, '')), '\s+', ' ', 'g'), '');
  v_id uuid;
begin
  if v_me is null or private.current_user_role() is distinct from 'assistant' then
    raise exception 'only assistants can comment' using errcode = '42501';
  end if;
  if v_body is null then
    raise exception 'the comment is empty' using errcode = '22023';
  end if;
  if length(v_body) > 2000 then
    raise exception 'the comment is too long' using errcode = '22023';
  end if;

  select a.room_id into v_room
  from appointments a
  join messages m on m.id = a.message_id and m.deleted_at is null
  join rooms r on r.id = a.room_id and r.type = 'agent_workspace'
  where a.id = p_appointment;
  if v_room is null then
    raise exception 'appointment not found' using errcode = 'P0002';
  end if;
  if not private.can_review_agent_group(v_room) then
    raise exception 'you cannot comment on this appointment' using errcode = '42501';
  end if;

  insert into appointment_comments (appointment_id, room_id, author_id, body)
  values (p_appointment, v_room, v_me, v_body)
  returning id into v_id;
  return v_id;
end;
$$;

alter function public.add_appointment_comment(uuid, text) owner to postgres;
revoke all on function public.add_appointment_comment(uuid, text) from public, anon;
grant execute on function public.add_appointment_comment(uuid, text) to authenticated;

notify pgrst, 'reload schema';
