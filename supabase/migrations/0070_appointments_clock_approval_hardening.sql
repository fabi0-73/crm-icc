-- 0070: Appointment booking_note (stop deleting thread comments), ICC link
-- columns, export status_comment + owner on drop-box export, clock roster
-- fix, call-approval unique pending, owner on delete/background, search
-- escape, softer clock totals rounding.
-- Online-safe: ADD COLUMN, CREATE OR REPLACE, small unique index after cleanup.

-- ---------- booking note separate from thread comments ----------
alter table public.appointments
  add column if not exists booking_note text,
  add column if not exists icc_appointment_id uuid references public.appointments (id) on delete set null,
  add column if not exists icc_message_id uuid references public.messages (id) on delete set null;

-- One-time: copy oldest comment into booking_note when empty (does not delete comments).
update public.appointments a
set booking_note = c.body
from (
  select distinct on (appointment_id) appointment_id, body
  from public.appointment_comments
  order by appointment_id, created_at, id
) c
where c.appointment_id = a.id
  and a.booking_note is null
  and a.room_id in (select id from public.rooms where type = 'agent_workspace');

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
    a.booking_note as comment
  from appointments a
  join messages m on m.id = a.message_id and m.deleted_at is null
  where a.message_id = p_message
    and private.can_edit_form_post(a.room_id, a.created_by)
$$;

alter function public.appointment_for_message(uuid) owner to postgres;
revoke all on function public.appointment_for_message(uuid) from public, anon;
grant execute on function public.appointment_for_message(uuid) to authenticated;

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
  v_icc      appointments%rowtype;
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
      booking_note = v_comment,
      updated_at = now(),
      updated_by = auth.uid()
  where id = v_appt.id
  returning * into v_appt;

  -- Never delete thread comments. Rebuild chat from booking_note + comments.
  v_body := private.appointment_body(v_appt);
  if v_appt.booking_note is not null then
    v_body := v_body || E'\n' || 'Comment: ' || v_appt.booking_note;
  end if;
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

  -- Keep the ICC copy in sync when linked.
  if v_appt.icc_appointment_id is not null then
    update appointments
    set policy_number = v_policy,
        client_first_name = v_first,
        client_last_name = v_last,
        client_name = v_client,
        phone = v_phone,
        appt_date = p_date,
        appt_time = p_time,
        appt_tz = v_tz,
        status = v_appt.status,
        status_comment = v_appt.status_comment,
        updated_at = now(),
        updated_by = auth.uid()
    where id = v_appt.icc_appointment_id
    returning * into v_icc;

    if v_appt.icc_message_id is not null and v_icc.id is not null then
      update messages
      set body = private.appointment_body(v_icc), edited_at = now()
      where id = v_appt.icc_message_id and deleted_at is null;
    end if;
  end if;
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

-- Recreate create_group_appointment with booking_note + ICC link ids.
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
  v_icc_appt uuid;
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
    phone, appt_date, appt_time, appt_tz, booking_note
  ) values (
    p_room, v_msg, v_me, v_me, v_appt.shift_day, v_appt.dialer_name,
    null, v_policy, v_first, v_last, v_client,
    v_phone, p_date, p_time, v_tz, v_comment
  )
  returning id into v_appt_id;

  -- Thread comments are separate; do not also insert booking_note as a comment.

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
    )
    returning id into v_icc_appt;

    update appointments
    set icc_appointment_id = v_icc_appt, icc_message_id = v_icc_msg
    where id = v_appt_id;
  end if;

  return v_msg;
end;
$$;

grant execute on function public.create_group_appointment(
  uuid, text, text, text, date, time without time zone, text, text, boolean
) to authenticated;

