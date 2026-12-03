-- ICC Appointments was showing the same agent under two spellings
-- (list pick vs agent-group mirror). One spelling per person.

create or replace function private.normalize_agent_key(p_name text)
returns text
language sql
immutable
as $$
  -- Lower and fold ñ→n before stripping non-letters. Capitals must be
  -- lowered first; otherwise "Anthony" becomes "nthony".
  select regexp_replace(
    replace(
      lower(
        regexp_replace(
          regexp_replace(
            regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g'),
            '\s+Group$',
            '',
            'i'
          ),
          '\s*\(\d+\)\s*$',
          ''
        )
      ),
      'ñ',
      'n'
    ),
    '[^a-z0-9 ]',
    '',
    'g'
  )
$$;

alter function private.normalize_agent_key(text) owner to postgres;

-- Map known misspellings / list drift onto one key.
create or replace function private.agent_key_alias(p_key text)
returns text
language sql
immutable
as $$
  select case p_key
    when 'sami alkhalil' then 'sami alkhail'
    when 'sebastian quinterro' then 'sebastian quintero'
    when 'nadir gjinatori' then 'nadir gjjinatori'
    when 'samuel siegel' then 'sam siegel'
    when 'nick keeley' then 'nicholas keeley'
    else p_key
  end
$$;

alter function private.agent_key_alias(text) owner to postgres;

/**
 * One display spelling for an appointment agent name.
 * Prefers the CRM agent workspace name, then the shared list, then the cleaned input.
 */
