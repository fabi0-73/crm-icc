-- Main (30m) lunch cooldown depends on time actually taken:
--   <= 10 minutes → 30 minute cooldown
--   > 10 minutes  → 1 hour cooldown
-- Short breaks unchanged.

create or replace function private.cooldown_ends_at(p_state public.assistant_break_rule_state)
returns timestamptz
language plpgsql
stable
as $$
declare
  v_cd interval;
begin
  if p_state.last_break_ended_at is null or p_state.last_break_kind is null then
    return null;
  end if;

  if p_state.last_break_kind = 'main' then
    if coalesce(p_state.last_break_seconds, 0) <= private.break_rule_short_soft_seconds() then
      v_cd := interval '30 minutes';
    else
      v_cd := interval '1 hour';
    end if;
  elsif coalesce(p_state.last_break_seconds, 0) <= private.break_rule_short_soft_seconds() then
    v_cd := interval '30 minutes';
  else
    v_cd := interval '1 hour';
  end if;

  return p_state.last_break_ended_at + v_cd;
end;
$$;

alter function private.cooldown_ends_at(public.assistant_break_rule_state) owner to postgres;

notify pgrst, 'reload schema';
