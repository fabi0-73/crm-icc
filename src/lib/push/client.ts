"use client";

import { createClient } from "@/lib/supabase/client";
import { subscribeToPush } from "@/lib/notify";

/**
 * Subscribe this browser to Web Push (if permission is granted and a VAPID key
 * is configured) and persist the subscription so the server-side sender can
 * reach this device when the app is closed. Best-effort and idempotent — a
 * device that re-subscribes claims the endpoint for the signed-in user
 * (replacing any previous account on this browser). Returns true when stored.
 */
export async function savePushSubscription(): Promise<boolean> {
  try {
    const sub = await subscribeToPush();
    if (!sub) return false;

    const json = sub.toJSON();
    const endpoint = json.endpoint;
    const p256dh = json.keys?.p256dh;
    const auth = json.keys?.auth;
    if (!endpoint || !p256dh || !auth) return false;

    const supabase = createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return false;

    const payload = {
      p_endpoint: endpoint,
      p_p256dh: p256dh,
      p_auth: auth,
      p_user_agent:
        typeof navigator !== "undefined"
          ? navigator.userAgent.slice(0, 300)
          : null,
    };
    const first = await supabase.rpc("save_my_push_subscription", payload);
    if (!first.error) return true;
    const second = await supabase.rpc("save_my_push_subscription", payload);
    return !second.error;
  } catch {
    return false;
  }
}

/**
 * Drop only THIS browser/device push endpoint so sign-out does not kill the
 * phone session's subscriptions. Safe to call when push was never registered.
 */
export async function clearThisDevicePushSubscription(): Promise<void> {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }
    const reg =
      (await navigator.serviceWorker.getRegistration("/")) ||
      (await navigator.serviceWorker.ready.catch(() => null));
    const sub = await reg?.pushManager?.getSubscription();
    if (!sub) return;

    const endpoint = sub.endpoint;
    try {
      const supabase = createClient();
      await supabase.from("push_subscriptions").delete().eq("endpoint", endpoint);
    } catch {
      /* best-effort */
    }
    try {
      await sub.unsubscribe();
    } catch {
      /* best-effort */
    }
  } catch {
    /* best-effort */
  }
}
