-- 0037 — agent-group appointments use one client name.

create or replace function private.check_group_appointment(
  p_first  text,
  p_last   text,
  p_policy text,
  p_phone  text,
  p_date   date,
  p_time   time,
  p_tz     text
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := nullif(btrim(coalesce(p_first, '') || ' ' || coalesce(p_last, '')), '');
begin
  if v_name is null or p_phone is null or p_date is null or p_time is null then
    raise exception 'client name, phone, date and time are required'
      using errcode = '22023';
  end if;
  if length(regexp_replace(p_phone, '[^0-9]', '', 'g')) < 7 then
    raise exception 'that phone number is too short' using errcode = '22023';
  end if;
  if greatest(length(coalesce(p_first, '')), length(coalesce(p_last, '')), length(p_phone),
              length(coalesce(p_policy, '')), length(coalesce(p_tz, ''))) > 200 then
    raise exception 'a field is too long' using errcode = '22023';
  end if;
end;
$$;

alter function private.check_group_appointment(text, text, text, text, date, time, text) owner to postgres;

drop function if exists public.create_group_appointment(uuid, text, text, text, text, date, time, text, text);

create or replace function public.create_group_appointment(
  p_room    uuid,
  p_client  text,
  p_policy  text,
  p_phone   text,
  p_date    date,
  p_time    time,
  p_tz      text default null,
  p_comment text default null
) returns uuid
language plpgsql security definer
set search_path = public
as $$
declare
  v_me      uuid := auth.uid();
  v_client  text := nullif(regexp_replace(btrim(coalesce(p_client, '')), '\s+', ' ', 'g'), '');
  v_policy  text := nullif(btrim(coalesce(p_policy, '')), '');
  v_phone   text := nullif(btrim(coalesce(p_phone, '')), '');
  v_tz      text := nullif(upper(btrim(coalesce(p_tz, ''))), '');
  v_comment text := nullif(regexp_replace(btrim(coalesce(p_comment, '')), '\s+', ' ', 'g'), '');
  v_first   text;
  v_last    text;
  v_msg     uuid;
  v_appt_id uuid;
  v_appt    appointments%rowtype;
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

  if v_client is null then
    v_first := null;
    v_last := null;
  elsif position(' ' in v_client) > 0 then
    v_first := split_part(v_client, ' ', 1);
    v_last := nullif(btrim(substr(v_client, length(v_first) + 2)), '');
  else
    v_first := v_client;
    v_last := null;
  end if;

  perform private.check_group_appointment(v_first, coalesce(v_last, ''), v_policy, v_phone, p_date, p_time, v_tz);
  if length(coalesce(v_comment, '')) > 2000 then
    raise exception 'the comment is too long' using errcode = '22023';
  end if;

  v_appt.created_by        := v_me;
  v_appt.entered_by        := v_me;
  v_appt.shift_day         := private.shift_day(now());
  v_appt.dialer_name       := private.room_display_name(p_room, v_me);
  v_appt.agent_name        := null;
  v_appt.policy_number     := v_policy;
  v_appt.client_first_name := v_first;
  v_appt.client_last_name  := v_last;
  v_appt.client_name       := v_client;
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
    null, v_policy, v_first, v_last, v_client,
    v_phone, p_date, p_time, v_tz
  )
  returning id into v_appt_id;

  if v_comment is not null then
    insert into appointment_comments (appointment_id, room_id, author_id, body)
    values (v_appt_id, p_room, v_me, v_comment);
  end if;

  return v_msg;
end;
$$;

alter function public.create_group_appointment(uuid, text, text, text, date, time, text, text) owner to postgres;
revoke all on function public.create_group_appointment(uuid, text, text, text, date, time, text, text) from public, anon;
grant execute on function public.create_group_appointment(uuid, text, text, text, date, time, text, text) to authenticated;

drop function if exists public.update_group_appointment(uuid, text, text, text, text, date, time, text);

create or replace function public.update_group_appointment(
  p_message uuid,
  p_client  text,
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
  v_client text := nullif(regexp_replace(btrim(coalesce(p_client, '')), '\s+', ' ', 'g'), '');
  v_policy text := nullif(btrim(coalesce(p_policy, '')), '');
  v_phone  text := nullif(btrim(coalesce(p_phone, '')), '');
  v_tz     text := nullif(upper(btrim(coalesce(p_tz, ''))), '');
  v_first  text;
  v_last   text;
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

  if v_client is null then
    v_first := null;
    v_last := null;
  elsif position(' ' in v_client) > 0 then
    v_first := split_part(v_client, ' ', 1);
    v_last := nullif(btrim(substr(v_client, length(v_first) + 2)), '');
  else
    v_first := v_client;
    v_last := null;
  end if;

  perform private.check_group_appointment(v_first, coalesce(v_last, ''), v_policy, v_phone, p_date, p_time, v_tz);

  update appointments
  set policy_number = v_policy, client_first_name = v_first, client_last_name = v_last,
      client_name = v_client, phone = v_phone,
      appt_date = p_date, appt_time = p_time, appt_tz = v_tz,
      updated_at = now(), updated_by = auth.uid()
  where id = v_appt.id
  returning * into v_appt;

  update messages
  set body = private.appointment_body(v_appt), edited_at = now()
  where id = p_message;
end;
$$;

alter function public.update_group_appointment(uuid, text, text, text, date, time, text) owner to postgres;
revoke all on function public.update_group_appointment(uuid, text, text, text, date, time, text) from public, anon;
grant execute on function public.update_group_appointment(uuid, text, text, text, date, time, text) to authenticated;

drop function if exists public.agent_group_appointments(uuid);

create or replace function public.agent_group_appointments(p_room uuid)
returns table (
  id uuid, booked_on date, created_at timestamptz, policy_number text,
  client_name text, phone text, appt_date date,
  appt_time time, appt_tz text, status text, booked_by text
)
language sql stable security definer
set search_path = public
as $$
  select a.id, a.shift_day, a.created_at, a.policy_number,
         coalesce(
           nullif(btrim(a.client_name), ''),
           nullif(btrim(concat_ws(' ', a.client_first_name, a.client_last_name)), ''),
           a.client_name
         ),
         a.phone, a.appt_date, a.appt_time, a.appt_tz, a.status,
         coalesce(private.room_display_name(a.room_id, a.created_by), a.dialer_name)
  from appointments a
  join messages m on m.id = a.message_id and m.deleted_at is null
  where a.room_id = p_room
    and private.can_review_agent_group(p_room)
  order by a.created_at desc
$$;

alter function public.agent_group_appointments(uuid) owner to postgres;
revoke all on function public.agent_group_appointments(uuid) from public, anon;
grant execute on function public.agent_group_appointments(uuid) to authenticated;

notify pgrst, 'reload schema';
