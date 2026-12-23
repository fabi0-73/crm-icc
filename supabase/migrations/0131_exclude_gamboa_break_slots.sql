
-- Exclude Alex Gamboa Group from shared break-slot locking.
create or replace function private.break_slot_block_message(p_user uuid)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  r record;
  v_n integer;
  v_on_break integer;
  v_max integer;
  v_names text;
begin
  for r in
    select a.id as agent_id, a.display_name
    from public.assignments mine
    join public.agents a
      on a.id = mine.agent_id
     and a.status = 'active'
    where mine.assistant_id = p_user
      and mine.removed_at is null
      -- Gamboa: both assistants may break at the same time
      and a.id <> 'ad5c3c4e-118a-4175-add7-73e2c9d20017'::uuid
  loop
    select
      count(*)::integer,
      count(*) filter (
        where aws.status = 'break' and asg.assistant_id <> p_user
      )::integer
    into v_n, v_on_break
    from public.assignments asg
    join public.profiles p
      on p.id = asg.assistant_id
     and p.role = 'assistant'
     and p.is_active
    left join public.assistant_work_status aws
      on aws.user_id = asg.assistant_id
    where asg.agent_id = r.agent_id
      and asg.removed_at is null;

    v_max := greatest(1, (v_n + 1) / 2);

    if v_on_break >= v_max then
      select string_agg(p.full_name, ', ' order by p.full_name)
      into v_names
      from public.assignments asg
      join public.profiles p
        on p.id = asg.assistant_id
       and p.role = 'assistant'
       and p.is_active
      join public.assistant_work_status aws
        on aws.user_id = asg.assistant_id
       and aws.status = 'break'
      where asg.agent_id = r.agent_id
        and asg.removed_at is null
        and asg.assistant_id <> p_user;

      return format(
        'Break full on %s (%s on break) — wait until someone is Working',
        r.display_name,
        coalesce(v_names, 'teammate')
      );
    end if;
  end loop;

  return null;
end;
$$;

alter function private.break_slot_block_message(uuid) owner to postgres;

notify pgrst, 'reload schema';

