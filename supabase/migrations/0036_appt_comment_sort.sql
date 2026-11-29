-- 0036 — optional comment when booking a group appointment.

drop function if exists public.create_group_appointment(uuid, text, text, text, text, date, time, text);

create or replace function public.create_group_appointment(
  p_room    uuid,
  p_first   text,
  p_last    text,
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
  v_first   text := nullif(btrim(coalesce(p_first, '')), '');
  v_last    text := nullif(btrim(coalesce(p_last, '')), '');
  v_policy  text := nullif(btrim(coalesce(p_policy, '')), '');
  v_phone   text := nullif(btrim(coalesce(p_phone, '')), '');
  v_tz      text := nullif(upper(btrim(coalesce(p_tz, ''))), '');
  v_comment text := nullif(regexp_replace(btrim(coalesce(p_comment, '')), '\s+', ' ', 'g'), '');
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
  perform private.check_group_appointment(v_first, v_last, v_policy, v_phone, p_date, p_time, v_tz);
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
  )
  returning id into v_appt_id;

  if v_comment is not null then
    insert into appointment_comments (appointment_id, room_id, author_id, body)
    values (v_appt_id, p_room, v_me, v_comment);
  end if;

  return v_msg;
end;
$$;

alter function public.create_group_appointment(uuid, text, text, text, text, date, time, text, text) owner to postgres;
revoke all on function public.create_group_appointment(uuid, text, text, text, text, date, time, text, text) from public, anon;
grant execute on function public.create_group_appointment(uuid, text, text, text, text, date, time, text, text) to authenticated;

notify pgrst, 'reload schema';
