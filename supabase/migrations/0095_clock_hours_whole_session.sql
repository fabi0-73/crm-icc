-- A shift that crosses midnight stays one block of working hours on the
-- Albanian day it started. Break limits stay per calendar day.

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
  b record;
  v_secs numeric := 0;
  v_break numeric;
  v_cap timestamptz := now();
  v_closed timestamptz := private.clock_closed_at(p_user);
begin
  if p_to <= p_from then
    return 0;
  end if;
  if v_closed is not null and not exists (
    select 1
    from public.staff_clock_events e
    where e.user_id = p_user
      and e.created_at > v_closed
  ) then
    v_cap := least(v_cap, v_closed);
  end if;
  for c in
    select * from private.merged_clock_spans(p_user, v_cap)
  loop
    if c.started_at < p_from or c.started_at >= p_to or c.ended_at <= c.started_at then
      continue;
    end if;
    v_break := 0;
    for b in
      select * from private.merged_break_spans(p_user, v_cap)
    loop
      v_break := v_break + private.overlap_seconds(
        c.started_at, c.ended_at, b.started_at, b.ended_at
      );
    end loop;
    v_secs := v_secs + private.overlap_seconds(
      c.started_at, c.ended_at, c.started_at, c.ended_at
    ) - v_break;
  end loop;
  if v_secs < 0 then
    v_secs := 0;
  end if;
  return floor(v_secs)::integer;
end;
$$;

alter function private.clock_work_seconds(uuid, timestamptz, timestamptz) owner to postgres;

notify pgrst, 'reload schema';
