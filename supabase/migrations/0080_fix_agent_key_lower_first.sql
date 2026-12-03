-- 0079 lowered after stripping non-letters, so capitals were deleted
-- ("Anthony" → "nthony"). Lower first, then strip.

create or replace function private.normalize_agent_key(p_name text)
returns text
language sql
immutable
as $$
  -- Lower and fold ñ→n before stripping non-letters. Otherwise
  -- "Quiñones" becomes "quiones" and never matches "Quinones".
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

update public.appointment_agents
set name = 'Miguel Quiñones'
where private.normalize_agent_key(name) = 'miguel quinones'
  and name is distinct from 'Miguel Quiñones';

update public.appointment_agents
set name = 'Jamario Harris'
where private.normalize_agent_key(name) = 'jamario harris'
  and name is distinct from 'Jamario Harris';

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
      and private.normalize_agent_key(fulln.name)
            like private.normalize_agent_key(aa.name) || ' %'
  );

update public.appointments a
set agent_name = private.canonical_appointment_agent(a.agent_name)
where a.agent_name is not null
  and a.agent_name is distinct from private.canonical_appointment_agent(a.agent_name);

-- Case-only leftovers (Seven/seven) with no CRM row: one title spelling.
update public.appointments a
set agent_name = initcap(lower(btrim(a.agent_name)))
where a.agent_name is not null
  and a.agent_name is distinct from initcap(lower(btrim(a.agent_name)))
  and private.canonical_appointment_agent(a.agent_name) = a.agent_name;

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
