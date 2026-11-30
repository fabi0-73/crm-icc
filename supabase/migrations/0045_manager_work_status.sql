-- Managers can set Working/Break/Off Work; admins/owners see manager statuses too.

create or replace function public.set_assistant_status(p_status text)
returns public.assistant_work_status
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_status text := lower(btrim(coalesce(p_status, '')));
  v_row public.assistant_work_status;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    raise exception 'only assistants and managers can set this status'
      using errcode = '42501';
  end if;
  if v_status not in ('working', 'break', 'off_work') then
    raise exception 'status must be Working, Break, or Off Work'
      using errcode = '22023';
  end if;

  perform private.flush_assistant_status(v_me);
  update public.assistant_work_status set
    status = v_status,
    status_since = now(),
    updated_at = now()
  where user_id = v_me
  returning * into v_row;

  return v_row;
end;
$$;

grant execute on function public.set_assistant_status(text) to authenticated;

create or replace function public.assistant_went_offline()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;
  perform public.set_assistant_status('off_work');
end;
$$;

grant execute on function public.assistant_went_offline() to authenticated;

create or replace function public.get_my_assistant_status()
returns table (
  status text,
  status_since timestamptz,
  working_minutes integer,
  break_minutes integer,
  minutes_day date
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_row public.assistant_work_status;
  v_day date := private.shift_day(now());
  v_mins integer;
  v_working integer;
  v_break integer;
begin
  if v_me is null or v_role not in ('assistant', 'manager') then
    return;
  end if;
  perform private.ensure_assistant_work_row(v_me);
  select * into v_row from public.assistant_work_status where user_id = v_me;

  v_working := v_row.working_minutes;
  v_break := v_row.break_minutes;
  if v_row.minutes_day is distinct from v_day then
    v_working := 0;
    v_break := 0;
  end if;
  v_mins := greatest(0, floor(extract(epoch from (now() - v_row.status_since)) / 60.0)::integer);
  if v_row.minutes_day is not distinct from v_day then
    if v_row.status = 'working' then v_working := v_working + v_mins;
    elsif v_row.status = 'break' then v_break := v_break + v_mins;
    end if;
  elsif v_row.status = 'working' then
    v_working := v_mins;
  elsif v_row.status = 'break' then
    v_break := v_mins;
  end if;

  return query select v_row.status, v_row.status_since, v_working, v_break, v_day;
end;
$$;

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
  v_day date := private.shift_day(now());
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
    case
      when s.user_id is null then 0
      when s.minutes_day is distinct from v_day then
        case when s.status = 'working'
          then greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
          else 0 end
      when s.status = 'working' then
        s.working_minutes + greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
      else coalesce(s.working_minutes, 0)
    end,
    case
      when s.user_id is null then 0
      when s.minutes_day is distinct from v_day then
        case when s.status = 'break'
          then greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
          else 0 end
      when s.status = 'break' then
        s.break_minutes + greatest(0, floor(extract(epoch from (now() - s.status_since)) / 60.0)::integer)
      else coalesce(s.break_minutes, 0)
    end
  from public.profiles p
  left join public.assistant_work_status s on s.user_id = p.id
  where p.role in ('assistant', 'manager') and p.is_active
  order by p.role, p.full_name;
end;
$$;

grant execute on function public.list_assistant_statuses() to authenticated;
