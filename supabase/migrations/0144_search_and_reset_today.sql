-- In-chat search was scanning messages under RLS and hitting the 8s timeout.
-- Reset today also left overnight shifts and break-rule rows inconsistent.

create or replace function public.search_visible_messages(
  p_query text,
  p_room uuid default null,
  p_limit integer default 40
)
returns table (
  id uuid,
  room_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz,
  metadata jsonb
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_limit integer := greatest(1, least(coalesce(p_limit, 40), 80));
  v_needle text := btrim(coalesce(p_query, ''));
  v_pattern text;
begin
  if v_me is null or v_role is null or length(v_needle) < 1 then
    return;
  end if;

  v_pattern := '%' || replace(replace(replace(v_needle, '\', '\\'), '%', '\%'), '_', '\_') || '%';

  -- Same visibility as messages_select: members see their history
  -- (drop-box rooms hide other people's posts), and an admin or owner
  -- who is not a member can still read the room.
  return query
  select m.id, m.room_id, m.sender_id, m.body, m.created_at, m.metadata
  from public.messages m
  where (p_room is null or m.room_id = p_room)
    and m.deleted_at is null
    and m.kind is distinct from 'system'
    and m.body ilike v_pattern escape '\'
    and not private.archived_agent_chat_hidden(m.room_id)
    and (
      exists (
        select 1
        from public.room_members rm
        where rm.room_id = m.room_id
          and rm.user_id = v_me
          and (rm.can_view_history_from is null or m.created_at >= rm.can_view_history_from)
          and (
            not private.room_own_messages_only(m.room_id)
            or m.sender_id = v_me
            or m.sender_id is null
            or private.drop_box_reviewer(v_me)
          )
      )
      or (
        v_role in ('admin', 'owner')
        and not exists (
          select 1
          from public.room_members rm
          where rm.room_id = m.room_id
            and rm.user_id = v_me
        )
      )
    )
  order by m.created_at desc
  limit v_limit;
end;
$$;

alter function public.search_visible_messages(text, uuid, integer) owner to postgres;
revoke all on function public.search_visible_messages(text, uuid, integer) from public, anon;
grant execute on function public.search_visible_messages(text, uuid, integer) to authenticated;

create or replace function public.reset_assistant_office_day(
  p_user uuid,
  p_day date default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_day date := coalesce(p_day, private.eastern_day(now()));
  v_start timestamptz := private.eastern_day_start(v_day);
  v_end timestamptz := private.eastern_day_start(v_day + 1);
  v_now timestamptz := now();
  rec record;
  v_open_at timestamptz;
  v_open_id bigint;
  v_del bigint[] := array[]::bigint[];
  v_still_in boolean := false;
  v_was_in boolean := false;
  v_prev_status text;
begin
  perform private.assert_clock_supervisor();
  perform private.assert_assistant_target(p_user);

  perform pg_advisory_xact_lock(871002, hashtext(p_user::text));

  select coalesce(c.clocked_in, false) into v_was_in
  from public.office_clock c
  where c.user_id = p_user;
  if not found then
    v_was_in := false;
  end if;

  select s.status into v_prev_status
  from public.assistant_work_status s
  where s.user_id = p_user;

  for rec in
    select e.id, e.clocked_in, e.created_at
    from public.office_clock_events e
    where e.user_id = p_user
    order by e.created_at, e.id
  loop
    if rec.clocked_in then
      v_open_at := rec.created_at;
      v_open_id := rec.id;
    else
      if v_open_at is not null then
        if v_open_at >= v_start and v_open_at < v_end then
          v_del := v_del || v_open_id;
          if rec.created_at >= v_start and rec.created_at < v_end then
            v_del := v_del || rec.id;
          end if;
        end if;
      end if;
      v_open_at := null;
      v_open_id := null;
    end if;
  end loop;

  if v_open_at is not null and v_open_at >= v_start and v_open_at < v_end then
    v_del := v_del || v_open_id;
  end if;

  if coalesce(array_length(v_del, 1), 0) > 0 then
    delete from public.office_clock_events e
    where e.user_id = p_user
      and e.id = any (v_del);
  end if;

  -- Close an overnight shift that started before today, then clock back in
  -- so Reset today does not leave two open clock-ins.
  if v_was_in and v_day = private.eastern_day(v_now) then
    if v_open_at is not null and v_open_at < v_start then
      insert into public.office_clock_events (user_id, clocked_in, created_at)
      values (p_user, false, v_now);
    end if;
    insert into public.office_clock_events (user_id, clocked_in, created_at)
    values (p_user, true, v_now + interval '1 millisecond');
  end if;

  v_still_in := false;
  for rec in
    select e.clocked_in
    from public.office_clock_events e
    where e.user_id = p_user
    order by e.created_at, e.id
  loop
    v_still_in := rec.clocked_in;
  end loop;

  insert into public.office_clock (user_id, clocked_in, updated_at)
  values (p_user, v_still_in, v_now)
  on conflict (user_id) do update
    set clocked_in = excluded.clocked_in,
        updated_at = excluded.updated_at;

  delete from public.assistant_status_spans sp
  where sp.user_id = p_user
    and sp.ended_at is not null
    and sp.started_at >= v_start
    and sp.ended_at <= v_end;

  update public.assistant_status_spans sp
  set ended_at = v_start
  where sp.user_id = p_user
    and sp.ended_at is not null
    and sp.started_at < v_start
    and sp.ended_at > v_start
    and sp.ended_at <= v_end;

  update public.assistant_status_spans sp
  set started_at = v_end
  where sp.user_id = p_user
    and sp.ended_at is not null
    and sp.started_at >= v_start
    and sp.started_at < v_end
    and sp.ended_at > v_end;

  update public.assistant_status_spans sp
  set ended_at = case
    when sp.started_at < v_start then v_start
    else least(v_now, v_end)
  end
  where sp.user_id = p_user
    and sp.ended_at is null
    and sp.started_at < v_end;

  perform private.ensure_assistant_work_row(p_user);

  update public.assistant_work_status s
  set
    working_minutes = 0,
    break_minutes = 0,
    minutes_day = v_day,
    updated_at = v_now
  where s.user_id = p_user;

  -- Old shift rows would otherwise keep yesterday's lunch/cooldown state.
  delete from public.assistant_break_rule_state s
  where s.user_id = p_user
    and s.day = v_day;

  if v_still_in then
    if v_prev_status = 'break' then
      perform private.apply_assistant_status(p_user, 'break', v_now);
    else
      perform private.apply_assistant_status(p_user, 'working', v_now);
    end if;
  else
    perform private.apply_assistant_status(p_user, 'off_work', v_now);
  end if;

  if not exists (
    select 1 from public.assistant_status_spans sp
    where sp.user_id = p_user and sp.ended_at is null
  ) then
    insert into public.assistant_status_spans (user_id, status, started_at)
    select p_user, s.status, v_now
    from public.assistant_work_status s
    where s.user_id = p_user;
  end if;

  delete from public.office_shift_end_notices n
  where n.user_id = p_user and n.day = v_day;
end;
$$;

alter function public.reset_assistant_office_day(uuid, date) owner to postgres;
revoke all on function public.reset_assistant_office_day(uuid, date) from public, anon;
grant execute on function public.reset_assistant_office_day(uuid, date) to authenticated;

notify pgrst, 'reload schema';
