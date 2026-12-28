-- Desk fixes: push upsert, own-message edit/delete for every sender,
-- leader appointment review, visible pins/media, appointment search for
-- admins who are not members, and session revoke after a password reset.

create or replace function public.save_my_push_subscription(
  p_endpoint text,
  p_p256dh text,
  p_auth text,
  p_user_agent text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if p_endpoint is null or length(btrim(p_endpoint)) = 0
     or p_p256dh is null or length(btrim(p_p256dh)) = 0
     or p_auth is null or length(btrim(p_auth)) = 0 then
    raise exception 'invalid push subscription' using errcode = '22023';
  end if;

  insert into public.push_subscriptions (
    user_id, endpoint, p256dh, auth, user_agent, last_seen_at
  )
  values (
    v_me,
    p_endpoint,
    p_p256dh,
    p_auth,
    nullif(left(btrim(coalesce(p_user_agent, '')), 300), ''),
    now()
  )
  on conflict (endpoint) do update
    set user_id = excluded.user_id,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        user_agent = excluded.user_agent,
        last_seen_at = excluded.last_seen_at;
end;
$$;

create or replace function public.edit_message(p_id uuid, p_body text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_msg messages%rowtype;
begin
  if v_actor is null or private.current_user_role() is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  select * into v_msg from messages where id = p_id;
  if not found then raise exception 'message not found'; end if;
  if v_msg.deleted_at is not null then raise exception 'message was deleted'; end if;
  if v_msg.kind <> 'text' then raise exception 'only text messages can be edited'; end if;
  if v_msg.sender_id is distinct from v_actor then
    raise exception 'you can only edit your own messages' using errcode = '42501';
  end if;
  if private.archived_agent_chat_hidden(v_msg.room_id) then
    raise exception 'message not found';
  end if;
  if private.current_user_role() not in ('admin', 'owner')
     and not private.is_room_member(v_msg.room_id, v_actor) then
    raise exception 'you can only edit your own messages' using errcode = '42501';
  end if;
  if coalesce(v_msg.metadata->>'event', '') in ('appointment', 'report') then
    raise exception 'edit it with its form' using errcode = '22023';
  end if;
  if coalesce(trim(p_body), '') = '' then
    raise exception 'message cannot be empty';
  end if;

  update messages set body = trim(p_body), edited_at = now() where id = p_id;
end;
$$;

create or replace function public.delete_message(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_actor_role text := private.current_user_role();
  v_msg messages%rowtype;
begin
  if v_actor is null or v_actor_role is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  select * into v_msg from messages where id = p_id;
  if not found then raise exception 'message not found'; end if;
  if v_msg.kind = 'system' then raise exception 'system messages cannot be deleted'; end if;
  if private.archived_agent_chat_hidden(v_msg.room_id) then
    raise exception 'message not found';
  end if;
  if not (
    (
      v_msg.sender_id = v_actor
      and (
        v_actor_role in ('admin', 'owner')
        or private.is_room_member(v_msg.room_id, v_actor)
      )
    )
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

create or replace function private.can_review_agent_group(p_room uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from rooms r
    where r.id = p_room and r.type = 'agent_workspace'
      and (
        private.current_user_role() in ('admin', 'owner')
        or (
          private.current_user_role() = 'manager'
          and (
            private.is_room_member(p_room, auth.uid())
            or exists (
              select 1 from agent_managers am
              where am.agent_id = r.agent_id and am.manager_id = auth.uid()
            )
          )
        )
        or (
          private.current_user_role() in ('assistant', 'agent', 'under_agent', 'leader')
          and private.is_room_member(p_room, auth.uid())
        )
      )
  )
$$;

create or replace function public.list_visible_room_pins(p_room uuid)
returns setof public.messages
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_member boolean := false;
  v_cutoff timestamptz;
  v_see_all boolean := false;
begin
  if v_me is null or v_role is null then
    return;
  end if;
  if private.archived_agent_chat_hidden(p_room) then
    return;
  end if;

  select rm.can_view_history_from into v_cutoff
  from public.room_members rm
  where rm.room_id = p_room and rm.user_id = v_me;
  v_member := found;

  if not v_member then
    if v_role not in ('admin', 'owner') then
      return;
    end if;
    v_see_all := true;
  else
    v_see_all := (not private.room_own_messages_only(p_room))
      or private.drop_box_reviewer(v_me);
  end if;

  return query
  select m.*
  from public.messages m
  where m.room_id = p_room
    and m.pinned_at is not null
    and m.deleted_at is null
    and (v_cutoff is null or m.created_at >= v_cutoff)
    and (v_see_all or m.sender_id = v_me or m.sender_id is null)
  order by m.pinned_at desc
  limit 100;
end;
$$;

create or replace function public.list_visible_room_media(
  p_room uuid,
  p_limit integer default 200,
  p_before timestamptz default null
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
  v_limit integer := greatest(1, least(coalesce(p_limit, 200), 200));
  v_member boolean := false;
  v_cutoff timestamptz;
  v_see_all boolean := false;
begin
  if v_me is null or v_role is null then
    return;
  end if;
  if private.archived_agent_chat_hidden(p_room) then
    return;
  end if;

  select rm.can_view_history_from into v_cutoff
  from public.room_members rm
  where rm.room_id = p_room and rm.user_id = v_me;
  v_member := found;

  if not v_member then
    if v_role not in ('admin', 'owner') then
      return;
    end if;
    v_see_all := true;
  else
    v_see_all := (not private.room_own_messages_only(p_room))
      or private.drop_box_reviewer(v_me);
  end if;

  return query
  select m.*
  from public.messages m
  where m.room_id = p_room
    and m.deleted_at is null
    and (p_before is null or m.created_at < p_before)
    and (v_cutoff is null or m.created_at >= v_cutoff)
    and (v_see_all or m.sender_id = v_me or m.sender_id is null)
    and (m.attachment_path is not null or m.body ilike '%http%')
  order by m.created_at desc
  limit v_limit;
end;
$$;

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
  cross join esc
  where esc.like_pat is not null
    and length((select term from q)) >= 2
    and not private.archived_agent_chat_hidden(a.room_id)
    and (
      a.client_name ilike esc.like_pat escape '\'
      or coalesce(a.client_first_name, '') ilike esc.like_pat escape '\'
      or coalesce(a.client_last_name, '') ilike esc.like_pat escape '\'
      or a.phone ilike esc.like_pat escape '\'
      or coalesce(a.policy_number, '') ilike esc.like_pat escape '\'
    )
    and (
      exists (
        select 1
        from public.room_members rm
        where rm.room_id = a.room_id
          and rm.user_id = auth.uid()
          and (rm.can_view_history_from is null or m.created_at >= rm.can_view_history_from)
          and (
            private.drop_box_reviewer(auth.uid())
            or not private.room_own_messages_only(a.room_id)
            or m.sender_id = auth.uid()
            or m.sender_id is null
          )
      )
      or (
        private.current_user_role() in ('admin', 'owner')
        and not exists (
          select 1 from public.room_members rm
          where rm.room_id = a.room_id and rm.user_id = auth.uid()
        )
      )
    )
  order by m.created_at desc
  limit (select lim from esc);
$$;

create or replace function public.revoke_user_sessions(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_user is null then
    raise exception 'user is required' using errcode = '22023';
  end if;
  -- Refresh tokens cascade from the session. Tokens with no session are
  -- removed separately so an old refresh cannot mint a new session.
  delete from auth.refresh_tokens where user_id = p_user::text;
  delete from auth.sessions where user_id = p_user;
end;
$$;

create or replace function public.clock_out_user_office(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_was boolean := false;
  v_role text;
begin
  if p_user is null then
    raise exception 'user is required' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(871002, hashtext(p_user::text));

  select c.clocked_in into v_was
  from public.office_clock c
  where c.user_id = p_user;
  if not found then
    v_was := false;
  end if;

  if coalesce(v_was, false) then
    insert into public.office_clock (user_id, clocked_in, updated_at)
    values (p_user, false, now())
    on conflict (user_id) do update
      set clocked_in = false,
          updated_at = now();

    insert into public.office_clock_events (user_id, clocked_in)
    values (p_user, false);
  end if;

  -- Assistants and managers share the Working / Off Work status that
  -- Office clock-out clears. Other roles do not get a status row here.
  select role into v_role from public.profiles where id = p_user;
  if v_role in ('assistant', 'manager') then
    perform private.apply_assistant_status(p_user, 'off_work', now());
  end if;
end;
$$;

revoke all on function public.list_visible_room_pins(uuid) from public, anon;
grant execute on function public.list_visible_room_pins(uuid) to authenticated;
revoke all on function public.list_visible_room_media(uuid, integer, timestamptz) from public, anon;
grant execute on function public.list_visible_room_media(uuid, integer, timestamptz) to authenticated;
revoke all on function public.revoke_user_sessions(uuid) from public, anon, authenticated;
grant execute on function public.revoke_user_sessions(uuid) to service_role;
revoke all on function public.clock_out_user_office(uuid) from public, anon, authenticated;
grant execute on function public.clock_out_user_office(uuid) to service_role;

notify pgrst, 'reload schema';
