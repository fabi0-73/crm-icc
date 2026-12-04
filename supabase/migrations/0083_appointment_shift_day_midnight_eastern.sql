-- Appointment day: full US Eastern calendar day, 00:00 → 00:00 (not noon–noon).
-- Badge / counts still use private.appointment_shift_day; only the boundary changes.

create or replace function private.appointment_shift_day(p_at timestamptz)
returns date
language sql
immutable
as $$
  select (p_at at time zone 'America/New_York')::date
$$;

alter function private.appointment_shift_day(timestamptz) owner to postgres;

create or replace function private.appointment_shift_day_start(p_day date)
returns timestamptz
language sql
immutable
as $$
  -- Shift day D runs midnight Eastern on D → midnight Eastern on D+1.
  select (p_day::timestamp at time zone 'America/New_York')
$$;

alter function private.appointment_shift_day_start(date) owner to postgres;

-- Remap auto stamps: Tirane day or the previous Eastern noon–noon label.
create or replace function private.set_appointment_shift_day()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_at timestamptz := coalesce(new.created_at, now());
  v_old_noon date := (((v_at at time zone 'America/New_York') - interval '12 hours'))::date;
begin
  if new.shift_day is null
     or new.shift_day = private.shift_day(v_at)
     or new.shift_day = v_old_noon then
    new.shift_day := private.appointment_shift_day(v_at);
  end if;
  return new;
end;
$$;

alter function private.set_appointment_shift_day() owner to postgres;

-- Re-label rows still on Tirane day or Eastern noon–noon of created_at.
update public.appointments a
set shift_day = private.appointment_shift_day(a.created_at)
where a.shift_day is distinct from private.appointment_shift_day(a.created_at)
  and (
    a.shift_day is not distinct from private.shift_day(a.created_at)
    or a.shift_day is not distinct from
         (((a.created_at at time zone 'America/New_York') - interval '12 hours'))::date
  );
