-- Short breaks were locking at day_goal − 1h20m (6h40m into an 8h day).
-- That cut people off mid-evening. Keep a near-end lock, but only the last
-- 20 minutes of the day goal.
--
-- Also wire max_shift to the cutoff helper (it had 4800 hardcoded).

create or replace function private.break_rule_cutoff_before_end_seconds()
returns integer
language sql
immutable
as $$
  select 1200
$$;

alter function private.break_rule_cutoff_before_end_seconds() owner to postgres;

create or replace function private.break_rule_max_shift_seconds_for_break(p_user uuid)
returns integer
language sql
stable
as $$
  select greatest(
    0,
    private.day_work_hours(p_user, private.eastern_day(now())) * 3600
      - private.break_rule_cutoff_before_end_seconds()
  );
$$;

alter function private.break_rule_max_shift_seconds_for_break(uuid) owner to postgres;
