-- Archived agent workspaces stay in the database, messages included.
-- Only managers lose the chat. Owners and admins still see it.
-- Unarchiving the agent shows it to managers again.
-- Already-archived agents are covered by the same check; nothing is deleted.

create or replace function private.archived_agent_chat_hidden(p_room uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select private.current_user_role() = 'manager'
    and exists (
      select 1
      from public.rooms r
      join public.agents a on a.id = r.agent_id
      where r.id = p_room
        and r.type = 'agent_workspace'
        and a.status = 'archived'
    )
$$;

alter function private.archived_agent_chat_hidden(uuid) owner to postgres;

create or replace function public.room_hidden_from_me(p_room uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select private.archived_agent_chat_hidden(p_room)
$$;

alter function public.room_hidden_from_me(uuid) owner to postgres;
revoke all on function public.room_hidden_from_me(uuid) from public, anon;
grant execute on function public.room_hidden_from_me(uuid) to authenticated;

-- Latest list is 0086, plus the hide.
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
             and a.shift_day = private.appointment_shift_day(now())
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
    and not private.archived_agent_chat_hidden(r.id)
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

drop policy if exists messages_select on public.messages;
create policy messages_select on public.messages for select using (
  private.current_user_role() is not null
  and not private.archived_agent_chat_hidden(messages.room_id)
  and (
    (
      private.current_user_role() in ('admin', 'owner')
      and not private.is_room_member(messages.room_id, auth.uid())
    )
    or exists (
      select 1 from public.room_members rm
      where rm.room_id = messages.room_id
        and rm.user_id = auth.uid()
        and (rm.can_view_history_from is null
             or messages.created_at >= rm.can_view_history_from)
        and (
          not private.room_own_messages_only(messages.room_id)
          or messages.sender_id = auth.uid()
          or messages.sender_id is null
          or private.drop_box_reviewer(auth.uid())
        )
    )
  )
);

-- Search is security definer, so the messages policy does not cover it.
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
    and not private.archived_agent_chat_hidden(a.room_id)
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

-- Membership stays. The sidebar hides the chat for managers only while
-- agents.status is archived, and shows it again when the agent is active.

notify pgrst, 'reload schema';
