-- get_my_assistant_status was STABLE, so PostgREST ran it in a read-only
-- transaction. The body still calls ensure_assistant_work_row, which inserts.
-- Every poll failed with SQLSTATE 25006 (surfaced as HTTP 405).
-- VOLATILE matches the write. The client already calls this RPC with POST.

alter function public.get_my_assistant_status() volatile;
