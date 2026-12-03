/** STUN-only fallback when /api/turn is unavailable. */
function stunOnly(): RTCIceServer[] {
  return [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ];
}

/**
 * ICE servers for 1:1 calls. Prefer the authenticated /api/turn route so
 * TURN credentials are not compiled into NEXT_PUBLIC static JS. Falls back
 * to STUN-only (and optionally legacy NEXT_PUBLIC_TURN_* if still set) when
 * the route is unreachable so calls keep working during deploy.
 */
export async function iceServers(): Promise<RTCIceServer[]> {
  try {
    const res = await fetch("/api/turn", { credentials: "same-origin" });
    if (res.ok) {
      const data = (await res.json()) as { iceServers?: RTCIceServer[] };
      if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
        return data.iceServers;
      }
    }
  } catch {
    // Fall through.
  }

  const servers = stunOnly();
  const host = process.env.NEXT_PUBLIC_TURN_HOST;
  const user = process.env.NEXT_PUBLIC_TURN_USER;
  const pass = process.env.NEXT_PUBLIC_TURN_PASS;
  if (host && user && pass) {
    servers.push({
      urls: [`turn:${host}:3478?transport=udp`, `turn:${host}:3478?transport=tcp`],
      username: user,
      credential: pass,
    });
  }
  return servers;
}

/** Sync helper for call sites that cannot await yet — STUN (+ legacy env). */
export function iceServersSync(): RTCIceServer[] {
  const servers = stunOnly();
  const host = process.env.NEXT_PUBLIC_TURN_HOST;
  const user = process.env.NEXT_PUBLIC_TURN_USER;
  const pass = process.env.NEXT_PUBLIC_TURN_PASS;
  if (host && user && pass) {
    servers.push({
      urls: [`turn:${host}:3478?transport=udp`, `turn:${host}:3478?transport=tcp`],
      username: user,
      credential: pass,
    });
  }
  return servers;
}

/** Wait until ICE candidates are in the local SDP (avoids lost trickle races). */
export function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 4000) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    pc.addEventListener("icegatheringstatechange", onChange);
    setTimeout(done, timeoutMs);
  });
}
