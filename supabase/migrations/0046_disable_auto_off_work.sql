-- Stop auto Off Work: client beacons were racing manual Working/Break updates.

create or replace function public.assistant_went_offline()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- no-op: status only changes via set_assistant_status from the UI
  return;
end;
$$;

grant execute on function public.assistant_went_offline() to authenticated;
