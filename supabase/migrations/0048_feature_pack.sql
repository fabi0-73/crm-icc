-- 0048: pin DMs, agent DM labels as first+last, appointment search RPC

-- Allow pinning any membership room (groups, agent workspaces, and DMs).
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

  if p_pinned then
    insert into public.room_pins (user_id, room_id)
    values (v_me, p_room)
    on conflict (user_id, room_id) do update set pinned_at = now();
  else
    delete from public.room_pins where user_id = v_me and room_id = p_room;
  end if;
end;
$$;

revoke all on function public.set_room_pinned(uuid, boolean) from public, anon;
grant execute on function public.set_room_pinned(uuid, boolean) to authenticated;

-- Search appointments by client / phone / policy; returns linked messages
-- the caller can already read (membership-checked).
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
    select nullif(btrim(p_query), '') as term,
           greatest(1, least(coalesce(p_limit, 40), 100)) as lim
  )
  select m.id, m.room_id, m.sender_id, m.body, m.created_at
  from public.appointments a
  join public.messages m on m.id = a.message_id and m.deleted_at is null
  join public.room_members rm on rm.room_id = a.room_id and rm.user_id = auth.uid()
  cross join q
  where q.term is not null
    and length(q.term) >= 2
    and (
      a.client_name ilike '%' || q.term || '%'
      or coalesce(a.client_first_name, '') ilike '%' || q.term || '%'
      or coalesce(a.client_last_name, '') ilike '%' || q.term || '%'
      or a.phone ilike '%' || q.term || '%'
      or coalesce(a.policy_number, '') ilike '%' || q.term || '%'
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
  limit (select lim from q);
$$;

alter function public.search_appointments_for_desk(text, int) owner to postgres;
revoke all on function public.search_appointments_for_desk(text, int) from public, anon;
grant execute on function public.search_appointments_for_desk(text, int) to authenticated;

-- get_my_rooms: agent DMs show first+last (strip trailing " Group")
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
    case when r.type = 'agent_workspace' and private.drop_box_reviewer(auth.uid())
         then nullif((
           select count(*)
           from public.appointments a
           join public.messages am on am.id = a.message_id and am.deleted_at is null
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
    select rm2.user_id, p2.full_name, p2.public_name, p2.role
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

-- Must run as owner of get_my_rooms (supabase_admin) — applied separately if needed.
notify pgrst, 'reload schema';
