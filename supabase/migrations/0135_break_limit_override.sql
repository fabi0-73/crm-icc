-- Prefer an explicit day override (assistant_break_limits) when it is higher
-- than the hours-based default. Open-break / set_assistant_break_limit write
-- that table; without this, topping up minutes had no effect.

create or replace function private.daily_break_limit_minutes(p_user uuid)
returns integer
language sql
stable
as $$
  select greatest(
    private.break_minutes_for_work_hours(
      private.day_work_hours(p_user, private.eastern_day(now()))
    ),
    (
      select bl.limit_minutes
      from public.assistant_break_limits bl
      where bl.user_id = p_user
        and bl.day = private.eastern_day(now())
    )
  )
$$;

alter function private.daily_break_limit_minutes(uuid) owner to postgres;
