-- New message picker: unqualified "id" collided with the RETURNS TABLE
-- column, so list_dm_candidates always failed.
-- Appointment search: visibility was re-checked per appointment across the
-- whole table and ran into the 8s statement timeout.

create or replace function public.list_dm_candidates()
returns table (
  id uuid,
  full_name text,
  public_name text,
  role text
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_contact uuid;
begin
  if v_me is null or v_role is null then
    return;
  end if;

  select me.contact_only_user_id into v_contact
  from public.profiles me
  where me.id = v_me;

  if v_contact is not null then
    return query
    select p.id, p.full_name, p.public_name, p.role::text
    from public.profiles p
    where p.id = v_contact
      and p.is_active;
    return;
  end if;

  if v_role = 'under_agent' then
    return query
    select p.id, p.full_name, p.public_name, p.role::text
    from public.profiles p
    where p.is_active
      and p.id <> v_me
      and (
        p.role in ('admin', 'manager', 'owner')
        or (
          p.role = 'agent'
          and exists (
            select 1
            from public.assignments a
            join public.agents ag on ag.id = a.agent_id
            where a.assistant_id = v_me
              and a.removed_at is null
              and ag.user_id = p.id
          )
        )
      )
    order by p.full_name;
    return;
  end if;

  if v_role in ('agent', 'leader') then
    return query
    select p.id, p.full_name, p.public_name, p.role::text
    from public.profiles p
    where p.is_active
      and p.id <> v_me
      and p.role in ('admin', 'manager', 'owner')
    order by p.full_name;
    return;
  end if;

  return query
  select p.id, p.full_name, p.public_name, p.role::text
  from public.profiles p
  where p.is_active
    and p.id <> v_me
    and p.role in ('admin', 'manager', 'assistant', 'owner')
  order by p.full_name;
end;
$$;

alter function public.list_dm_candidates() owner to postgres;
revoke all on function public.list_dm_candidates() from public, anon;
grant execute on function public.list_dm_candidates() to authenticated;

create or replace function public.search_appointments_for_desk(
  p_query text,
  p_limit int default 40
)
returns table (
  message_id uuid,
  room_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_me uuid := auth.uid();
  v_role text := private.current_user_role();
  v_term text := nullif(btrim(p_query), '');
  v_lim int := greatest(1, least(coalesce(p_limit, 40), 100));
  v_pat text;
  v_reviewer boolean;
  v_admin boolean;
begin
  if v_me is null or v_role is null or v_term is null or length(v_term) < 2 then
    return;
  end if;

  v_pat := '%' || replace(replace(replace(v_term, E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') || '%';
  v_reviewer := private.drop_box_reviewer(v_me);
  v_admin := v_role in ('admin', 'owner');

  return query
  with scope as materialized (
    select r.id as rid,
           rm.can_view_history_from as cutoff,
           (rm.user_id is null or v_reviewer or not coalesce(r.own_messages_only, false)) as see_all
    from public.rooms r
    left join public.room_members rm on rm.room_id = r.id and rm.user_id = v_me
    where (rm.user_id is not null or v_admin)
      and not (
        v_role = 'manager'
        and r.type = 'agent_workspace'
        and exists (select 1 from public.agents ag where ag.id = r.agent_id and ag.status = 'archived')
      )
  )
  select m.id, m.room_id, m.sender_id, m.body, m.created_at
  from scope s
  join public.appointments a on a.room_id = s.rid
  join public.messages m on m.id = a.message_id and m.deleted_at is null
  where (
      a.client_name ilike v_pat escape '\'
      or coalesce(a.client_first_name, '') ilike v_pat escape '\'
      or coalesce(a.client_last_name, '') ilike v_pat escape '\'
      or a.phone ilike v_pat escape '\'
      or coalesce(a.policy_number, '') ilike v_pat escape '\'
    )
    and (s.cutoff is null or m.created_at >= s.cutoff)
    and (s.see_all or m.sender_id = v_me or m.sender_id is null)
  order by m.created_at desc
  limit v_lim;
end;
$$;

alter function public.search_appointments_for_desk(text, int) owner to postgres;
revoke all on function public.search_appointments_for_desk(text, int) from public, anon;
grant execute on function public.search_appointments_for_desk(text, int) to authenticated;

notify pgrst, 'reload schema';
