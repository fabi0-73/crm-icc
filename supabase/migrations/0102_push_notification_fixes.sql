-- Push ownership + claim endpoint on login (so account switch works).
-- Sign-out clears only this browser's endpoint from the client; deactivate
-- clears every device for that user in app code.

create or replace function public.save_my_push_subscription(
  p_endpoint text,
  p_p256dh text,
  p_auth text,
  p_user_agent text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if p_endpoint is null or length(btrim(p_endpoint)) = 0
     or p_p256dh is null or length(btrim(p_p256dh)) = 0
     or p_auth is null or length(btrim(p_auth)) = 0 then
    raise exception 'invalid push subscription' using errcode = '22023';
  end if;

  -- Reclaim endpoint from any previous account on this browser/device.
  delete from public.push_subscriptions
  where endpoint = p_endpoint;

  insert into public.push_subscriptions (
    user_id, endpoint, p256dh, auth, user_agent, last_seen_at
  )
  values (
    v_me,
    p_endpoint,
    p_p256dh,
    p_auth,
    nullif(left(btrim(coalesce(p_user_agent, '')), 300), ''),
    now()
  );
end;
$$;

alter function public.save_my_push_subscription(text, text, text, text) owner to postgres;
revoke all on function public.save_my_push_subscription(text, text, text, text)
  from public, anon;
grant execute on function public.save_my_push_subscription(text, text, text, text)
  to authenticated;

notify pgrst, 'reload schema';
