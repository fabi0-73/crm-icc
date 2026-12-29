-- Account / status "worked" must match Clock board: Office in/out spans
-- (Eastern day), not Working-status accumulation.
-- Break minutes still come from live status spans.

create or replace function public.get_my_assistant_status()
returns table (
  status text,
  status_since timestamptz,
  working_minutes integer,
  break_minutes integer,
  minutes_day date
)
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_row public.assistant_work_status;
  v_day date := private.eastern_day(now());
  v_live record;
  v_work integer;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;
  perform private.enforce_break_auto_end(v_me);
  perform private.reconcile_manager_status(v_me);
  perform private.ensure_assistant_work_row(v_me);
  select * into v_row from public.assistant_work_status where user_id = v_me;
  select * into v_live from private.live_status_minutes(
    v_row.status, v_row.status_since, v_row.working_minutes, v_row.break_minutes, v_row.minutes_day
  );
  v_work := greatest(
    0,
    floor(
      private.clock_work_seconds(
        v_me,
        private.eastern_day_start(v_day),
        private.eastern_day_start(v_day + 1)
      ) / 60.0
    )::integer
  );
  return query
    select v_row.status, v_row.status_since, v_work, v_live.break_minutes, v_day;
end;
$$;

alter function public.get_my_assistant_status() owner to postgres;
revoke all on function public.get_my_assistant_status() from public, anon;
grant execute on function public.get_my_assistant_status() to authenticated;

create or replace function public.list_assistant_statuses()
returns table (
  user_id uuid,
  full_name text,
  public_name text,
  status text,
  status_since timestamptz,
  working_minutes integer,
  break_minutes integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_day date := private.eastern_day(now());
  v_start timestamptz := private.eastern_day_start(v_day);
  v_end timestamptz := private.eastern_day_start(v_day + 1);
begin
  if private.current_user_role() not in ('admin', 'owner', 'manager') then
    raise exception 'permission denied' using errcode = '42501';
  end if;

  return query
  select
    p.id,
    p.full_name,
    p.public_name,
    coalesce(s.status, 'off_work'),
    coalesce(s.status_since, p.created_at),
    greatest(
      0,
      floor(private.clock_work_seconds(p.id, v_start, v_end) / 60.0)::integer
    ),
    live.break_minutes
  from public.profiles p
  left join public.assistant_work_status s on s.user_id = p.id
  left join lateral private.live_status_minutes(
    s.status, s.status_since, s.working_minutes, s.break_minutes, s.minutes_day
  ) live on true
  where p.role in ('assistant', 'manager') and p.is_active
  order by p.role, p.full_name;
end;
$$;

alter function public.list_assistant_statuses() owner to postgres;
revoke all on function public.list_assistant_statuses() from public, anon;
grant execute on function public.list_assistant_statuses() to authenticated;

notify pgrst, 'reload schema';
