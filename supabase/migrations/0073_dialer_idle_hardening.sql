-- 0073: Screen-share idle alert hardening
-- - Owners can read dialer_activity (parity with Managers/Admins)
-- - Only Assistants may report idle (watchers must not mark themselves away)

drop policy if exists dialer_activity_supervisor_select on public.dialer_activity;

create policy dialer_activity_supervisor_select on public.dialer_activity
  for select to authenticated
  using (private.current_user_role() in ('admin', 'owner', 'manager'));

create or replace function public.report_dialer_activity(p_away boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or private.current_user_role() is distinct from 'assistant' then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  if p_away then
    insert into public.dialer_activity (user_id, away, changed_at)
    values (v_me, true, now())
    on conflict (user_id) do update
      set away = true,
          changed_at = excluded.changed_at
      where public.dialer_activity.away is distinct from true;
  else
    update public.dialer_activity
      set away = false,
          changed_at = now()
      where user_id = v_me
        and away is distinct from false;
  end if;
end;
$$;

alter function public.report_dialer_activity(boolean) owner to postgres;
revoke all on function public.report_dialer_activity(boolean) from public, anon;
grant execute on function public.report_dialer_activity(boolean) to authenticated;

notify pgrst, 'reload schema';
