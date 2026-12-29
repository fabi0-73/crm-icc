-- Encrypted recoverable passwords for covering accounts when staff are out.
-- Auth still uses bcrypt hashes; this vault is AES-GCM ciphertext only.
-- Clients never read or write this table (service role only).
-- Idempotent: safe if an earlier deploy already created these tables.

create table if not exists public.password_vault (
  user_id     uuid primary key references public.profiles (id) on delete cascade,
  -- base64(iv || ciphertext || authTag) produced by AES-256-GCM
  ciphertext  text not null,
  updated_at  timestamptz not null default now()
);

alter table public.password_vault enable row level security;
-- No policies: anon/authenticated cannot touch rows. Service role bypasses RLS.

create table if not exists public.password_reveal_events (
  id          uuid primary key default gen_random_uuid(),
  actor_id    uuid not null references public.profiles (id) on delete cascade,
  created_at  timestamptz not null default now()
);

create index if not exists password_reveal_events_actor_recent
  on public.password_reveal_events (actor_id, created_at desc);

alter table public.password_reveal_events enable row level security;
-- Service role only — used for rate limiting reveals.
