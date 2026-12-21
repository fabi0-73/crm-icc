-- Supervisors (admin/owner/manager) can unlock Break for an assistant today:
-- clears cooldown, extends day goal past the near-end lock, and tops up
-- break minutes if the daily budget is empty.

create or replace function public.open_assistant_break_today(p_user uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_day date := private.eastern_day(now());
  v_start timestamptz;
  v_elapsed numeric;
  v_need integer;
  v_used integer;
  v_limit integer;
  v_remain integer;
  v_state public.assistant_break_rule_state%rowtype;
  v_name text;
begin
  perform private.assert_clock_supervisor();
  perform private.assert_assistant_target(p_user);

  if not private.is_office_clocked_in(p_user) then
    raise exception 'that person must be Office clocked in first'
      using errcode = '22023';
  end if;

  v_start := private.current_open_shift_started_at(p_user);
  if v_start is null then
    raise exception 'that person must be Office clocked in first'
      using errcode = '22023';
  end if;

  -- Expire any active cooldown for today's shift rows.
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

  -- Raise today's hour goal so the near-end lock is at least ~1h ahead.
  v_elapsed := extract(epoch from (now() - v_start));
  v_need := ceil((v_elapsed + private.break_rule_cutoff_before_end_seconds() + 3600) / 3600.0)::integer;
  v_need := greatest(v_need, private.day_work_hours(p_user, v_day));
  v_need := least(16, greatest(4, v_need));

  insert into public.assistant_day_work_hours (user_id, day, hours, updated_at, updated_by)
  values (p_user, v_day, v_need, now(), v_actor)
  on conflict (user_id, day) do update
    set hours = greatest(public.assistant_day_work_hours.hours, excluded.hours),
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by;

  -- If break budget is nearly empty, top up so a 5/10 min break is possible.
  select * into v_state
  from public.assistant_break_rule_state s
  where s.user_id = p_user
    and s.shift_started_at = v_start;
  v_used := private.break_used_seconds_today(p_user);
  v_limit := private.daily_break_limit_minutes(p_user);
  v_remain := private.remaining_break_seconds(p_user, v_state);
  if v_remain is not null and v_remain < 5 * 60 then
    perform public.set_assistant_break_limit(
      p_user,
      v_day,
      greatest(coalesce(v_limit, 0), ((v_used + 14 * 60) / 60)::integer)
    );
  end if;

  select full_name into v_name from public.profiles where id = p_user;
  perform private.audit(
    v_actor,
    'break.opened_for_day',
    'profile',
    p_user,
    null,
    jsonb_build_object(
      'day', v_day,
      'hours', v_need,
      'full_name', v_name
    )
  );

  return true;
end;
$$;

alter function public.open_assistant_break_today(uuid) owner to postgres;
revoke all on function public.open_assistant_break_today(uuid) from public, anon;
grant execute on function public.open_assistant_break_today(uuid) to authenticated;

notify pgrst, 'reload schema';
