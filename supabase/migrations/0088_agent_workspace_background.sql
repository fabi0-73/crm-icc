-- Give every agent group the same chat wallpaper as the ICC Appointments Group.
-- New agent workspaces created via create_agent_with_room inherit it too.

with icc as (
  select background_url
  from public.rooms
  where appointment_form is true
  order by created_at
  limit 1
)
update public.rooms r
set background_url = icc.background_url
from icc
where r.type = 'agent_workspace'
  and icc.background_url is not null
  and coalesce(r.background_url, '') is distinct from icc.background_url;

create or replace function public.create_agent_with_room(p_user_id uuid, p_display_name text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := private.assert_admin();
  v_agent uuid;
  v_room  uuid;
  v_owner uuid;
  v_bg    text;
begin
  if not exists (
    select 1 from profiles where id = p_user_id and role = 'agent' and is_active
  ) then
    raise exception 'profile % is not an active agent account', p_user_id;
  end if;

  select background_url into v_bg
  from public.rooms
  where appointment_form is true
  order by created_at
  limit 1;

  insert into agents (user_id, display_name, created_by)
  values (p_user_id, p_display_name, v_actor)
  returning id into v_agent;

  insert into rooms (type, agent_id, name, created_by, background_url)
  values ('agent_workspace', v_agent, p_display_name, v_actor, v_bg)
  returning id into v_room;

  insert into room_members (room_id, user_id, can_view_history_from, added_by)
  values (v_room, p_user_id, null, v_actor);

  if v_actor is distinct from p_user_id then
    insert into room_members (room_id, user_id, can_view_history_from, added_by)
    values (v_room, v_actor, null, v_actor);
  end if;

  for v_owner in
    select id from public.profiles
    where role = 'owner' and is_active
      and id is distinct from v_actor
      and id is distinct from p_user_id
  loop
    insert into room_members (room_id, user_id, can_view_history_from, added_by, role)
    values (v_room, v_owner, null, v_actor, 'admin')
    on conflict (room_id, user_id) do update
      set role = excluded.role;
  end loop;

  perform private.add_system_message(
    v_room, 'Workspace created',
    jsonb_build_object('event', 'workspace_created')
  );
  perform private.audit(v_actor, 'agent.created', 'agent', v_agent, v_room,
    jsonb_build_object('display_name', p_display_name, 'user_id', p_user_id));

  return v_agent;
end;
$$;

alter function public.create_agent_with_room(uuid, text) owner to postgres;
revoke all on function public.create_agent_with_room(uuid, text) from public, anon;
grant execute on function public.create_agent_with_room(uuid, text) to authenticated;

notify pgrst, 'reload schema';
