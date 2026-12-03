-- ============================================================
-- 0071_user_focus.sql
--
-- Which chat this person is looking at right now.
--
-- Web Push is delivered by the service-role sender, which cannot see
-- Realtime presence. The open tab writes one row while the room is
-- focused and clears it on blur or leave. The sender skips a message
-- push when room_id matches and updated_at is still fresh (a closed
-- tab that never cleared expires on its own). Calls are not affected.
--
-- Private to the person who set it. Writes go through set_user_focus
-- so a client cannot point the row at someone else.
-- ============================================================

create table if not exists public.user_focus (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  room_id uuid references public.rooms(id) on delete set null,
  updated_at timestamptz not null default now()
);

alter table public.user_focus enable row level security;

drop policy if exists user_focus_select on public.user_focus;
create policy user_focus_select on public.user_focus
  for select to authenticated
  using (user_id = auth.uid());

revoke all on public.user_focus from public, anon, authenticated;
grant select on public.user_focus to authenticated;

create or replace function public.set_user_focus(p_room uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or private.current_user_role() is null then
    return;
  end if;

  -- A room the caller is not in cannot be their open chat. Clearing
  -- (null) is always allowed: blur, hide, and unmount send that.
  if p_room is not null and not private.is_room_member(p_room, v_me) then
    p_room := null;
  end if;

  insert into public.user_focus (user_id, room_id, updated_at)
  values (v_me, p_room, now())
  on conflict (user_id) do update
    set room_id = excluded.room_id,
        updated_at = now();
end;
$$;

revoke all on function public.set_user_focus(uuid) from public, anon;
grant execute on function public.set_user_focus(uuid) to authenticated;
