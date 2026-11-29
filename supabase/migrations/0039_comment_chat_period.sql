-- 0039 — show booking comment in chat; period filter for agent-group list;
--        let group reviewers export those appointments.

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
  v_body    text;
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

drop function if exists public.agent_group_appointments(uuid);

create or replace function public.agent_group_appointments(
  p_room uuid,
  p_period text default 'all'
) returns table (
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
    and a.shift_day between private.period_start(coalesce(nullif(p_period, ''), 'all'))
                        and private.shift_day(now())
  order by a.created_at desc
$$;

alter function public.agent_group_appointments(uuid, text) owner to postgres;
revoke all on function public.agent_group_appointments(uuid, text) from public, anon;
grant execute on function public.agent_group_appointments(uuid, text) to authenticated;

create or replace function public.appointments_export_range(p_room uuid, p_from date, p_to date)
returns table (
  shift_day date, dialer_name text, agent_name text, policy_number text,
  client_name text, phone text, appt_date date, appt_time time, appt_tz text,
  posted_by text, created_at timestamptz, from_day date, to_day date
)
language sql stable security definer
set search_path = public
as $$
  select
    a.shift_day, a.dialer_name, coalesce(a.agent_name, ''), a.policy_number,
    coalesce(
      nullif(btrim(a.client_name), ''),
      nullif(btrim(concat_ws(' ', a.client_first_name, a.client_last_name)), ''),
      a.client_name
    ),
    a.phone, a.appt_date, a.appt_time, a.appt_tz,
    coalesce(p.full_name, '') as posted_by, a.created_at,
    p_from, p_to
  from public.appointments a
  join public.messages m on m.id = a.message_id and m.deleted_at is null
  left join public.profiles p on p.id = a.created_by
  where a.room_id = p_room
    and a.shift_day between p_from and p_to
    and private.current_user_role() is not null
    and (
      a.created_by = auth.uid()
      or private.drop_box_reviewer(auth.uid())
      or private.can_review_agent_group(p_room)
    )
    and (
      private.current_user_role() = 'admin'
      or private.is_room_member(p_room, auth.uid())
    )
  order by a.created_at
$$;

alter function public.appointments_export_range(uuid, date, date) owner to postgres;

notify pgrst, 'reload schema';
