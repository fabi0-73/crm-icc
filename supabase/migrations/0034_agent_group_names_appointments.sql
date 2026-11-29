-- ============================================================
-- 0034 — agent groups: per-group assistant names, appointments,
--        agent/assistant DM block, admin-only renames
-- ============================================================
-- 1. An admin sets the name an assistant goes by inside one agent group
--    (room_member_aliases). Same assistant, different name per group.
-- 2. Agents and assistants may no longer message or call each other
--    privately. Enforced here: no new DM between them, no posts and no
--    call signals in an existing one. Group chats are untouched.
-- 3. Assistants post appointments in their agent groups. No agent field:
--    the group is the agent. Admins and managers see the count and the
--    list, and set each appointment's status.
-- 4. Renaming a group is admin-only, and covers agent groups too.

-- ------------------------------------------------------------
-- 1. Per-group assistant names
-- ------------------------------------------------------------
create table if not exists public.room_member_aliases (
  room_id    uuid not null references public.rooms (id) on delete cascade,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  alias      text not null check (length(btrim(alias)) between 1 and 80),
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

alter table public.room_member_aliases owner to postgres;
alter table public.room_member_aliases enable row level security;
revoke all on public.room_member_aliases from anon, authenticated;
grant select on public.room_member_aliases to authenticated;

drop policy if exists room_member_aliases_select on public.room_member_aliases;
create policy room_member_aliases_select on public.room_member_aliases
  for select to authenticated using (
    private.current_user_role() = 'admin'
    or private.is_room_member(room_id, auth.uid())
  );

-- The name a person goes by in one room: the admin's alias, else their own.
create or replace function private.room_display_name(p_room uuid, p_user uuid)
returns text
language sql stable security definer
set search_path = public
as $$
  select coalesce(
    (select nullif(btrim(al.alias), '') from room_member_aliases al
     where al.room_id = p_room and al.user_id = p_user),
    (select coalesce(nullif(btrim(p.public_name), ''), p.full_name)
     from profiles p where p.id = p_user)
  )
$$;

alter function private.room_display_name(uuid, uuid) owner to postgres;
revoke all on function private.room_display_name(uuid, uuid) from public, anon;
grant execute on function private.room_display_name(uuid, uuid) to authenticated;

-- An empty alias clears it (back to the assistant's own name).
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
    where rm.room_id = p_room and rm.user_id = p_user and p.role = 'assistant'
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

  perform private.audit(v_actor, 'room.member_alias_set', 'profile', p_user, p_room,
    jsonb_build_object('alias', v_alias));
end;
$$;

alter function public.set_room_member_alias(uuid, uuid, text) owner to postgres;
revoke all on function public.set_room_member_alias(uuid, uuid, text) from public, anon;
grant execute on function public.set_room_member_alias(uuid, uuid, text) to authenticated;

-- ------------------------------------------------------------
-- 2. No private messages or calls between an agent and an assistant
-- ------------------------------------------------------------
create or replace function private.is_agent_assistant_dm(p_room uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select coalesce((
    select array_agg(distinct p.role order by p.role) = array['agent', 'assistant']
    from rooms r
    join room_members rm on rm.room_id = r.id
    join profiles p on p.id = rm.user_id
    where r.id = p_room and r.type = 'dm'
  ), false)
$$;

alter function private.is_agent_assistant_dm(uuid) owner to postgres;
revoke all on function private.is_agent_assistant_dm(uuid) from public, anon;
grant execute on function private.is_agent_assistant_dm(uuid) to authenticated;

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

drop policy if exists messages_insert on public.messages;
create policy messages_insert on public.messages for insert to authenticated with check (
  sender_id = auth.uid()
  and kind in ('text', 'file')
  and private.current_user_role() is not null
  and private.is_room_member(room_id, auth.uid())
  and not private.is_agent_assistant_dm(room_id)
  and (attachment_path is null or private.owns_upload(attachment_path, room_id))
  and (reply_to is null or private.reply_in_room(reply_to, room_id))
);

drop policy if exists call_signals_insert on public.call_signals;
create policy call_signals_insert on public.call_signals
  for insert to authenticated
  with check (
    from_user = auth.uid()
    and exists (
      select 1 from public.room_members rm
      where rm.room_id = call_signals.room_id
        and rm.user_id = auth.uid()
    )
    and exists (
      select 1 from public.room_members rm
      where rm.room_id = call_signals.room_id
        and rm.user_id = call_signals.to_user
    )
    and not private.is_agent_assistant_dm(call_signals.room_id)
  );

-- ------------------------------------------------------------
-- 3. Appointments in agent groups
-- ------------------------------------------------------------
alter table public.appointments
  alter column agent_name drop not null,
  add column if not exists client_first_name text,
  add column if not exists client_last_name  text,
  add column if not exists status            text,
  add column if not exists status_updated_at timestamptz,
  add column if not exists status_updated_by uuid references public.profiles (id);

alter table public.appointments drop constraint if exists appointments_status_check;
alter table public.appointments add constraint appointments_status_check check (
  status is null or status in (
    'Show No-Sale', 'Show-Sale', 'No Show', 'Rescheduled',
    'Lapsed', 'Canceled', 'Do Not Call'
  )
);

-- 0031's text, minus the "Agent:" line when there is no agent (agent groups).
create or replace function private.appointment_body(a public.appointments)
returns text
language sql stable security definer
set search_path = public
as $$
  select '📅 Appointment' || E'\n'
    || 'Dialer: ' || a.dialer_name || E'\n'
    || case when a.entered_by is not null and a.entered_by <> a.created_by
            then 'Booked: ' || to_char(a.shift_day, 'Dy, Mon FMDD, YYYY') || E'\n'
            else '' end
    || case when a.agent_name is not null
            then 'Agent: ' || a.agent_name || E'\n'
            else '' end
    || 'Policy #: ' || coalesce(a.policy_number, '—') || E'\n'
    || 'Client: ' || a.client_name || E'\n'
    || 'Phone: ' || a.phone || E'\n'
    || 'When: ' || to_char(a.appt_date, 'Dy, Mon FMDD, YYYY') || ' · '
    || to_char(a.appt_time, 'FMHH12:MI AM')
    || coalesce(' ' || a.appt_tz, '')
    || case when a.entered_by is not null and a.entered_by <> a.created_by
            then E'\n' || 'Entered by: ' || coalesce(
                   (select coalesce(nullif(btrim(p.public_name), ''), p.full_name)
                    from public.profiles p where p.id = a.entered_by), '—')
            else '' end
$$;

alter function private.appointment_body(public.appointments) owner to postgres;

-- Shared field checks for agent-group appointments.
create or replace function private.check_group_appointment(
  p_first text, p_last text, p_policy text, p_phone text,
  p_date date, p_time time, p_tz text
) returns void
language plpgsql immutable
as $$
begin
  if p_first is null or p_last is null or p_phone is null
     or p_date is null or p_time is null then
    raise exception 'first name, last name, phone, date and time are required'
      using errcode = '22023';
  end if;
  if length(regexp_replace(p_phone, '[^0-9]', '', 'g')) < 7 then
    raise exception 'that phone number is too short' using errcode = '22023';
  end if;
  if greatest(length(p_first), length(p_last), length(p_phone),
              length(coalesce(p_policy, '')), length(coalesce(p_tz, ''))) > 200 then
    raise exception 'a field is too long' using errcode = '22023';
  end if;
end;
$$;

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
     or private.current_user_role() is distinct from 'assistant'
     or not private.is_room_member(p_room, v_me) then
    raise exception 'only assistants in this group can add appointments'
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
revoke all on function public.create_group_appointment(uuid, text, text, text, text, date, time, text) from public, anon;
grant execute on function public.create_group_appointment(uuid, text, text, text, text, date, time, text) to authenticated;

create or replace function public.update_group_appointment(
  p_message uuid,
  p_first   text,
  p_last    text,
  p_policy  text,
  p_phone   text,
  p_date    date,
  p_time    time,
  p_tz      text default null
) returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_appt   appointments%rowtype;
  v_first  text := nullif(btrim(coalesce(p_first, '')), '');
  v_last   text := nullif(btrim(coalesce(p_last, '')), '');
  v_policy text := nullif(btrim(coalesce(p_policy, '')), '');
  v_phone  text := nullif(btrim(coalesce(p_phone, '')), '');
  v_tz     text := nullif(upper(btrim(coalesce(p_tz, ''))), '');
begin
  select a.* into v_appt
  from appointments a
  join messages m on m.id = a.message_id and m.deleted_at is null
  join rooms r on r.id = a.room_id and r.type = 'agent_workspace'
  where a.message_id = p_message;
  if v_appt.id is null then
    raise exception 'appointment not found' using errcode = 'P0002';
  end if;
  if not private.can_edit_form_post(v_appt.room_id, v_appt.created_by) then
    raise exception 'you can only edit your own appointments' using errcode = '42501';
  end if;
  perform private.check_group_appointment(v_first, v_last, v_policy, v_phone, p_date, p_time, v_tz);

  update appointments
  set policy_number = v_policy, client_first_name = v_first, client_last_name = v_last,
      client_name = v_first || ' ' || v_last, phone = v_phone,
      appt_date = p_date, appt_time = p_time, appt_tz = v_tz,
      updated_at = now(), updated_by = auth.uid()
  where id = v_appt.id
  returning * into v_appt;

  update messages
  set body = private.appointment_body(v_appt), edited_at = now()
  where id = p_message;
end;
$$;

alter function public.update_group_appointment(uuid, text, text, text, text, date, time, text) owner to postgres;
revoke all on function public.update_group_appointment(uuid, text, text, text, text, date, time, text) from public, anon;
grant execute on function public.update_group_appointment(uuid, text, text, text, text, date, time, text) to authenticated;

-- 0031's, plus the first/last name the agent-group form uses.
drop function if exists public.appointment_for_message(uuid);
create function public.appointment_for_message(p_message uuid)
returns table (
  agent_name text, policy_number text, client_name text, phone text,
  appt_date date, appt_time time, appt_tz text, dialer_name text,
  shift_day date, client_first_name text, client_last_name text
)
language sql stable security definer
set search_path = public
as $$
  select a.agent_name, a.policy_number, a.client_name, a.phone,
         a.appt_date, a.appt_time, a.appt_tz, a.dialer_name, a.shift_day,
         a.client_first_name, a.client_last_name
  from appointments a
  join messages m on m.id = a.message_id and m.deleted_at is null
  where a.message_id = p_message
    and private.can_edit_form_post(a.room_id, a.created_by)
$$;

alter function public.appointment_for_message(uuid) owner to postgres;
revoke all on function public.appointment_for_message(uuid) from public, anon;
grant execute on function public.appointment_for_message(uuid) to authenticated;

-- Admins see every agent group's appointments; a manager those of the
-- groups they are in or the agents they manage.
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
        or (private.current_user_role() = 'manager'
            and (private.is_room_member(p_room, auth.uid())
                 or exists (select 1 from agent_managers am
                            where am.agent_id = r.agent_id
                              and am.manager_id = auth.uid())))
      )
  )
$$;

alter function private.can_review_agent_group(uuid) owner to postgres;
revoke all on function private.can_review_agent_group(uuid) from public, anon;
grant execute on function private.can_review_agent_group(uuid) to authenticated;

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
         a.phone, a.appt_date, a.appt_time, a.appt_tz, a.status, a.dialer_name
  from appointments a
  join messages m on m.id = a.message_id and m.deleted_at is null
  where a.room_id = p_room
    and private.can_review_agent_group(p_room)
  order by a.created_at desc
$$;

alter function public.agent_group_appointments(uuid) owner to postgres;
revoke all on function public.agent_group_appointments(uuid) from public, anon;
grant execute on function public.agent_group_appointments(uuid) to authenticated;

create or replace function public.set_appointment_status(p_id uuid, p_status text)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_room   uuid;
  v_status text := nullif(btrim(coalesce(p_status, '')), '');
begin
  select a.room_id into v_room from appointments a where a.id = p_id;
  if v_room is null then
    raise exception 'appointment not found' using errcode = 'P0002';
  end if;
  if not private.can_review_agent_group(v_room) then
    raise exception 'only admins and managers can set the status' using errcode = '42501';
  end if;
  if v_status is not null and v_status not in (
    'Show No-Sale', 'Show-Sale', 'No Show', 'Rescheduled',
    'Lapsed', 'Canceled', 'Do Not Call'
  ) then
    raise exception 'unknown status' using errcode = '22023';
  end if;

  update appointments
  set status = v_status, status_updated_at = now(), status_updated_by = auth.uid()
  where id = p_id;

  perform private.audit(auth.uid(), 'appointment.status_set', 'appointment', p_id, v_room,
    jsonb_build_object('status', v_status));
end;
$$;

alter function public.set_appointment_status(uuid, text) owner to postgres;
revoke all on function public.set_appointment_status(uuid, text) from public, anon;
grant execute on function public.set_appointment_status(uuid, text) to authenticated;

-- Per agent, for the admin Agents page.
create or replace function public.agent_appointment_counts()
returns table (agent_id uuid, appointments bigint)
language sql stable security definer
set search_path = public
as $$
  select r.agent_id, count(a.id)
  from rooms r
  left join appointments a on a.room_id = r.id
    and exists (select 1 from messages m where m.id = a.message_id and m.deleted_at is null)
  where r.type = 'agent_workspace'
    and private.can_review_agent_group(r.id)
  group by r.agent_id
$$;

alter function public.agent_appointment_counts() owner to postgres;
revoke all on function public.agent_appointment_counts() from public, anon;
grant execute on function public.agent_appointment_counts() to authenticated;

-- ------------------------------------------------------------
-- get_my_rooms (0020) + appointment_count (admins and managers, agent
-- groups only) and the per-group name on the last sender.
-- ------------------------------------------------------------
drop function if exists public.get_my_rooms();
create function public.get_my_rooms()
returns table (
  room_id uuid, name text, display_name text, type text, agent_id uuid,
  avatar_url text, dm_other_user_id uuid, last_message_at timestamptz,
  last_message_body text, last_message_kind text, last_message_sender text,
  unread_count bigint, appointment_count bigint
)
language sql stable security definer
set search_path = public
as $$
  select
    r.id,
    r.name,
    case when r.type = 'dm'
         then coalesce(nullif(btrim(dm.public_name), ''), dm.full_name, 'Direct message')
         else r.name end,
    r.type,
    r.agent_id,
    r.avatar_url,
    dm.user_id,
    lm.created_at,
    left(lm.body, 140),
    lm.kind,
    coalesce(nullif(btrim(al.alias), ''), nullif(btrim(lp.public_name), ''), lp.full_name),
    coalesce(uc.cnt, 0),
    case when r.type = 'agent_workspace' and private.drop_box_reviewer(auth.uid())
         then (select count(*) from public.appointments a
               join public.messages am on am.id = a.message_id and am.deleted_at is null
               where a.room_id = r.id)
    end
  from public.room_members rm
  join public.rooms r on r.id = rm.room_id
  left join lateral (
    select rm2.user_id, p2.full_name, p2.public_name
    from public.room_members rm2
    join public.profiles p2 on p2.id = rm2.user_id
    where r.type = 'dm'
      and rm2.room_id = r.id
      and rm2.user_id <> auth.uid()
    limit 1
  ) dm on true
  left join lateral (
    select m.created_at, m.body, m.kind, m.sender_id
    from public.messages m
    where m.room_id = r.id
      and (rm.can_view_history_from is null or m.created_at >= rm.can_view_history_from)
      and (
        not r.own_messages_only
        or private.drop_box_reviewer(auth.uid())
        or m.sender_id = auth.uid()
        or m.sender_id is null
      )
    order by m.created_at desc
    limit 1
  ) lm on true
  left join public.profiles lp on lp.id = lm.sender_id
  left join public.room_member_aliases al
    on al.room_id = r.id and al.user_id = lm.sender_id
  left join lateral (
    select count(*) as cnt
    from public.messages m
    where m.room_id = r.id
      and m.created_at > rm.last_read_at
      and (rm.can_view_history_from is null or m.created_at >= rm.can_view_history_from)
      and m.sender_id is distinct from auth.uid()
      and (
        not r.own_messages_only
        or private.drop_box_reviewer(auth.uid())
        or m.sender_id is null
      )
  ) uc on true
  where rm.user_id = auth.uid()
    and private.current_user_role() is not null
  order by coalesce(lm.created_at, r.created_at) desc
$$;

alter function public.get_my_rooms() owner to postgres;
revoke all on function public.get_my_rooms() from public, anon;
grant execute on function public.get_my_rooms() to authenticated;

-- ------------------------------------------------------------
-- 4. Renaming groups (and agent groups): admins only
-- ------------------------------------------------------------
create or replace function public.rename_room(p_room_id uuid, p_name text)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_actor uuid := private.assert_admin();
  v_room rooms%rowtype;
begin
  if coalesce(trim(p_name), '') = '' then
    raise exception 'group name is required';
  end if;

  select * into v_room from rooms where id = p_room_id;
  if not found then raise exception 'room not found'; end if;
  if v_room.type not in ('group', 'agent_workspace') then
    raise exception 'only groups can be renamed';
  end if;

  update rooms set name = trim(p_name) where id = p_room_id;

  perform private.add_system_message(p_room_id, 'Group renamed to "' || trim(p_name) || '"',
    jsonb_build_object('event', 'room_renamed'));
  perform private.audit(v_actor, 'room.renamed', 'room', p_room_id, p_room_id,
    jsonb_build_object('name', trim(p_name)));
end;
$$;

notify pgrst, 'reload schema';
