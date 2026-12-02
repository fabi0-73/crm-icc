-- 0061: Clock in/out is per agent group.
-- Clocking out of one group only blocks messaging in that group.

create table public.staff_clock_by_room (
  user_id     uuid not null references public.profiles (id) on delete cascade,
  room_id     uuid not null references public.rooms (id) on delete cascade,
  clocked_in  boolean not null,
  updated_at  timestamptz not null default now(),
  primary key (user_id, room_id)
);

-- Users currently clocked out globally → out only in rooms they have used
-- (or every agent-group membership if they have no room-tagged events).
insert into public.staff_clock_by_room (user_id, room_id, clocked_in, updated_at)
select distinct c.user_id, x.room_id, false, c.updated_at
from public.staff_clock c
cross join lateral (
  select e.room_id
  from public.staff_clock_events e
  where e.user_id = c.user_id
    and e.room_id is not null
  union
  select m.room_id
  from public.room_members m
  join public.rooms r on r.id = m.room_id
  where m.user_id = c.user_id
    and r.type = 'agent_workspace'
    and not exists (
      select 1
      from public.staff_clock_events e2
      where e2.user_id = c.user_id
        and e2.room_id is not null
    )
) x
where c.clocked_in = false;

alter table public.staff_clock_by_room enable row level security;

drop policy if exists staff_clock_by_room_select_own on public.staff_clock_by_room;
create policy staff_clock_by_room_select_own on public.staff_clock_by_room
  for select to authenticated
  using (user_id = auth.uid());

revoke insert, update, delete on public.staff_clock_by_room from authenticated, anon;
grant select on public.staff_clock_by_room to authenticated;

do $$
begin
  alter publication supabase_realtime drop table public.staff_clock;
exception
  when undefined_object then null;
  when undefined_table then null;
  when insufficient_privilege then null;
end $$;

drop table public.staff_clock;
alter table public.staff_clock_by_room rename to staff_clock;

drop policy if exists staff_clock_select_own on public.staff_clock;
alter policy staff_clock_by_room_select_own on public.staff_clock
  rename to staff_clock_select_own;

do $$
begin
  alter publication supabase_realtime add table public.staff_clock;
exception
  when duplicate_object then null;
  when undefined_object then null;
  when insufficient_privilege then null;
end $$;

create or replace function public.set_staff_clock(p_room uuid, p_clocked_in boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_body text;
  v_was_in boolean;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    raise exception 'only assistants and managers can clock in or out'
      using errcode = '42501';
  end if;
  if p_clocked_in is null then
    raise exception 'clock state is required' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.rooms r
    where r.id = p_room
      and r.type = 'agent_workspace'
      and private.is_room_member(p_room, v_me)
  ) then
    raise exception 'clock in and out from an agent group you belong to'
      using errcode = '42501';
  end if;

  -- No row for this room means clocked in.
  v_was_in := coalesce(
    (
      select c.clocked_in
      from public.staff_clock c
      where c.user_id = v_me
        and c.room_id = p_room
    ),
    true
  );
  v_body := case when p_clocked_in then 'Clocking in!' else 'Clocked out!' end;

  if p_clocked_in then
    insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
    values (v_me, p_room, true, now())
    on conflict (user_id, room_id) do update
      set clocked_in = true,
          updated_at = excluded.updated_at;

    insert into public.staff_clock_events (user_id, room_id, clocked_in)
    values (v_me, p_room, true);

    insert into public.messages (room_id, sender_id, kind, body, metadata)
    values (
      p_room,
      v_me,
      'text',
      v_body,
      jsonb_build_object('event', 'clock', 'clocked_in', true)
    );
  else
    if not v_was_in then
      return false;
    end if;

    -- Post while still "in" so reject_clocked_out_assistant allows the message.
    insert into public.messages (room_id, sender_id, kind, body, metadata)
    values (
      p_room,
      v_me,
      'text',
      v_body,
      jsonb_build_object('event', 'clock', 'clocked_in', false)
    );

    insert into public.staff_clock (user_id, room_id, clocked_in, updated_at)
    values (v_me, p_room, false, now())
    on conflict (user_id, room_id) do update
      set clocked_in = false,
          updated_at = excluded.updated_at;

    insert into public.staff_clock_events (user_id, room_id, clocked_in)
    values (v_me, p_room, false);
  end if;

  return p_clocked_in;
end;
$$;

revoke all on function public.set_staff_clock(uuid, boolean) from public, anon;
grant execute on function public.set_staff_clock(uuid, boolean) to authenticated;

drop function if exists public.get_my_staff_clock();

create or replace function public.get_my_staff_clock(p_room uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (
      select c.clocked_in
      from public.staff_clock c
      where c.user_id = auth.uid()
        and c.room_id = p_room
    ),
    true
  )
$$;

revoke all on function public.get_my_staff_clock(uuid) from public, anon;
grant execute on function public.get_my_staff_clock(uuid) to authenticated;

drop function if exists public.list_staff_clock(text, date);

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
    coalesce(
      (
        select bool_or(c.clocked_in)
        from public.staff_clock c
        where c.user_id = p.id
      ),
      true
    ),
    coalesce(s.status, 'off_work'),
    coalesce((
      select array_agg(x.name order by x.name)
      from (
        select distinct r.name
        from public.staff_clock_events e
        join public.rooms r on r.id = e.room_id
        where e.user_id = p.id
          and e.clocked_in = true
          and private.shift_day(e.created_at) between v_from and v_to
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

create or replace function private.reject_clocked_out_assistant()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if private.current_user_role() = 'assistant'
     and exists (
       select 1 from public.rooms r
       where r.id = new.room_id and r.type = 'agent_workspace'
     )
     and exists (
       select 1 from public.staff_clock c
       where c.user_id = auth.uid()
         and c.room_id = new.room_id
         and c.clocked_in = false
     )
  then
    raise exception 'You are clocked out' using errcode = '42501';
  end if;
  return new;
end;
$$;

notify pgrst, 'reload schema';
