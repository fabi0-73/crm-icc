-- Custom from/to range for the agent-group appointments list (Eastern shift_day).

create or replace function public.agent_group_appointments_range(
  p_room uuid,
  p_from date,
  p_to   date
)
returns table (
  id uuid,
  booked_on date,
  created_at timestamptz,
  policy_number text,
  client_name text,
  phone text,
  appt_date date,
  appt_time time without time zone,
  appt_tz text,
  status text,
  booked_by text,
  status_comment text
)
language sql
stable
security definer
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
    and p_from is not null
    and p_to is not null
    and p_from <= p_to
    and a.shift_day between p_from and p_to
  order by a.created_at desc
$$;

alter function public.agent_group_appointments_range(uuid, date, date) owner to postgres;
revoke all on function public.agent_group_appointments_range(uuid, date, date) from public, anon;
grant execute on function public.agent_group_appointments_range(uuid, date, date) to authenticated;

notify pgrst, 'reload schema';
