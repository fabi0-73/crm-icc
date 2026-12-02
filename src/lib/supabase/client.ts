import { createBrowserClient } from "@supabase/ssr";

/**
 * Browser Supabase client. Realtime timeouts are raised so high-RTT
 * regions (USA → EU origin) do not drop the socket on a single slow ping.
 */
export function createClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      realtime: {
        timeout: 40_000,
        heartbeatIntervalMs: 25_000,
      },
    },
  );
}
