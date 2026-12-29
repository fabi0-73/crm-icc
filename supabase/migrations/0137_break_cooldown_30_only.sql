-- Every break cooldown is 30 minutes (no 1 hour path after longer/main breaks).

create or replace function private.cooldown_ends_at(p_state public.assistant_break_rule_state)
returns timestamptz
language plpgsql
stable
as $$
begin
  if p_state.last_break_ended_at is null or p_state.last_break_kind is null then
    return null;
  end if;

  return p_state.last_break_ended_at + interval '30 minutes';
end;
$$;

alter function private.cooldown_ends_at(public.assistant_break_rule_state) owner to postgres;
