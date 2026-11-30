-- Keep appointment comments when editing; never copy comments to ICC.

create or replace function public.update_group_appointment(
  p_message uuid,
  p_client text,
  p_policy text,
  p_phone text,
  p_date date,
  p_time time without time zone,
  p_tz text default null
)
returns void
language plpgsql
security definer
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
  v_body   text;
  v_note   text;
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

  perform private.check_group_appointment(
    v_first, coalesce(v_last, ''), v_policy, v_phone, p_date, p_time, v_tz);

  update appointments
  set policy_number = v_policy,
      client_first_name = v_first,
      client_last_name = v_last,
      client_name = v_client,
      phone = v_phone,
      appt_date = p_date,
      appt_time = p_time,
      appt_tz = v_tz,
      updated_at = now(),
      updated_by = auth.uid()
  where id = v_appt.id
  returning * into v_appt;

  -- Rebuild the chat body, then re-attach every existing comment so an
  -- edit never wipes notes that were already on this appointment.
  v_body := private.appointment_body(v_appt);
  for v_note in
    select c.body
    from public.appointment_comments c
    where c.appointment_id = v_appt.id
    order by c.created_at, c.id
  loop
    v_body := v_body || E'\n' || 'Comment: ' || v_note;
  end loop;

  update messages
  set body = v_body, edited_at = now()
  where id = p_message;
end;
$$;

grant execute on function public.update_group_appointment(
  uuid, text, text, text, date, time without time zone, text
) to authenticated;

create or replace function public.create_group_appointment(
  p_room uuid,
  p_client text,
  p_policy text,
  p_phone text,
  p_date date,
  p_time time without time zone,
  p_tz text default null,
  p_comment text default null,
  p_to_icc boolean default false
)
returns uuid
language plpgsql
security definer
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
  v_body    text;
  v_icc     uuid;
  v_agent   text;
  v_icc_msg uuid;
  v_icc_body text;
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

  perform private.check_group_appointment(
    v_first, coalesce(v_last, ''), v_policy, v_phone, p_date, p_time, v_tz);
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

  v_body := private.appointment_body(v_appt);
  if v_comment is not null then
    v_body := v_body || E'\n' || 'Comment: ' || v_comment;
  end if;

  insert into messages (room_id, sender_id, kind, body, metadata)
  values (p_room, v_me, 'text', v_body, jsonb_build_object('event', 'appointment'))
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

  -- Comments stay in the agent group only (never on the ICC copy).
  if v_comment is not null then
    insert into appointment_comments (appointment_id, room_id, author_id, body)
    values (v_appt_id, p_room, v_me, v_comment);
  end if;

  if coalesce(p_to_icc, false) then
    select r.id into v_icc
    from public.rooms r
    where r.appointment_form
    order by r.created_at
    limit 1;
    if v_icc is null then
      raise exception 'the ICC Appointments Group was not found' using errcode = '22023';
    end if;

    select coalesce(
             nullif(btrim(p.public_name), ''),
             nullif(btrim(regexp_replace(a.display_name, '\s+Group$', '', 'i')), ''),
             nullif(btrim(a.display_name), ''),
             'Agent'
           )
      into v_agent
    from public.rooms r
    join public.agents a on a.id = r.agent_id
    left join public.profiles p on p.id = a.user_id
    where r.id = p_room;
    if v_agent is null then
      raise exception 'this group has no agent' using errcode = '22023';
    end if;

    v_appt.agent_name := v_agent;
    -- ICC post: appointment fields only — no Comment line, no comment rows.
    v_icc_body := private.appointment_body(v_appt);

    insert into messages (room_id, sender_id, kind, body, metadata)
    values (
      v_icc, v_me, 'text', v_icc_body,
      jsonb_build_object('event', 'appointment', 'from_agent_group', p_room)
    )
    returning id into v_icc_msg;

    insert into appointments (
      room_id, message_id, created_by, entered_by, shift_day, dialer_name,
      agent_name, policy_number, client_first_name, client_last_name, client_name,
      phone, appt_date, appt_time, appt_tz
    ) values (
      v_icc, v_icc_msg, v_me, v_me, v_appt.shift_day, v_appt.dialer_name,
      v_agent, v_policy, v_first, v_last, v_client,
      v_phone, p_date, p_time, v_tz
    );
  end if;

  return v_msg;
end;
$$;

grant execute on function public.create_group_appointment(
  uuid, text, text, text, date, time without time zone, text, text, boolean
) to authenticated;
