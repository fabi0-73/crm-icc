-- 0062: When editing an agent-group appointment, allow adding or changing
-- the booking comment (same optional note used on create).

drop function if exists public.appointment_for_message(uuid);

create function public.appointment_for_message(p_message uuid)
returns table (
  agent_name text,
  policy_number text,
  client_name text,
  phone text,
  appt_date date,
  appt_time time,
  appt_tz text,
  dialer_name text,
  shift_day date,
  client_first_name text,
  client_last_name text,
  comment text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    a.agent_name,
    a.policy_number,
    a.client_name,
    a.phone,
    a.appt_date,
    a.appt_time,
    a.appt_tz,
    a.dialer_name,
    a.shift_day,
    a.client_first_name,
    a.client_last_name,
    (
      select c.body
      from public.appointment_comments c
      where c.appointment_id = a.id
      order by c.created_at, c.id
      limit 1
    ) as comment
  from appointments a
  join messages m on m.id = a.message_id and m.deleted_at is null
  where a.message_id = p_message
    and private.can_edit_form_post(a.room_id, a.created_by)
$$;

alter function public.appointment_for_message(uuid) owner to postgres;
revoke all on function public.appointment_for_message(uuid) from public, anon;
grant execute on function public.appointment_for_message(uuid) to authenticated;

drop function if exists public.update_group_appointment(
  uuid, text, text, text, date, time without time zone, text
);

create or replace function public.update_group_appointment(
  p_message uuid,
  p_client text,
  p_policy text,
  p_phone text,
  p_date date,
  p_time time without time zone,
  p_tz text default null,
  p_comment text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_appt     appointments%rowtype;
  v_client   text := nullif(regexp_replace(btrim(coalesce(p_client, '')), '\s+', ' ', 'g'), '');
  v_policy   text := nullif(btrim(coalesce(p_policy, '')), '');
  v_phone    text := nullif(btrim(coalesce(p_phone, '')), '');
  v_tz       text := nullif(upper(btrim(coalesce(p_tz, ''))), '');
  v_comment  text := nullif(regexp_replace(btrim(coalesce(p_comment, '')), '\s+', ' ', 'g'), '');
  v_first    text;
  v_last     text;
  v_body     text;
  v_note     text;
  v_first_id uuid;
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
  if length(coalesce(v_comment, '')) > 2000 then
    raise exception 'the comment is too long' using errcode = '22023';
  end if;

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

  -- Sync the booking comment (oldest row) with the edit form.
  select c.id into v_first_id
  from public.appointment_comments c
  where c.appointment_id = v_appt.id
  order by c.created_at, c.id
  limit 1;

  if v_comment is null then
    if v_first_id is not null then
      delete from public.appointment_comments where id = v_first_id;
    end if;
  elsif v_first_id is null then
    insert into public.appointment_comments (appointment_id, room_id, author_id, body)
    values (v_appt.id, v_appt.room_id, auth.uid(), v_comment);
  else
    update public.appointment_comments
    set body = v_comment
    where id = v_first_id;
  end if;

  -- Rebuild the chat body, then re-attach every remaining comment.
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

alter function public.update_group_appointment(
  uuid, text, text, text, date, time without time zone, text, text
) owner to postgres;
revoke all on function public.update_group_appointment(
  uuid, text, text, text, date, time without time zone, text, text
) from public, anon;
grant execute on function public.update_group_appointment(
  uuid, text, text, text, date, time without time zone, text, text
) to authenticated;

notify pgrst, 'reload schema';
