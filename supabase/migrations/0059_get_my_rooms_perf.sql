-- 0059: Faster get_my_rooms for distant clients.
-- Soft-deleted messages were still scanned for last-message + unread;
-- skip them and add a partial index that matches the unread range scan.

create index if not exists messages_alive_by_room_idx
  on public.messages (room_id, created_at desc)
  where deleted_at is null;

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
  order by pin.pinned_at desc nulls last,
           coalesce(lm.created_at, r.created_at) desc
$$;

revoke all on function public.get_my_rooms() from public, anon;
grant execute on function public.get_my_rooms() to authenticated;

notify pgrst, 'reload schema';
