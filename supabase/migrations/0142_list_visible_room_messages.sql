-- Drop-box rooms (ICC Appointments, ICC RAPORTIM) hide other people's posts.
-- A new member with few visible messages made the old SELECT walk the whole
-- room history under RLS and hit the 8s statement timeout, so the chat
-- failed to open. This RPC applies the same visibility rules with a direct
-- predicate the indexes can use.

create index if not exists messages_alive_by_room_sender_idx
  on public.messages (room_id, sender_id, created_at desc)
  where deleted_at is null;

create or replace function public.list_visible_room_messages(
  p_room uuid,
  p_limit integer default 60,
  p_before timestamptz default null,
  p_after timestamptz default null,
  p_alive_only boolean default true
)
returns setof public.messages
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_limit integer := greatest(1, least(coalesce(p_limit, 60), 200));
  v_member boolean := false;
  v_cutoff timestamptz;
  v_own_only boolean;
  v_see_all boolean := false;
begin
  if v_me is null or v_role is null then
    return;
  end if;

  if private.archived_agent_chat_hidden(p_room) then
    return;
  end if;

  select rm.can_view_history_from
    into v_cutoff
  from public.room_members rm
  where rm.room_id = p_room and rm.user_id = v_me;

  v_member := found;

  -- Admins/owners who are not members may read the room (read-only UI).
  if not v_member then
    if v_role not in ('admin', 'owner') then
      return;
    end if;
    v_see_all := true;
  else
    v_own_only := private.room_own_messages_only(p_room);
    v_see_all := (not v_own_only) or private.drop_box_reviewer(v_me);
  end if;

  return query
  select m.*
  from public.messages m
  where m.room_id = p_room
    and (not p_alive_only or m.deleted_at is null)
    and (p_before is null or m.created_at < p_before)
    and (p_after is null or m.created_at >= p_after)
    and (v_cutoff is null or m.created_at >= v_cutoff)
    and (
      v_see_all
      or m.sender_id = v_me
      or m.sender_id is null
    )
  order by
    case when p_after is not null and p_before is null then m.created_at end asc,
    case when p_after is null or p_before is not null then m.created_at end desc
  limit v_limit;
end;
$$;

alter function public.list_visible_room_messages(uuid, integer, timestamptz, timestamptz, boolean) owner to postgres;
revoke all on function public.list_visible_room_messages(uuid, integer, timestamptz, timestamptz, boolean) from public, anon;
grant execute on function public.list_visible_room_messages(uuid, integer, timestamptz, timestamptz, boolean) to authenticated;

notify pgrst, 'reload schema';
