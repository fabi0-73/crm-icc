-- A person can ask to delete their own account from ICC Desk.
-- The login is deactivated immediately. An admin later removes the
-- login, phone, and profile photo. Messages stay in the rooms under
-- the person's name, so these columns never cascade into messages.

alter table public.profiles
  add column if not exists deletion_requested_at timestamptz,
  add column if not exists deletion_completed_at timestamptz;

comment on column public.profiles.deletion_requested_at is
  'When this person asked to delete their account. The login is already off.';

comment on column public.profiles.deletion_completed_at is
  'When an admin removed the login and contact details. Messages were kept.';
