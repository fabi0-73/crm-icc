-- 0065: Deleting a DM only clears it for you. The other person keeps the chat.
-- Implemented by advancing can_view_history_from; get_my_rooms hides the
-- conversation until a newer message arrives.

create or replace function public.delete_room(p_room_id uuid)
returns text[]
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_actor_role text := private.current_user_role();
  v_room rooms%rowtype;
  v_paths text[];
begin
  if v_actor is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select * into v_room from rooms where id = p_room_id;
  if not found then
    raise exception 'room not found';
  end if;

  -- DM: delete for me only (history cutoff). Room and the other member stay.
  if v_room.type = 'dm' then
    if not private.is_room_member(p_room_id, v_actor) then
      raise exception 'you can only delete a chat you are in' using errcode = '42501';
    end if;

    update public.room_members
    set can_view_history_from = now(),
        last_read_at = greatest(coalesce(last_read_at, '-infinity'::timestamptz), now())
    where room_id = p_room_id
      and user_id = v_actor;

    perform private.audit(v_actor, 'dm.cleared', 'room', p_room_id, p_room_id,
      jsonb_build_object('for_me_only', true));

    return '{}'::text[];
  end if;

  if v_room.type = 'group' then
    if not (
      v_actor_role in ('admin', 'owner')
      or v_room.created_by = v_actor
    ) then
      raise exception 'you can only delete a group you created'
        using errcode = '42501';
    end if;
  else
    raise exception 'only groups and direct messages can be deleted'
      using errcode = '42501';
  end if;

  select coalesce(array_agg(attachment_path), '{}'::text[])
    into v_paths
    from messages
   where room_id = p_room_id and attachment_path is not null;

  perform private.audit(v_actor, 'room.deleted', 'room', p_room_id, null::uuid,
    jsonb_build_object('name', v_room.name, 'type', v_room.type));
  update audit_logs set room_id = null where room_id = p_room_id;

  delete from room_invites where room_id = p_room_id;
  delete from messages where room_id = p_room_id;
  delete from room_members where room_id = p_room_id;
  delete from rooms where id = p_room_id;

  return v_paths;
end;
$$;

revoke all on function public.delete_room(uuid) from public, anon;
grant execute on function public.delete_room(uuid) to authenticated;

-- Hide cleared DMs with nothing new after the cutoff.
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
    -- Cleared DMs stay hidden until someone posts something new.
    and not (
      r.type = 'dm'
      and rm.can_view_history_from is not null
      and lm.created_at is null
    )
  order by pin.pinned_at desc nulls last,
           coalesce(lm.created_at, r.created_at) desc
$$;

revoke all on function public.get_my_rooms() from public, anon;
grant execute on function public.get_my_rooms() to authenticated;

notify pgrst, 'reload schema';
