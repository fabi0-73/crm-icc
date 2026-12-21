
-- Today only (Eastern): 7h into shift. After today: back to 6h40m.
create or replace function private.break_rule_max_shift_seconds_for_break()
returns integer
language sql
stable
as $$
  select case
    when private.eastern_day(now()) = date '2026-12-16' then 25200  -- 7h today only
    else 24000  -- 6h40m going forward
  end
$$;

alter function private.break_rule_max_shift_seconds_for_break() owner to postgres;

-- Keep companion constant in sync for today display helpers that still read it
create or replace function private.break_rule_cutoff_before_end_seconds()
returns integer
language sql
stable
as $$
  select private.break_rule_max_shift_seconds_for_break()
$$;

alter function private.break_rule_cutoff_before_end_seconds() owner to postgres;

select private.break_rule_max_shift_seconds_for_break() as secs,
       (private.break_rule_max_shift_seconds_for_break() || ' seconds')::interval as into_shift,
       private.eastern_day(now()) as et_day;

select p.full_name,
       timezone('America/New_York', r.shift_started_at) as start_et,
       timezone('America/New_York', r.cutoff_at) as lock_et,
       round(extract(epoch from (now()-r.shift_started_at))/60.0,1) as mins_in,
       r.can_break, left(r.message, 60) as message
from public.profiles p
join public.office_clock oc on oc.user_id=p.id and oc.clocked_in
join lateral private.break_rules_row(p.id) r on true
where p.role='assistant'
order by p.full_name;


notify pgrst, 'reload schema';
