-- Agent-group calendar icon + Appointments "Today": open meetings whose
-- appt_date falls on the current US Eastern calendar day (12:00 AM → 12:00 AM).
-- Booking shift_day stays Eastern midnight for Counts/export productivity.

create or replace function public.get_my_rooms()
returns table (
  room_id uuid,
  name text,
  display_name text,
  type text,
  agent_id uuid,
  avatar_url text,
  dm_other_user_id uuid,
  last_message_at timestamptz,
  last_message_body text,
  last_message_kind text,
  last_message_sender text,
  unread_count bigint,
  appointment_count bigint,
  pinned_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    r.id,
    r.name,
    case
      when r.type = 'dm' and dm.role = 'agent' then
        trim(both from regexp_replace(
          coalesce(nullif(btrim(dm.public_name), ''), dm.full_name, 'Direct message'),
          '\s+Group$',
          '',
          'i'
        ))
      when r.type = 'dm' then
        coalesce(nullif(btrim(dm.public_name), ''), dm.full_name, 'Direct message')
      else r.name
    end,
    r.type,
    r.agent_id,
    r.avatar_url,
    dm.user_id,
    lm.created_at,
    left(lm.body, 140),
    lm.kind,
    coalesce(nullif(btrim(al.alias), ''), nullif(btrim(lp.public_name), ''), lp.full_name),
    coalesce(uc.cnt, 0),
    case when r.type = 'agent_workspace'
         then nullif((
           select count(*)
           from public.appointments a
           join public.messages am on am.id = a.message_id and am.deleted_at is null
           join public.profiles ap on ap.id = a.created_by and ap.is_active
           where a.room_id = r.id
             and a.appt_date = private.appointment_shift_day(now())
             and a.status is null
         ), 0)
    end,
    pin.pinned_at
  from public.room_members rm
  join public.rooms r on r.id = rm.room_id
  left join public.room_pins pin
    on pin.room_id = r.id and pin.user_id = auth.uid()
  left join lateral (
    select rm2.user_id, p2.full_name, p2.public_name, p2.role, p2.is_active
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
      and m.deleted_at is null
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
      and m.deleted_at is null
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
    and (
      r.type <> 'dm'
      or dm.is_active is distinct from false
    )
  order by pin.pinned_at desc nulls last,
           coalesce(lm.created_at, r.created_at) desc
$$;

alter function public.get_my_rooms() owner to postgres;
revoke all on function public.get_my_rooms() from public, anon;
grant execute on function public.get_my_rooms() to authenticated;

create or replace function public.agent_appointment_counts()
returns table (agent_id uuid, appointments bigint)
language sql stable security definer
set search_path = public
as $$
  select r.agent_id, count(a.id)
  from rooms r
  left join appointments a on a.room_id = r.id
    and a.appt_date = private.appointment_shift_day(now())
    and a.status is null
    and exists (select 1 from messages m where m.id = a.message_id and m.deleted_at is null)
    and exists (select 1 from profiles p where p.id = a.created_by and p.is_active)
  where r.type = 'agent_workspace'
    and private.can_review_agent_group(r.id)
  group by r.agent_id
$$;

alter function public.agent_appointment_counts() owner to postgres;
revoke all on function public.agent_appointment_counts() from public, anon;
grant execute on function public.agent_appointment_counts() to authenticated;

-- Appointments tab period chips use meeting date (same day as the icon).
create or replace function public.agent_group_appointments(
  p_room uuid,
  p_period text default 'all'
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
    and a.appt_date between private.appointment_period_start(coalesce(nullif(p_period, ''), 'all'))
                       and private.appointment_shift_day(now())
  order by a.created_at desc
$$;

alter function public.agent_group_appointments(uuid, text) owner to postgres;
revoke all on function public.agent_group_appointments(uuid, text) from public, anon;
grant execute on function public.agent_group_appointments(uuid, text) to authenticated;

notify pgrst, 'reload schema';
