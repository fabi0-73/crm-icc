-- 0066: "Other" appointment status. Choosing it requires a comment that
-- is stored on the appointment and returned with the agent-group list.

alter table public.appointments
  add column if not exists status_comment text;

alter table public.appointments drop constraint if exists appointments_status_check;
alter table public.appointments add constraint appointments_status_check check (
  status is null or status in (
    'Show No-Sale', 'Show-Sale', 'No Show', 'Rescheduled',
    'Lapsed', 'Canceled', 'Do Not Call', 'Other'
  )
);

alter table public.appointments drop constraint if exists appointments_status_comment_check;
alter table public.appointments add constraint appointments_status_comment_check check (
  (
    status is distinct from 'Other'
    and status_comment is null
  )
  or (
    status = 'Other'
    and status_comment is not null
    and char_length(btrim(status_comment)) between 1 and 2000
  )
);

drop function if exists public.set_appointment_status(uuid, text);

create function public.set_appointment_status(
  p_id uuid,
  p_status text,
  p_comment text default null
) returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_room    uuid;
  v_status  text := nullif(btrim(coalesce(p_status, '')), '');
  v_comment text := nullif(btrim(coalesce(p_comment, '')), '');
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
    'Lapsed', 'Canceled', 'Do Not Call', 'Other'
  ) then
    raise exception 'unknown status' using errcode = '22023';
  end if;
  if v_status = 'Other' then
    if v_comment is null then
      raise exception 'a comment is required for this status' using errcode = '22023';
    end if;
    if char_length(v_comment) > 2000 then
      raise exception 'the comment is too long' using errcode = '22023';
    end if;
  else
    v_comment := null;
  end if;

  update appointments
  set status = v_status,
      status_comment = v_comment,
      status_updated_at = now(),
      status_updated_by = auth.uid()
  where id = p_id;

  perform private.audit(auth.uid(), 'appointment.status_set', 'appointment', p_id, v_room,
    case
      when v_status = 'Other' then jsonb_build_object('status', v_status, 'comment', v_comment)
      else jsonb_build_object('status', v_status)
    end);
end;
$$;

alter function public.set_appointment_status(uuid, text, text) owner to postgres;
revoke all on function public.set_appointment_status(uuid, text, text) from public, anon;
grant execute on function public.set_appointment_status(uuid, text, text) to authenticated;

drop function if exists public.agent_group_appointments(uuid, text);

create function public.agent_group_appointments(
  p_room uuid,
  p_period text default 'all'
) returns table (
  id uuid, booked_on date, created_at timestamptz, policy_number text,
  client_name text, phone text, appt_date date,
  appt_time time, appt_tz text, status text, booked_by text,
  status_comment text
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
         coalesce(private.room_display_name(a.room_id, a.created_by), a.dialer_name),
         a.status_comment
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

notify pgrst, 'reload schema';
