-- Open break: unlock only (force-open + clear cooldown). Do not add break minutes
-- or raise day hours.

create or replace function public.open_assistant_break_today(p_user uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_day date := private.eastern_day(now());
  v_name text;
begin
  perform private.assert_clock_supervisor();
  perform private.assert_assistant_target(p_user);

  if not private.is_office_clocked_in(p_user) then
    raise exception 'that person must be Office clocked in first'
      using errcode = '22023';
  end if;

  if private.current_open_shift_started_at(p_user) is null then
    raise exception 'that person must be Office clocked in first'
      using errcode = '22023';
  end if;

  insert into public.assistant_break_force_open (user_id, day, opened_at, opened_by)
  values (p_user, v_day, now(), v_actor)
  on conflict (user_id) do update
    set day = excluded.day,
        opened_at = excluded.opened_at,
        opened_by = excluded.opened_by;

  update public.assistant_break_rule_state
  set last_break_ended_at = case
        when last_break_ended_at is null then null
        else now() - interval '2 hours'
      end,
      updated_at = now()
  where user_id = p_user
    and day = v_day
    and last_break_ended_at is not null
    and last_break_ended_at > now() - interval '2 hours';

  select full_name into v_name from public.profiles where id = p_user;
  perform private.audit(
    v_actor,
    'break.opened_for_day',
    'profile',
    p_user,
    null,
    jsonb_build_object(
      'day', v_day,
      'full_name', v_name,
      'force_open', true
    )
  );

  return true;
end;
$$;

alter function public.open_assistant_break_today(uuid) owner to postgres;
revoke all on function public.open_assistant_break_today(uuid) from public, anon;
grant execute on function public.open_assistant_break_today(uuid) to authenticated;

notify pgrst, 'reload schema';