-- Sync status to ICC copy when set on agent-group row.
create or replace function public.set_appointment_status(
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
  v_icc     uuid;
begin
  select a.room_id, a.icc_appointment_id into v_room, v_icc
  from appointments a where a.id = p_id;
  if v_room is null then
    raise exception 'appointment not found' using errcode = 'P0002';
  end if;
  if not private.can_review_agent_group(v_room) then
    raise exception 'only reviewers can set the status' using errcode = '42501';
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

  if v_icc is not null then
    update appointments
    set status = v_status,
        status_comment = v_comment,
        status_updated_at = now(),
        status_updated_by = auth.uid()
    where id = v_icc;
  end if;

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

-- Export: status_comment + owner on non-agent rooms
drop function if exists public.appointments_export_range(uuid, date, date);

create function public.appointments_export_range(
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
  status        text,
  status_comment text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    a.shift_day,
    coalesce(
      private.room_display_name(a.room_id, a.created_by),
      a.dialer_name
    ),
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
    a.status,
    a.status_comment
  from public.appointments a
  join public.messages m on m.id = a.message_id and m.deleted_at is null
  join public.rooms r on r.id = a.room_id
  left join public.agents ag on ag.id = r.agent_id
  left join public.profiles p on p.id = a.created_by
  where a.room_id = p_room
    and a.shift_day between p_from and p_to
    and (
      (
        r.type = 'agent_workspace'
        and private.current_user_role() in ('admin', 'owner', 'manager')
        and (
          private.current_user_role() in ('admin', 'owner')
          or private.is_room_member(p_room, auth.uid())
          or exists (
            select 1 from public.agent_managers am
            where am.agent_id = r.agent_id and am.manager_id = auth.uid()
          )
        )
      )
      or (
        r.type is distinct from 'agent_workspace'
        and private.current_user_role() is not null
        and (
          a.created_by = auth.uid()
          or private.drop_box_reviewer(auth.uid())
          or private.can_review_agent_group(p_room)
        )
        and (
          private.current_user_role() in ('admin', 'owner')
          or private.is_room_member(p_room, auth.uid())
        )
      )
    )
  order by a.created_at
$$;

alter function public.appointments_export_range(uuid, date, date) owner to postgres;
revoke all on function public.appointments_export_range(uuid, date, date) from public, anon;
grant execute on function public.appointments_export_range(uuid, date, date) to authenticated;

-- Return type gains status_comment — must drop before recreate.
drop function if exists public.appointments_export(uuid, text);

create function public.appointments_export(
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
  status        text,
  status_comment text
)
language sql
stable
security definer
set search_path = public
as $$
  select * from public.appointments_export_range(
    p_room, private.period_start(p_period), private.shift_day(now()))
$$;

alter function public.appointments_export(uuid, text) owner to postgres;
revoke all on function public.appointments_export(uuid, text) from public, anon;
grant execute on function public.appointments_export(uuid, text) to authenticated;

-- Clock roster: in if any current membership has no row or clocked_in true
create or replace function public.list_staff_clock(
  p_period text default 'today',
  p_day date default null
)
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  role text,
  clocked_in boolean,
  work_status text,
  clocked_rooms text[],
  last_clock_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_period text := lower(btrim(coalesce(p_period, 'today')));
  v_from date;
  v_to date;
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  if v_period = 'custom' then
    if p_day is null then
      raise exception 'pick a date' using errcode = '22023';
    end if;
    v_from := p_day;
    v_to := p_day;
  elsif v_period = 'all' then
    v_from := '2000-01-01'::date;
    v_to := private.shift_day(now());
  elsif v_period in ('today', 'week', 'month') then
    v_from := private.period_start(v_period);
    v_to := private.shift_day(now());
  else
    raise exception 'unknown period' using errcode = '22023';
  end if;

  return query
  select
    p.id,
    p.full_name,
    p.public_name,
    p.role,
    exists (
      select 1
      from public.room_members rm
      join public.rooms r on r.id = rm.room_id and r.type = 'agent_workspace'
      left join public.staff_clock c
        on c.user_id = p.id and c.room_id = rm.room_id
      where rm.user_id = p.id
        and coalesce(c.clocked_in, true)
    ),
    coalesce(s.status, 'off_work'),
    coalesce((
      select array_agg(x.name order by x.name)
      from (
        select distinct r.name
        from public.room_members rm
        join public.rooms r on r.id = rm.room_id and r.type = 'agent_workspace'
        left join public.staff_clock c
          on c.user_id = p.id and c.room_id = rm.room_id
        where rm.user_id = p.id
          and coalesce(c.clocked_in, true)
      ) x
    ), '{}'::text[]),
    coalesce(
      (
        select max(e.created_at)
        from public.staff_clock_events e
        where e.user_id = p.id
      ),
      (
        select max(c.updated_at)
        from public.staff_clock c
        where c.user_id = p.id
      )
    )
  from public.profiles p
  left join public.assistant_work_status s on s.user_id = p.id
  where p.is_active
    and p.role in ('assistant', 'manager')
  order by p.role, p.full_name;
end;
$$;

revoke all on function public.list_staff_clock(text, date) from public, anon;
grant execute on function public.list_staff_clock(text, date) to authenticated;

-- Call approval: expire older duplicate pending, then unique index
update public.call_approval_requests r
set status = 'expired',
    decided_at = coalesce(r.decided_at, now())
where r.status = 'pending'
  and r.id not in (
    select distinct on (agent_user_id) id
    from public.call_approval_requests
    where status = 'pending'
    order by agent_user_id, created_at desc
  );

create unique index if not exists call_approval_one_pending_per_agent
  on public.call_approval_requests (agent_user_id)
  where status = 'pending';

-- Owner on background + delete
create or replace function public.set_room_background(
  p_room_id uuid,
  p_background_url text
)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_actor uuid := private.assert_staff();
  v_actor_role text := private.current_user_role();
  v_room rooms%rowtype;
  v_url text := nullif(btrim(coalesce(p_background_url, '')), '');
begin
  select * into v_room from rooms where id = p_room_id;
  if not found then
    raise exception 'room not found';
  end if;
  if v_room.type <> 'group' then
    raise exception 'only group chats can have a background';
  end if;
  if not (
    v_actor_role in ('admin', 'owner')
    or private.is_room_admin(p_room_id, v_actor)
  ) then
    raise exception 'only group admins or an admin can change the chat background'
      using errcode = '42501';
  end if;
  if v_url is not null and char_length(v_url) > 2000 then
    raise exception 'background url is too long';
  end if;

  update public.rooms
  set background_url = v_url
  where id = p_room_id;

  perform private.audit(
    v_actor, 'room.background', 'room', p_room_id, p_room_id, '{}'::jsonb
  );
end;
$$;

revoke execute on function public.set_room_background(uuid, text) from public, anon;
grant execute on function public.set_room_background(uuid, text) to authenticated;

create or replace function public.delete_message(p_id uuid)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_actor uuid := private.assert_staff();
  v_actor_role text := private.current_user_role();
  v_msg messages%rowtype;
begin
  select * into v_msg from messages where id = p_id;
  if not found then raise exception 'message not found'; end if;
  if v_msg.kind = 'system' then raise exception 'system messages cannot be deleted'; end if;
  if not (
    v_msg.sender_id = v_actor
    or v_actor_role in ('admin', 'owner', 'manager')
    or private.is_room_admin(v_msg.room_id, v_actor)
  ) then
    raise exception 'you cannot delete this message' using errcode = '42501';
  end if;

  if v_msg.attachment_path is not null then
    delete from storage.objects
    where bucket_id = 'attachments' and name = v_msg.attachment_path
      and owner = v_msg.sender_id;
  end if;

  update messages set deleted_at = now(), body = '', metadata = null where id = p_id;
end;
$$;

-- Escape LIKE wildcards in appointment desk search (same return shape as 0048)
create or replace function public.search_appointments_for_desk(
  p_query text,
  p_limit int default 40
)
returns table (
  message_id uuid,
  room_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with q as (
    select
      nullif(btrim(p_query), '') as term,
      greatest(1, least(coalesce(p_limit, 40), 100)) as lim
  ),
  esc as (
    select
      case
        when q.term is null then null
        else
          '%' || replace(replace(replace(q.term, E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') || '%'
      end as like_pat,
      q.lim
    from q
  )
  select m.id, m.room_id, m.sender_id, m.body, m.created_at
  from public.appointments a
  join public.messages m on m.id = a.message_id and m.deleted_at is null
  join public.room_members rm on rm.room_id = a.room_id and rm.user_id = auth.uid()
  cross join esc
  where esc.like_pat is not null
    and length((select term from q)) >= 2
    and (
      a.client_name ilike esc.like_pat escape '\'
      or coalesce(a.client_first_name, '') ilike esc.like_pat escape '\'
      or coalesce(a.client_last_name, '') ilike esc.like_pat escape '\'
      or a.phone ilike esc.like_pat escape '\'
      or coalesce(a.policy_number, '') ilike esc.like_pat escape '\'
    )
    and (
      private.drop_box_reviewer(auth.uid())
      or not exists (
        select 1 from public.rooms r
        where r.id = a.room_id and r.own_messages_only
      )
      or m.sender_id = auth.uid()
      or m.sender_id is null
    )
    and (
      rm.can_view_history_from is null
      or m.created_at >= rm.can_view_history_from
    )
  order by m.created_at desc
  limit (select lim from esc);
$$;

alter function public.search_appointments_for_desk(text, int) owner to postgres;
revoke all on function public.search_appointments_for_desk(text, int) from public, anon;
grant execute on function public.search_appointments_for_desk(text, int) to authenticated;

notify pgrst, 'reload schema';
