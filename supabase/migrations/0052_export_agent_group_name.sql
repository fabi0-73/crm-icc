-- Agent-group appointments store agent_name as null (the group is the
-- agent). Put the group's agent into Excel/CSV so the Agjenti column is
-- filled for those rooms too.

create or replace function public.appointments_export_range(
  p_room uuid, p_from date, p_to date
)
returns table (
  shift_day     date,
  dialer_name   text,
  agent_name    text,
  policy_number text,
  client_name   text,
  phone         text,
  appt_date     date,
  appt_time     time,
  appt_tz       text,
  posted_by     text,
  created_at    timestamptz,
  from_day      date,
  to_day        date,
  status        text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    a.shift_day,
    a.dialer_name,
    coalesce(
      nullif(btrim(a.agent_name), ''),
      nullif(btrim(ag.display_name), ''),
      nullif(btrim(r.name), ''),
      ''
    ),
    a.policy_number,
    coalesce(
      nullif(btrim(a.client_name), ''),
      nullif(btrim(concat_ws(' ', a.client_first_name, a.client_last_name)), ''),
      a.client_name
    ),
    a.phone, a.appt_date, a.appt_time, a.appt_tz,
    coalesce(p.full_name, '') as posted_by, a.created_at,
    p_from, p_to,
    a.status
  from public.appointments a
  join public.messages m on m.id = a.message_id and m.deleted_at is null
  join public.rooms r on r.id = a.room_id
  left join public.agents ag on ag.id = r.agent_id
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

create or replace function public.appointments_export(
  p_room uuid, p_period text default 'today'
)
returns table (
  shift_day     date,
  dialer_name   text,
  agent_name    text,
  policy_number text,
  client_name   text,
  phone         text,
  appt_date     date,
  appt_time     time,
  appt_tz       text,
  posted_by     text,
  created_at    timestamptz,
  from_day      date,
  to_day        date,
  status        text
)
language sql
stable
security definer
set search_path = public
as $$
  select * from public.appointments_export_range(
    p_room, private.period_start(p_period), private.shift_day(now()))
$$;

revoke all on function public.appointments_export_range(uuid, date, date) from public, anon;
revoke all on function public.appointments_export(uuid, text) from public, anon;
grant execute on function public.appointments_export_range(uuid, date, date) to authenticated;
grant execute on function public.appointments_export(uuid, text) to authenticated;

notify pgrst, 'reload schema';
