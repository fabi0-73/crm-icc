-- No near-end short-break lock. Short breaks stay 5 or 10 only; they are not
-- cut off in the last N minutes of the day goal.

create or replace function private.break_rule_cutoff_before_end_seconds()
returns integer
language sql
immutable
as $$
  select 0
$$;

alter function private.break_rule_cutoff_before_end_seconds() owner to postgres;
