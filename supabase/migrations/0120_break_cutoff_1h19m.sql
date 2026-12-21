-- Short breaks blocked when less than 1h19m of work remains.
-- Example: shift ends at midnight → break available until 10:41 PM.
create or replace function private.break_rule_cutoff_before_end_seconds()
returns integer
language sql
immutable
as $$ select 4740 $$;

alter function private.break_rule_cutoff_before_end_seconds() owner to postgres;

notify pgrst, 'reload schema';