create or replace function private.canonical_appointment_agent(p_name text)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_raw text := nullif(regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g'), '');
  v_key text;
  v_name text;
begin
  if v_raw is null then
    return null;
  end if;

  v_raw := regexp_replace(v_raw, '\s+Group$', '', 'i');
  v_raw := regexp_replace(v_raw, '\s*\(\d+\)\s*$', '');
  v_raw := nullif(regexp_replace(btrim(v_raw), '\s+', ' ', 'g'), '');
  if v_raw is null then
    return null;
  end if;

  v_key := private.agent_key_alias(private.normalize_agent_key(v_raw));

  select regexp_replace(a.display_name, '\s+Group$', '', 'i')
    into v_name
  from public.agents a
  where private.agent_key_alias(private.normalize_agent_key(a.display_name)) = v_key
  order by a.created_at
  limit 1;
  if v_name is not null then
    return btrim(v_name);
  end if;

  select aa.name
    into v_name
  from public.appointment_agents aa
  where aa.active
    and private.agent_key_alias(private.normalize_agent_key(aa.name)) = v_key
  order by length(aa.name) desc, aa.created_at
  limit 1;
  if v_name is not null then
    return regexp_replace(regexp_replace(v_name, '\s+Group$', '', 'i'), '\s*\(\d+\)\s*$', '');
  end if;

  return v_raw;
end;
$$;

alter function private.canonical_appointment_agent(text) owner to postgres;

create or replace function private.canonicalize_appointment_agent_name()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.agent_name is not null then
    new.agent_name := private.canonical_appointment_agent(new.agent_name);
  end if;
  return new;
end;
$$;

alter function private.canonicalize_appointment_agent_name() owner to postgres;

drop trigger if exists appointments_canonical_agent on public.appointments;
create trigger appointments_canonical_agent
  before insert or update of agent_name on public.appointments
  for each row
  execute function private.canonicalize_appointment_agent_name();

-- Align the shared picker with CRM spellings and drop the numbered duplicate.
update public.appointment_agents
set name = 'Ty Staples'
where lower(btrim(name)) = 'ty staples (7)';

update public.appointment_agents
set name = 'Sebastian Quintero'
where lower(btrim(name)) = 'sebastian quinterro';

update public.appointment_agents
set name = 'Sami Alkhail'
where lower(btrim(name)) = 'sami alkhalil';

update public.appointment_agents
set name = 'Nadir Gjjinatori'
where lower(btrim(name)) = 'nadir gjinatori';

update public.appointment_agents
set name = 'Miguel Quiñones'
where private.normalize_agent_key(name) = 'miguel quinones';

update public.appointment_agents
set name = 'Jamario Harris'
where private.normalize_agent_key(name) = 'jamario harris';

-- Hide incomplete stubs that sit next to the full name on the picker.
update public.appointment_agents aa
set active = false
where aa.active
  and private.normalize_agent_key(aa.name) in (
    'ardian', 'clayton', 'franko', 'jamario', 'kiana', 'lance', 'roben', 'sydney'
  )
  and exists (
    select 1
    from public.appointment_agents fulln
    where fulln.active
      and fulln.id <> aa.id
      and private.normalize_agent_key(fulln.name) like private.normalize_agent_key(aa.name) || ' %'
  );

-- Rewrite stored ICC spellings, then refresh chat bodies that show Agent:.
update public.appointments a
set agent_name = private.canonical_appointment_agent(a.agent_name)
where a.agent_name is not null
  and a.agent_name is distinct from private.canonical_appointment_agent(a.agent_name);

update public.messages m
set body = private.appointment_body(a),
    edited_at = coalesce(m.edited_at, now())
from public.appointments a
join public.rooms r on r.id = a.room_id and r.appointment_form
where m.id = a.message_id
  and m.deleted_at is null
  and a.agent_name is not null
  and m.body like '%Agent:%'
  and m.body is distinct from private.appointment_body(a);

-- Counts: group by the canonical spelling so old rows still merge.
create or replace function public.appointment_breakdown_range(
  p_room uuid,
  p_from date,
  p_to   date
)
returns table (
  dialer_id    uuid,
  dialer_name  text,
  agent_name   text,
  appointments bigint,
  from_day     date,
  to_day       date
)
language sql stable security definer
set search_path = public
as $$
  with firsts as (
    select distinct on (
      a.shift_day,
      right(regexp_replace(a.phone, '[^0-9]', '', 'g'), 10)
        || '|' || a.appt_date::text || '|' || lower(btrim(a.client_name))
    )
      a.created_by,
      private.canonical_appointment_agent(a.agent_name) as agent_name
    from public.appointments a
    join public.messages m on m.id = a.message_id and m.deleted_at is null
    join public.profiles bp on bp.id = a.created_by and bp.is_active
    where a.room_id = p_room
      and a.shift_day between p_from and p_to
    order by
      a.shift_day,
      right(regexp_replace(a.phone, '[^0-9]', '', 'g'), 10)
        || '|' || a.appt_date::text || '|' || lower(btrim(a.client_name)),
      a.created_at
  )
  select
    f.created_by,
    coalesce(nullif(btrim(p.public_name), ''), p.full_name),
    f.agent_name,
    count(*),
    p_from,
    p_to
  from firsts f
  join public.profiles p on p.id = f.created_by and p.is_active
  where p_from <= p_to
    and private.current_user_role() is not null
    and (private.current_user_role() in ('admin', 'owner')
         or private.is_room_member(p_room, auth.uid()))
    and (private.drop_box_reviewer(auth.uid()) or f.created_by = auth.uid())
  group by f.created_by, p.public_name, p.full_name, f.agent_name
  order by count(*) desc, 2, 3
$$;

alter function public.appointment_breakdown_range(uuid, date, date) owner to postgres;
revoke all on function public.appointment_breakdown_range(uuid, date, date) from public, anon;
grant execute on function public.appointment_breakdown_range(uuid, date, date) to authenticated;

-- Excel/CSV: same one-spelling rule, and strip trailing " Group".
create or replace function public.appointments_export_range(
  p_room uuid, p_from date, p_to date
)
returns table (
  shift_day      date,
  dialer_name    text,
  agent_name     text,
  policy_number  text,
  client_name    text,
  phone          text,
  appt_date      date,
  appt_time      time,
  appt_tz        text,
  posted_by      text,
  created_at     timestamptz,
  from_day       date,
  to_day         date,
  status         text,
  status_comment text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    a.shift_day,
    coalesce(
      private.room_display_name(a.room_id, a.created_by),
      a.dialer_name
    ),
    coalesce(
      private.canonical_appointment_agent(
        coalesce(
          nullif(btrim(a.agent_name), ''),
          nullif(btrim(ag.display_name), ''),
          nullif(btrim(r.name), '')
        )
      ),
      ''
    ),
    a.policy_number,
    coalesce(
      nullif(btrim(a.client_name), ''),
      nullif(btrim(concat_ws(' ', a.client_first_name, a.client_last_name)), ''),
      a.client_name
    ),
    a.phone, a.appt_date, a.appt_time, a.appt_tz,
    coalesce(p.full_name, '') as posted_by, a.created_at,
    p_from, p_to,
    a.status,
    a.status_comment
  from public.appointments a
  join public.messages m on m.id = a.message_id and m.deleted_at is null
  join public.rooms r on r.id = a.room_id
  left join public.agents ag on ag.id = r.agent_id
  left join public.profiles p on p.id = a.created_by
  where a.room_id = p_room
    and a.shift_day between p_from and p_to
    and (
      (
        r.type = 'agent_workspace'
        and private.current_user_role() in ('admin', 'owner', 'manager')
        and (
          private.current_user_role() in ('admin', 'owner')
          or private.is_room_member(p_room, auth.uid())
          or exists (
            select 1 from public.agent_managers am
            where am.agent_id = r.agent_id and am.manager_id = auth.uid()
          )
        )
      )
      or (
        r.type is distinct from 'agent_workspace'
        and private.current_user_role() is not null
        and (
          a.created_by = auth.uid()
          or private.drop_box_reviewer(auth.uid())
          or private.can_review_agent_group(p_room)
        )
        and (
          private.current_user_role() in ('admin', 'owner')
          or private.is_room_member(p_room, auth.uid())
        )
      )
    )
  order by a.created_at
$$;

alter function public.appointments_export_range(uuid, date, date) owner to postgres;
revoke all on function public.appointments_export_range(uuid, date, date) from public, anon;
grant execute on function public.appointments_export_range(uuid, date, date) to authenticated;
