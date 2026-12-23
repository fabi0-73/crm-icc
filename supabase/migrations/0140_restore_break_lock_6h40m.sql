-- Restore last short-break lock: day goal − 1h20m into the Office shift.
-- 8h→6h40m, 10h→8h40m, 12h→10h40m, 14h→12h40m, 16h→14h40m.
-- (0133/0136 had loosened then removed this near-end lock.)

create or replace function private.break_rule_cutoff_before_end_seconds()
returns integer
language sql
immutable
as $$
  select 4800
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

notify pgrst, 'reload schema';
