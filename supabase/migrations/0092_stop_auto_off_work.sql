-- Reloading or closing Desk was calling assistant_went_offline and
-- switching Working / Break to Off Work. Status changes only from the buttons.

create or replace function public.assistant_went_offline()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  return;
end;
$$;

alter function public.assistant_went_offline() owner to postgres;
revoke all on function public.assistant_went_offline() from public, anon;
grant execute on function public.assistant_went_offline() to authenticated;
