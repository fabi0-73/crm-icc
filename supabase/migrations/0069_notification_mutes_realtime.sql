-- Publish notification_mutes so a mute set on another device reaches
-- this tab without waiting for window focus. FULL replica identity so a
-- DELETE still carries user_id and matches the realtime filter.

alter table public.notification_mutes replica identity full;

do $$
begin
  alter publication supabase_realtime add table public.notification_mutes;
exception
  when duplicate_object then null;
  when undefined_object then null;
end $$;
