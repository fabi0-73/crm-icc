-- 0110: never silently punch out groups (breaks Office hour backfill/spans).
create or replace function public.close_my_open_clocks()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- No silent clock-out. Stay open until manual Clocked out! / Office clock out.
  return;
end;
$$;

alter function public.close_my_open_clocks() owner to postgres;
revoke all on function public.close_my_open_clocks() from public, anon;
grant execute on function public.close_my_open_clocks() to authenticated;

notify pgrst, 'reload schema';
