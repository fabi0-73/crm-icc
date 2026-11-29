-- Assistant work status, personal room pins, dual-publish to ICC, export status.

-- ---------------------------------------------------------------------------
-- 1. Assistant status (Working / Break / Off Work) + minute totals
-- ---------------------------------------------------------------------------

create table if not exists public.assistant_work_status (
  user_id          uuid primary key references public.profiles (id) on delete cascade,
  status           text not null default 'off_work'
                   check (status in ('working', 'break', 'off_work')),
  status_since     timestamptz not null default now(),
  working_minutes  integer not null default 0 check (working_minutes >= 0),
  break_minutes    integer not null default 0 check (break_minutes >= 0),
  minutes_day      date not null default (private.shift_day(now())),
  updated_at       timestamptz not null default now()
);

alter table public.assistant_work_status enable row level security;

drop policy if exists assistant_work_status_select on public.assistant_work_status;
create policy assistant_work_status_select on public.assistant_work_status
  for select using (
    user_id = auth.uid()
    or private.current_user_role() in ('admin', 'manager')
  );

-- No direct writes; RPCs only.
revoke insert, update, delete on public.assistant_work_status from authenticated, anon;
grant select on public.assistant_work_status to authenticated;

create or replace function private.ensure_assistant_work_row(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.assistant_work_status (user_id)
  values (p_user)
  on conflict (user_id) do nothing;
end;
$$;

create or replace function private.flush_assistant_status(p_user uuid)
returns public.assistant_work_status
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.assistant_work_status;
  v_day date := private.shift_day(now());
  v_mins integer;
begin
  perform private.ensure_assistant_work_row(p_user);
  select * into v_row from public.assistant_work_status where user_id = p_user for update;

  if v_row.minutes_day is distinct from v_day then
    v_row.working_minutes := 0;
    v_row.break_minutes := 0;
    v_row.minutes_day := v_day;
  end if;

  v_mins := greatest(0, floor(extract(epoch from (now() - v_row.status_since)) / 60.0)::integer);

  if v_row.status = 'working' then
    v_row.working_minutes := v_row.working_minutes + v_mins;
  elsif v_row.status = 'break' then
    v_row.break_minutes := v_row.break_minutes + v_mins;
  end if;

  v_row.status_since := now();
  v_row.updated_at := now();

  update public.assistant_work_status set
    status = v_row.status,
    status_since = v_row.status_since,
    working_minutes = v_row.working_minutes,
    break_minutes = v_row.break_minutes,
    minutes_day = v_row.minutes_day,
    updated_at = v_row.updated_at
  where user_id = p_user;

  return v_row;
end;
$$;

create or replace function public.set_assistant_status(p_status text)
returns public.assistant_work_status
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_status text := lower(btrim(coalesce(p_status, '')));
  v_row public.assistant_work_status;
begin
  if v_me is null or private.current_user_role() <> 'assistant' then
    raise exception 'only assistants can set this status' using errcode = '42501';
  end if;
  if v_status not in ('working', 'break', 'off_work') then
    raise exception 'status must be Working, Break, or Off Work' using errcode = '22023';
  end if;

  v_row := private.flush_assistant_status(v_me);
  update public.assistant_work_status set
    status = v_status,
    status_since = now(),
    updated_at = now()
  where user_id = v_me
  returning * into v_row;

  return v_row;
end;
$$;

create or replace function public.assistant_went_offline()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or private.current_user_role() is distinct from 'assistant' then
    return;
  end if;
  perform public.set_assistant_status('off_work');
end;
$$;

create or replace function public.get_my_assistant_status()
returns table (
  status text,
  status_since timestamptz,
  working_minutes integer,
  break_minutes integer,
  minutes_day date
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_row public.assistant_work_status;
  v_day date := private.shift_day(now());
  v_mins integer;
  v_working integer;
  v_break integer;
begin
  if v_me is null or private.current_user_role() <> 'assistant' then
    return;
  end if;
  perform private.ensure_assistant_work_row(v_me);
  select * into v_row from public.assistant_work_status where user_id = v_me;

  v_working := v_row.working_minutes;
  v_break := v_row.break_minutes;
  if v_row.minutes_day is distinct from v_day then
    v_working := 0;
    v_break := 0;
  end if;
  v_mins := greatest(0, floor(extract(epoch from (now() - v_row.status_since)) / 60.0)::integer);
  if v_row.minutes_day is not distinct from v_day then
    if v_row.status = 'working' then v_working := v_working + v_mins;
    elsif v_row.status = 'break' then v_break := v_break + v_mins;
    end if;
  elsif v_row.status = 'working' then
    v_working := v_mins;
  elsif v_row.status = 'break' then
    v_break := v_mins;
  end if;

  return query select v_row.status, v_row.status_since, v_working, v_break, v_day;
end;
$$;

create or replace function public.list_assistant_statuses()
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  status text,
  status_since timestamptz,
  working_minutes integer,
  break_minutes integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_day date := private.shift_day(now());
begin
  if private.current_user_role() not in ('admin', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  return query
  select
    p.id,
    p.full_name,
    p.public_name,
    coalesce(s.status, 'off_work'),
    coalesce(s.status_since, p.created_at),
    case
      when s.user_id is null then 0
      when s.minutes_day is distinct from v_day then
        case when s.status = 'working'
          then greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
          else 0 end
      when s.status = 'working' then
        s.working_minutes + greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
      else coalesce(s.working_minutes, 0)
    end,
    case
      when s.user_id is null then 0
      when s.minutes_day is distinct from v_day then
        case when s.status = 'break'
          then greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
          else 0 end
      when s.status = 'break' then
        s.break_minutes + greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
      else coalesce(s.break_minutes, 0)
    end
  from public.profiles p
  left join public.assistant_work_status s on s.user_id = p.id
  where p.role = 'assistant' and p.is_active
  order by p.full_name;
end;
$$;

grant execute on function public.set_assistant_status(text) to authenticated;
grant execute on function public.assistant_went_offline() to authenticated;
grant execute on function public.get_my_assistant_status() to authenticated;
grant execute on function public.list_assistant_statuses() to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Personal group pins
-- ---------------------------------------------------------------------------

create table if not exists public.room_pins (
  user_id   uuid not null references public.profiles (id) on delete cascade,
  room_id   uuid not null references public.rooms (id) on delete cascade,
  pinned_at timestamptz not null default now(),
  primary key (user_id, room_id)
);

create index if not exists room_pins_user_idx on public.room_pins (user_id, pinned_at desc);

alter table public.room_pins enable row level security;

drop policy if exists room_pins_select on public.room_pins;
create policy room_pins_select on public.room_pins
  for select using (user_id = auth.uid());

drop policy if exists room_pins_insert on public.room_pins;
create policy room_pins_insert on public.room_pins
  for insert with check (
    user_id = auth.uid()
    and private.current_user_role() is not null
    and private.is_room_member(room_id, auth.uid())
  );

drop policy if exists room_pins_delete on public.room_pins;
create policy room_pins_delete on public.room_pins
  for delete using (user_id = auth.uid());

create or replace function public.set_room_pinned(p_room uuid, p_pinned boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or private.current_user_role() is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  if not private.is_room_member(p_room, v_me) then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.rooms r
    where r.id = p_room and r.type in ('group', 'agent_workspace')
  ) then
    raise exception 'only groups can be pinned' using errcode = '22023';
  end if;

  if p_pinned then
    insert into public.room_pins (user_id, room_id)
    values (v_me, p_room)
    on conflict (user_id, room_id) do update set pinned_at = now();
  else
    delete from public.room_pins where user_id = v_me and room_id = p_room;
  end if;
end;
$$;

grant execute on function public.set_room_pinned(uuid, boolean) to authenticated;

drop function if exists public.get_my_rooms();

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
    case when r.type = 'dm'
         then coalesce(nullif(btrim(dm.public_name), ''), dm.full_name, 'Direct message')
         else r.name end,
    r.type,
    r.agent_id,
    r.avatar_url,
    dm.user_id,
    lm.created_at,
    left(lm.body, 140),
    lm.kind,
    coalesce(nullif(btrim(al.alias), ''), nullif(btrim(lp.public_name), ''), lp.full_name),
    coalesce(uc.cnt, 0),
    case when r.type = 'agent_workspace' and private.drop_box_reviewer(auth.uid())
         then (select count(*) from public.appointments a
               join public.messages am on am.id = a.message_id and am.deleted_at is null
               where a.room_id = r.id)
    end,
    pin.pinned_at
  from public.room_members rm
  join public.rooms r on r.id = rm.room_id
  left join public.room_pins pin
    on pin.room_id = r.id and pin.user_id = auth.uid()
  left join lateral (
    select rm2.user_id, p2.full_name, p2.public_name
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
  order by pin.pinned_at desc nulls last,
           coalesce(lm.created_at, r.created_at) desc
$$;

grant execute on function public.get_my_rooms() to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Publish agent-group appointments also to ICC Appointments Group
-- ---------------------------------------------------------------------------

drop function if exists public.create_group_appointment(uuid, text, text, text, date, time without time zone, text, text);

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
    if v_comment is not null then
      v_icc_body := v_icc_body || E'\n' || 'Comment: ' || v_comment;
    end if;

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

-- ---------------------------------------------------------------------------
-- 4. Export includes appointment status
-- ---------------------------------------------------------------------------

drop function if exists public.appointments_export(uuid, text);
drop function if exists public.appointments_export_range(uuid, date, date);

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
    a.shift_day, a.dialer_name, coalesce(a.agent_name, ''), a.policy_number,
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

grant execute on function public.appointments_export_range(uuid, date, date) to authenticated;
grant execute on function public.appointments_export(uuid, text) to authenticated;

do $$
begin
  begin
    alter publication supabase_realtime add table public.assistant_work_status;
  exception when duplicate_object then
    null;
  end;
end $$;
