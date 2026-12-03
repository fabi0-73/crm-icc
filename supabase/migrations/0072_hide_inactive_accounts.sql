-- 0072: Hide deactivated accounts from chat lists, DM pickers, and
-- appointment counts. Server-side only — clients never receive those rows.

-- ---------- Conversation list: hide DMs with an inactive other person ----------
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
             and a.shift_day = private.shift_day(now())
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
    and not (
      r.type = 'dm'
      and rm.can_view_history_from is not null
      and lm.created_at is null
    )
    -- Disabled accounts never appear in the chat list.
    and not (r.type = 'dm' and coalesce(dm.is_active, false) = false)
  order by pin.pinned_at desc nulls last,
           coalesce(lm.created_at, r.created_at) desc
$$;

alter function public.get_my_rooms() owner to postgres;
revoke all on function public.get_my_rooms() from public, anon;
grant execute on function public.get_my_rooms() to authenticated;

-- ---------- DM picker: only active people the caller may message ----------
create or replace function public.list_dm_candidates()
returns table (
  id uuid,
  full_name text,
  public_name text,
  role text
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
begin
  if v_me is null or v_role is null then
    return;
  end if;

  if v_role = 'under_agent' then
    return query
    select p.id, p.full_name, p.public_name, p.role::text
    from public.profiles p
    where p.is_active
      and p.id <> v_me
      and (
        p.role in ('admin', 'manager', 'owner')
        or (
          p.role = 'agent'
          and exists (
            select 1
            from public.assignments a
            join public.agents ag on ag.id = a.agent_id
            where a.assistant_id = v_me
              and a.removed_at is null
              and ag.user_id = p.id
          )
        )
      )
    order by p.full_name;
    return;
  end if;

  if v_role in ('agent', 'leader') then
    return query
    select p.id, p.full_name, p.public_name, p.role::text
    from public.profiles p
    where p.is_active
      and p.id <> v_me
      and p.role in ('admin', 'manager', 'owner')
    order by p.full_name;
    return;
  end if;

  -- admin / owner / manager / assistant (and any other staff with DM rights)
  return query
  select p.id, p.full_name, p.public_name, p.role::text
  from public.profiles p
  where p.is_active
    and p.id <> v_me
    and p.role in ('admin', 'manager', 'assistant', 'owner')
  order by p.full_name;
end;
$$;

alter function public.list_dm_candidates() owner to postgres;
revoke all on function public.list_dm_candidates() from public, anon;
grant execute on function public.list_dm_candidates() to authenticated;

-- ---------- Counts: never credit deactivated bookers ----------
create or replace function public.appointment_breakdown_range(
  p_room uuid,
  p_from date,
  p_to   date
)
returns table (
  dialer_id    uuid,
  dialer_name  text,
  agent_name   text,
  appointments bigint,
  from_day     date,
  to_day       date
)
language sql stable security definer
set search_path = public
as $$
  with firsts as (
    select distinct on (
      a.shift_day,
      right(regexp_replace(a.phone, '[^0-9]', '', 'g'), 10)
        || '|' || a.appt_date::text || '|' || lower(btrim(a.client_name))
    )
      a.created_by, a.agent_name
    from public.appointments a
    join public.messages m on m.id = a.message_id and m.deleted_at is null
    join public.profiles bp on bp.id = a.created_by and bp.is_active
    where a.room_id = p_room
      and a.shift_day between p_from and p_to
    order by
      a.shift_day,
      right(regexp_replace(a.phone, '[^0-9]', '', 'g'), 10)
        || '|' || a.appt_date::text || '|' || lower(btrim(a.client_name)),
      a.created_at
  )
  select
    f.created_by,
    coalesce(nullif(btrim(p.public_name), ''), p.full_name),
    f.agent_name,
    count(*),
    p_from,
    p_to
  from firsts f
  join public.profiles p on p.id = f.created_by and p.is_active
  where p_from <= p_to
    and private.current_user_role() is not null
    and (private.current_user_role() in ('admin', 'owner')
         or private.is_room_member(p_room, auth.uid()))
    and (private.drop_box_reviewer(auth.uid()) or f.created_by = auth.uid())
  group by f.created_by, p.public_name, p.full_name, f.agent_name
  order by count(*) desc, 2, 3
$$;

alter function public.appointment_breakdown_range(uuid, date, date) owner to postgres;
revoke all on function public.appointment_breakdown_range(uuid, date, date) from public, anon;
grant execute on function public.appointment_breakdown_range(uuid, date, date) to authenticated;

create or replace function public.room_post_counts_range(
  p_room uuid,
  p_from date,
  p_to   date
)
returns table (
  user_id uuid,
  person text,
  appointments bigint,
  other_posts bigint,
  from_day date,
  to_day date
)
language sql stable security definer
set search_path = public
as $$
  with posts as (
    select
      m.id,
      m.sender_id,
      m.created_at,
      coalesce(a.shift_day, private.shift_day(m.created_at)) as d,
      (a.id is not null or private.looks_like_appointment(m.body)) as is_appt,
      case
        when a.id is not null then
          right(regexp_replace(a.phone, '[^0-9]', '', 'g'), 10)
          || '|' || a.appt_date::text || '|' || lower(btrim(a.client_name))
        else private.phone_key(m.body)
      end as client_key
    from public.messages m
    left join public.appointments a on a.message_id = m.id
    join public.profiles sp on sp.id = m.sender_id and sp.is_active
    where m.room_id = p_room
      and m.sender_id is not null
      and m.deleted_at is null
      and coalesce(a.shift_day, private.shift_day(m.created_at)) between p_from and p_to
  ),
  firsts as (
    select distinct on (d, coalesce(client_key, id::text)) id
    from posts
    where is_appt
    order by d, coalesce(client_key, id::text), created_at
  ),
  per as (
    select
      sender_id,
      count(*) filter (where id in (select id from firsts)) as appts,
      count(*) filter (where not is_appt) as other
    from posts
    group by sender_id
  ),
  people as (
    select rm.user_id
    from public.room_members rm
    join public.profiles mp on mp.id = rm.user_id and mp.is_active
    where rm.room_id = p_room
    union
    select sender_id from per
  )
  select
    pp.user_id,
    coalesce(nullif(btrim(p.public_name), ''), p.full_name) as person,
    coalesce(per.appts, 0) as appointments,
    coalesce(per.other, 0) as other_posts,
    p_from,
    p_to
  from people pp
  join public.profiles p on p.id = pp.user_id and p.is_active
  left join per on per.sender_id = pp.user_id
  where p_from <= p_to
    and private.current_user_role() is not null
    and (
      exists (
        select 1 from public.room_members me
        where me.room_id = p_room and me.user_id = auth.uid()
      )
      or private.current_user_role() in ('admin', 'owner')
    )
    and (
      private.drop_box_reviewer(auth.uid())
      or pp.user_id = auth.uid()
    )
  order by appointments desc, other_posts desc, person asc
$$;

alter function public.room_post_counts_range(uuid, date, date) owner to postgres;
revoke all on function public.room_post_counts_range(uuid, date, date) from public, anon;
grant execute on function public.room_post_counts_range(uuid, date, date) to authenticated;

create or replace function public.agent_appointment_counts()
returns table (agent_id uuid, appointments bigint)
language sql stable security definer
set search_path = public
as $$
  select r.agent_id, count(a.id)
  from rooms r
  left join appointments a on a.room_id = r.id
    and a.shift_day = private.shift_day(now())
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

notify pgrst, 'reload schema';
