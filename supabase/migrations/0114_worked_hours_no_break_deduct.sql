-- Worked hours = Office in/out span only.
-- Break time is tracked separately and is NOT subtracted from worked hours.
-- Example: Office 10:00–18:00 with any breaks → 8h worked; break minutes show apart.
--
-- Note: private.shift_work_seconds still excludes break for the "2h work before
-- lunch" unlock (that is real working progress, not the daily hours total).

create or replace function private.clock_work_seconds(
  p_user uuid,
  p_from timestamptz,
  p_to timestamptz
)
returns integer
language plpgsql
stable
as $$
declare
  c record;
  v_secs numeric := 0;
  v_cap timestamptz := now();
begin
  if p_to <= p_from then
    return 0;
  end if;

  for c in
    select * from private.merged_clock_spans(p_user, v_cap)
  loop
    -- Whole session on the Eastern day it started (overnight stays one block).
    if c.started_at < p_from or c.started_at >= p_to or c.ended_at <= c.started_at then
      continue;
    end if;
    v_secs := v_secs + private.overlap_seconds(
      c.started_at, c.ended_at, c.started_at, c.ended_at
    );
  end loop;

  if v_secs < 0 then
    v_secs := 0;
  end if;
  return floor(v_secs)::integer;
end;
$$;

alter function private.clock_work_seconds(uuid, timestamptz, timestamptz) owner to postgres;

notify pgrst, 'reload schema';
