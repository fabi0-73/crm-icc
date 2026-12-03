"use client";

/**
 * LiveKit group-call transport.
 *
 * Replaces the hand-rolled full mesh for group calls: every participant sends
 * one copy of their media to LiveKit's SFU and receives the others back,
 * instead of building a peer connection to every other person. That removes
 * the O(n²) uplink ceiling and the whole class of "one pair never connected"
 * failures — there are no pairings left to fail.
 *
 * Ringing/invites are NOT handled here; those stay on call_signals so the
 * incoming-call UX, notifications and permissions are unchanged. This module
 * only moves the media.
 *
 * Participants are surfaced as { id, name, stream, hasVideo, muted, sharing }
 * — the shape CallGrid renders — and each participant keeps a STABLE
 * MediaStream across updates so <video> elements aren't torn down and
 * re-bound on every track change.
 */

import {
  Room,
  RoomEvent,
  Track,
  VideoQuality,
  type ParticipantTrackPermission,
  type RemoteParticipant,
  type ScreenShareCaptureOptions,
  type TrackPublishOptions,
} from "livekit-client";
import {
  SCREEN_SHARE_PROFILE,
  capsBreakCapture,
  planGroupVideo,
  type GroupView,
  type LayerChoice,
} from "@/lib/call/screen-share";

export type LiveKitParticipant = {
  id: string;
  name: string;
  stream: MediaStream;
  hasVideo: boolean;
  muted: boolean;
  sharing: boolean;
};

export type CallRoomHandle = {
  room: Room;
  setMic: (on: boolean) => Promise<void>;
  setCamera: (on: boolean) => Promise<void>;
  /** Returns the resulting state (false if the user cancelled the picker). */
  setScreenShare: (on: boolean) => Promise<boolean>;
  /** What the viewer's screen shows, so each video is fetched at the size
   *  it is displayed (see planGroupVideo). */
  setView: (view: GroupView) => void;
  /** This person's microphone, for mixing into a local recording. */
  micTrack: () => MediaStreamTrack | null;
  /** Tell everyone in the call (and anyone who joins) that we record. */
  setRecording: (on: boolean) => void;
  disconnect: () => Promise<void>;
};

type UpdatePayload = {
  participants: LiveKitParticipant[];
  localStream: MediaStream | null;
  localSharing: boolean;
};

type Pub = {
  kind: Track.Kind;
  source?: Track.Source;
  isMuted: boolean;
  track?: { mediaStreamTrack?: MediaStreamTrack };
};

/** Mirror a participant's published tracks into one long-lived MediaStream. */
function syncStream(
  key: string,
  publications: Pub[],
  cache: Map<string, MediaStream>,
): { stream: MediaStream; hasVideo: boolean; muted: boolean; sharing: boolean } {
  let stream = cache.get(key);
  if (!stream) {
    stream = new MediaStream();
    cache.set(key, stream);
  }

  const wanted = new Map<string, MediaStreamTrack>();
  const audioPubs = publications.filter((p) => p.kind === Track.Kind.Audio);
  const muted =
    audioPubs.length > 0 && audioPubs.every((p) => p.isMuted);
  // Sharing = they published a screen track. Do NOT require a live subscribed
  // MediaStreamTrack: minimize/pause disables remote screen layers and would
  // briefly clear `sharing`, which re-fired idle "away" toasts for supervisors.
  const sharing = publications.some(
    (p) =>
      p.source === Track.Source.ScreenShare &&
      p.track?.mediaStreamTrack?.readyState !== "ended",
  );

  for (const pub of publications) {
    if (pub.kind !== Track.Kind.Audio) continue;
    const mst = pub.track?.mediaStreamTrack;
    if (!mst) continue;
    wanted.set(mst.id, mst);
  }

  const videos = publications.filter(
    (p) => p.kind === Track.Kind.Video && p.track?.mediaStreamTrack,
  );
  const liveScreen = videos.find(
    (p) =>
      p.source === Track.Source.ScreenShare &&
      p.track?.mediaStreamTrack?.readyState === "live",
  );
  const liveCam = videos.find(
    (p) =>
      p.source !== Track.Source.ScreenShare &&
      p.track?.mediaStreamTrack?.readyState === "live",
  );
  // A live screen wins so the tile is not stuck on the camera. A screen
  // publication whose track has ended must not cover a live camera — that
  // is the frozen frame after a share stops or the tab wakes. A live screen
  // still counts while LiveKit reports the pub muted (common until the
  // first frame).
  const display = liveScreen ?? liveCam ?? videos[0];
  if (display?.track?.mediaStreamTrack) {
    wanted.set(
      display.track.mediaStreamTrack.id,
      display.track.mediaStreamTrack,
    );
  }
  const hasVideo = Boolean(
    display?.track?.mediaStreamTrack &&
      display.track.mediaStreamTrack.readyState === "live",
  );

  for (const t of stream.getTracks()) {
    if (!wanted.has(t.id)) stream.removeTrack(t);
  }
  for (const t of wanted.values()) {
    if (!stream.getTracks().some((x) => x.id === t.id)) stream.addTrack(t);
  }
  return { stream, hasVideo, muted, sharing };
}

function publicationsOf(p: RemoteParticipant): Pub[] {
  const out: Pub[] = [];
  p.trackPublications.forEach((pub) => {
    out.push({
      kind: pub.kind,
      source: pub.source,
      isMuted: pub.isMuted,
      track: pub.track
        ? { mediaStreamTrack: pub.track.mediaStreamTrack }
        : undefined,
    });
  });
  return out;
}

/**
 * Screen-share capture: starts small (SCREEN_SMALL), and applyScreenQuality
 * re-sizes the capture itself while anyone has the screen enlarged. "detail"
 * tells the encoder this is text/UI, not motion.
 */
export function screenShareCaptureOptions(): ScreenShareCaptureOptions {
  const p = SCREEN_SMALL;
  return {
    ...(capsBreakCapture()
      ? {}
      : {
          resolution: {
            width: p.width,
            height: p.height,
            frameRate: p.maxFramerate,
          },
        }),
    contentHint: "detail",
    audio: false,
    selfBrowserSurface: "exclude",
    surfaceSwitching: "include",
  };
}

/**
 * Screen-share publishing: ONE layer in H.264, small until someone
 * enlarges it.
 *
 * Small by default (SCREEN_SMALL: half size, 8 fps, ≤0.6 Mbps): a wall of
 * screens shows each one a few hundred pixels wide, and every sharer
 * sending full 1080p at up to 4 Mbps saturated the office upload — the
 * server logged dozens of upload-loss events in one call, and voices broke
 * up with it — while weak laptops spent their processor encoding it. When
 * an admin or manager enlarges a screen, their browser asks that sharer for
 * full size (see the "screen-stage" messages in connectCallRoom), and the
 * same single layer is switched up in place.
 *
 * One layer because the ask is a constant 1080p: with simulcast the browser
 * fills the small layers first, so a sharer whose uplink or CPU could not
 * carry all three starved the 1080p one for everybody at once.
 *
 * H.264 because of what it costs everyone else. The 1080p change went out
 * in VP8, and a day later people reported 100% CPU and "Aw, Snap!" crashes:
 * almost no PC decodes VP8 on its graphics chip, so every visible 1080p
 * share was a software decode (~17 ms of CPU a frame, measured), multiplied
 * by every screen on the wall. H.264 is decoded in hardware on nearly every
 * PC and phone (~1 ms a frame), came out sharper for text at the same
 * ceiling, and needs no SVC mode (livekit-client forces VP9/AV1 into one
 * that overrides the "detail" content hint). Under pressure the encoder
 * sheds frames, not pixels (maintain-resolution), so text stays sharp.
 */
export function screenSharePublishOptions(): TrackPublishOptions {
  return {
    videoCodec: "h264",
    simulcast: false,
    // Starts small; applyScreenQuality sets the size, and raises all three
    // while anyone has this screen enlarged.
    screenShareEncoding: {
      maxBitrate: SCREEN_SMALL.maxBitrate,
      maxFramerate: SCREEN_SMALL.maxFramerate,
    },
    degradationPreference: "maintain-resolution",
  };
}

/**
 * How a shared screen is captured and sent while nobody has it enlarged —
 * and while an admin or manager has (SCREEN_FULL).
 *
 * The size and frame rate are set on the CAPTURE (applyConstraints), not
 * only on the encoder. Measured 2026-10-08 on the live server: Chrome on
 * Windows encodes these shares in software (OpenH264), and capturing the
 * desktop at 1080p/15 fps only for the encoder to halve it and drop every
 * other frame cost a sharer ~25% of a core; capturing 960×540 at 5 fps costs
 * ~12%. Enlarged went from ~37% (1080p/15) to ~29% (1080p/10). Weak laptops
 * pay several times that. Height stays ≥360: below it Chrome refuses the
 * graphics chip's encoder even where it has one.
 */
const SCREEN_SMALL = {
  width: 960,
  height: 540,
  maxBitrate: 600_000,
  maxFramerate: 5,
} as const;
const SCREEN_FULL = {
  width: SCREEN_SHARE_PROFILE.maxWidth,
  height: SCREEN_SHARE_PROFILE.maxHeight,
  maxBitrate: SCREEN_SHARE_PROFILE.sfuMaxBitrate,
  maxFramerate: 10,
} as const;
/** "I have your screen enlarged" — repeated while true, forgotten if not. */
const STAGE_TOPIC = "screen-stage";
const STAGE_PING_MS = 10_000;
const STAGE_TTL_MS = 25_000;

/** The only roles that see shared screens. Everyone else (the dialers)
 *  sees no one's screen but their own. */
const SCREEN_SUPERVISORS = new Set(["admin", "owner", "manager"]);
const isSupervisor = (p: { attributes?: Record<string, string> }) =>
  SCREEN_SUPERVISORS.has(p.attributes?.role ?? "");

const QUALITY: Record<Exclude<LayerChoice, "off">, VideoQuality> = {
  low: VideoQuality.LOW,
  medium: VideoQuality.MEDIUM,
  high: VideoQuality.HIGH,
};

/**
 * Join a call's LiveKit room and keep `onUpdate` fed with the current
 * participants and local preview stream.
 */
export async function connectCallRoom(opts: {
  url: string;
  token: string;
  video: boolean;
  /** Publish microphone on join. Defaults to true. */
  micEnabled?: boolean;
  /** Publish camera on join when `video` is true. Defaults to true. */
  cameraEnabled?: boolean;
  onUpdate: (payload: UpdatePayload) => void;
  onDisconnected: () => void;
  onLocalMic?: (muted: boolean) => void;
  /** Names of the other participants recording this call right now. */
  onRecorders?: (names: string[]) => void;
  /**
   * Whether the person wants their microphone on — the mute button. The
   * microphone is held to it whenever LiveKit (re)publishes or unmutes it,
   * so a mute pressed while still connecting, or a track restored after a
   * reconnect, can never broadcast while the button says "muted".
   */
  micWanted?: () => boolean;
  /** The browser refused the microphone or camera (blocked, in use). */
  onMediaError?: (err: unknown) => void;
}): Promise<CallRoomHandle> {
  const {
    url,
    token,
    video,
    micEnabled = true,
    cameraEnabled = true,
    onUpdate,
    onDisconnected,
    onLocalMic,
    onRecorders,
    micWanted = () => true,
    onMediaError,
  } = opts;

  const room = new Room({
    // adaptiveStream sizes each subscription from elements passed to
    // track.attach(). We render raw MediaStreams instead, so it never saw an
    // element: every viewer asked for every top layer, and after any
    // congestion pause it switched the video off for good (livekit-client
    // 2.22 RemoteVideoTrack.setStreamState → no visible element → disabled).
    // Layers are chosen explicitly instead — see applyVideoPlan.
    adaptiveStream: false,
    // Publishers stop encoding layers nobody is subscribed to.
    dynacast: true,
    videoCaptureDefaults: {
      // Match the 1:1 path: a 16:9 source so widescreen tiles don't have to
      // crop into the middle of the picture.
      // 540p at 15 fps: camera tiles are small, and encoding 720p at 24 fps
      // (plus its simulcast layers) is real work for a weak laptop.
      resolution: { width: 960, height: 540, frameRate: 15 },
      facingMode: "user",
    },
  });

  const remoteStreams = new Map<string, MediaStream>();
  const localCache = new Map<string, MediaStream>();
  let view: GroupView = { layout: "grid" };
  let lastPeers: { id: string; sharing: boolean }[] = [];

  /** Ask the SFU for exactly the layer each video is displayed at. The
   *  setters are no-ops when nothing changed, so this runs on every update. */
  // The screen this viewer has enlarged; its sharer sends full size while
  // we (or another admin/manager) keep it there.
  let stageTarget: string | null = null;
  const sendStage = (id: string, on: boolean) => {
    const payload = new TextEncoder().encode(JSON.stringify({ on }));
    void room.localParticipant
      .publishData(payload, { reliable: true, topic: STAGE_TOPIC, destinationIdentities: [id] })
      .catch(() => undefined);
  };
  const updateStage = (peers: { id: string; sharing: boolean }[]) => {
    // Full size only for a screen someone deliberately enlarged (not one
    // that opened by itself) and only while they can see it: a sharer at
    // full size works ~3× harder, and the auto-opened stage kept the first
    // sharer there all day.
    const focus =
      view.layout === "focus" && view.enlarged && !pageHidden() ? view.focusId : null;
    const target =
      focus && peers.some((p) => p.id === focus && p.sharing) ? focus : null;
    if (target === stageTarget) return;
    if (stageTarget) sendStage(stageTarget, false);
    stageTarget = target;
    if (target) sendStage(target, true);
  };
  const stagePing = setInterval(() => {
    if (stageTarget) sendStage(stageTarget, true);
  }, STAGE_PING_MS);

  /**
   * The call's tab is hidden (minimized, another tab, or a window fully on
   * top — Chrome reports that as hidden too) and not recording: no video is
   * worth fetching. With every viewer's copy paused, a sharer's browser
   * stops encoding altogether (dynacast); it resumes within a second when
   * the tab is shown again. A recording captures this tab, so it keeps all.
   */
  const pageHidden = () =>
    typeof document !== "undefined" && document.visibilityState === "hidden" && !recordingOn;
  // True after we actually paused video for a hidden tab. Recording never
  // sets this: pageHidden() stays false, so the capture is left alone.
  let videosPausedForHide = pageHidden();
  const onVisibility = () => {
    const hidden = pageHidden();
    if (hidden) {
      videosPausedForHide = true;
      applyVideoPlan(lastPeers);
      return;
    }
    const resume = videosPausedForHide;
    videosPausedForHide = false;
    applyVideoPlan(lastPeers);
    if (!resume) return;
    // Subscriptions were paused while the tab was hidden. Turn back on what
    // the current view wants, then bounce those so a frozen decoder restarts.
    // Skip the bounce while recording — disabling the subscription blanks the
    // tab capture.
    if (!recordingOn) {
      room.remoteParticipants.forEach((participant) => {
        participant.videoTrackPublications.forEach((pub) => {
          if (!pub.isSubscribed || !pub.isEnabled) return;
          pub.setEnabled(false);
          pub.setEnabled(true);
        });
      });
      room.localParticipant.videoTrackPublications.forEach((pub) => {
        const track = pub.track?.mediaStreamTrack;
        // Only unstick a capture that is supposed to be live. A camera the
        // user switched off stays off.
        if (!track || track.readyState !== "live" || !track.enabled) return;
        track.enabled = false;
        track.enabled = true;
      });
    }
    emit();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }

  const applyVideoPlan = (peers: { id: string; sharing: boolean }[]) => {
    lastPeers = peers;
    updateStage(peers);
    const plan = planGroupVideo(
      peers,
      pageHidden() ? { layout: "mini", shownId: null } : view,
    );
    room.remoteParticipants.forEach((participant) => {
      const choice = plan.get(participant.identity);
      if (!choice) return;
      participant.videoTrackPublications.forEach((pub) => {
        if (!pub.isSubscribed) return;
        const layer =
          pub.source === Track.Source.ScreenShare ? choice.screen : choice.camera;
        if (layer === "off") {
          pub.setEnabled(false);
          return;
        }
        pub.setEnabled(true);
        pub.setVideoQuality(QUALITY[layer]);
      });
    });
  };

  /**
   * Screen privacy: a shared screen — whoever shares it, admins and
   * managers included — is visible to admins and managers only; dialers
   * watch no one's screen. Enforced by the SFU (subscription permissions),
   * not by hiding tiles, so a modified browser cannot watch either; the role
   * comes from each person's server-issued token (createCallToken).
   *
   * Restricted only while this participant is sharing: everyone else keeps
   * every other track (microphone, camera) by name, and the list is redone
   * whenever someone joins, a track of ours comes or goes, or the connection
   * is restored. Outside a share everything is open, so a slip here can
   * never cost anyone the audio.
   *
   * `shareWanted` is the intent, not "is a screen published right now": a
   * full reconnect unpublishes and republishes every track, and reading the
   * publications mid-way opened the screen to everyone for the rest of it.
   */
  let screenRestricted = false;
  let shareWanted = false;
  const applyScreenPrivacy = () => {
    const me = room.localParticipant;
    if (!shareWanted) {
      if (screenRestricted) me.setTrackSubscriptionPermissions(true);
      screenRestricted = false;
      return;
    }
    const open: string[] = [];
    me.trackPublications.forEach((pub) => {
      if (pub.source !== Track.Source.ScreenShare && pub.trackSid) {
        open.push(pub.trackSid);
      }
    });
    const perms: ParticipantTrackPermission[] = [];
    room.remoteParticipants.forEach((p) => {
      perms.push(
        isSupervisor(p)
          ? { participantIdentity: p.identity, allowAll: true }
          : { participantIdentity: p.identity, allowedTrackSids: open },
      );
    });
    me.setTrackSubscriptionPermissions(false, perms);
    screenRestricted = true;
  };
  const localSharing = () =>
    Boolean(room.localParticipant.getTrackPublication(Track.Source.ScreenShare));

  // Admins/managers who have our screen enlarged, with when that lapses.
  const stageWatchers = new Map<string, number>();
  let appliedSender: RTCRtpSender | null = null;
  let appliedFull: boolean | null = null;
  let qualityChain: Promise<void> = Promise.resolve();
  const applyScreenQuality = () => {
    qualityChain = qualityChain.then(async () => {
      const now = Date.now();
      for (const [id, until] of stageWatchers) {
        if (until <= now) stageWatchers.delete(id);
      }
      const full = stageWatchers.size > 0;
      const screen = room.localParticipant.getTrackPublication(Track.Source.ScreenShare)
        ?.track;
      const sender = screen?.sender ?? null;
      if (!screen || !sender || (sender === appliedSender && full === appliedFull)) return;
      // LiveKit changes this sender's parameters too (dynacast pauses and
      // resumes it as viewers come and go) and serializes its own changes
      // through this lock. Two setParameters in flight at once can fail its
      // resume — measured: a manager's tab coming back while asking for full
      // size left the share frozen for everyone — so ours waits its turn.
      // Private in livekit-client 2.22; without it we just go unlocked.
      const lock = (screen as unknown as { senderLock?: { lock(): Promise<() => void> } })
        .senderLock;
      const release = typeof lock?.lock === "function" ? await lock.lock() : undefined;
      let held = Boolean(release);
      const unlock = () => {
        if (held) release?.();
        held = false;
      };
      try {
        const params = sender.getParameters();
        const enc = params.encodings?.[0];
        if (!enc) return;
        const q = full ? SCREEN_FULL : SCREEN_SMALL;
        // Only these: LiveKit's dynacast owns `active` and keeps it.
        enc.maxBitrate = q.maxBitrate;
        enc.maxFramerate = q.maxFramerate;
        // Safari 17 captures badly when given a size (capsBreakCapture), so
        // there the encoder halves it instead.
        const sizeOnEncoder = capsBreakCapture();
        enc.scaleResolutionDownBy = sizeOnEncoder && !full ? 2 : 1;
        await sender.setParameters(params);
        unlock();
        await screen.mediaStreamTrack
          .applyConstraints(
            sizeOnEncoder
              ? { frameRate: { max: q.maxFramerate } }
              : {
                  width: { max: q.width },
                  height: { max: q.height },
                  frameRate: { max: q.maxFramerate },
                },
          )
          .catch(() => undefined);
        appliedSender = sender;
        appliedFull = full;
      } catch {
        /* the share ended meanwhile */
      } finally {
        unlock();
      }
    });
  };
  const stageExpiry = setInterval(() => {
    if (stageWatchers.size > 0) applyScreenQuality();
  }, 5_000);

  const emit = () => {
    const participants: LiveKitParticipant[] = [];
    room.remoteParticipants.forEach((p) => {
      const { stream, hasVideo, muted, sharing } = syncStream(
        p.identity,
        publicationsOf(p),
        remoteStreams,
      );
      participants.push({
        id: p.identity,
        name: p.name || "Participant",
        stream,
        hasVideo,
        muted,
        sharing,
      });
    });

    // Drop caches for participants who have left so streams don't leak.
    for (const key of [...remoteStreams.keys()]) {
      if (!room.remoteParticipants.has(key)) remoteStreams.delete(key);
    }

    const localPubs: Pub[] = [];
    room.localParticipant.trackPublications.forEach((pub) => {
      if (pub.kind !== Track.Kind.Video) return;
      localPubs.push({
        kind: pub.kind,
        source: pub.source,
        isMuted: pub.isMuted,
        track: pub.track
          ? { mediaStreamTrack: pub.track.mediaStreamTrack }
          : undefined,
      });
    });
    const local = syncStream("self", localPubs, localCache);

    applyVideoPlan(participants);

    onUpdate({
      participants,
      localStream: local.stream.getTracks().length > 0 ? local.stream : null,
      localSharing: local.sharing,
    });
  };

  // ── Recording notices ─────────────────────────────────────────────
  // Recording is known to admins and managers only. The notice is a
  // reliable data message addressed to their identities alone — never
  // broadcast — so nobody else's browser receives it at all. Resent to each
  // admin or manager who joins mid-recording. Kept as a map of identity →
  // name so a recorder who leaves drops off the list.
  const RECORDING_TOPIC = "recording";
  let recordingOn = false;
  const recorders = new Map<string, string>();
  const sendRecording = (only?: string[]) => {
    const to = only ?? [];
    if (!only) {
      room.remoteParticipants.forEach((p) => {
        if (isSupervisor(p)) to.push(p.identity);
      });
    }
    if (to.length === 0) return;
    const payload = new TextEncoder().encode(JSON.stringify({ on: recordingOn }));
    void room.localParticipant
      .publishData(payload, {
        reliable: true,
        topic: RECORDING_TOPIC,
        destinationIdentities: to,
      })
      .catch(() => undefined);
  };
  const reportRecorders = () => onRecorders?.([...recorders.values()]);

  /** Mute the microphone again if it is live while the button says muted. */
  const holdMicToButton = (pub: { source?: Track.Source; isMuted: boolean }) => {
    if (pub.source !== Track.Source.Microphone || pub.isMuted || micWanted()) {
      return false;
    }
    void room.localParticipant.setMicrophoneEnabled(false).catch(() => {
      // Muting must not fail silently: cut the audio at the source.
      const t = room.localParticipant.getTrackPublication(Track.Source.Microphone)
        ?.track?.mediaStreamTrack;
      if (t) t.enabled = false;
    });
    return true;
  };

  const onMuteChange = (
    pub: { kind: Track.Kind; source?: Track.Source; isMuted: boolean },
    participant: { isLocal?: boolean },
  ) => {
    emit();
    if (participant.isLocal && pub.source === Track.Source.Microphone) {
      if (holdMicToButton(pub)) return;
      onLocalMic?.(pub.isMuted);
    }
  };

  room
    .on(RoomEvent.ParticipantConnected, (p: RemoteParticipant) => {
      if (shareWanted) applyScreenPrivacy();
      if (recordingOn && isSupervisor(p)) sendRecording([p.identity]);
      emit();
    })
    .on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
      if (recorders.delete(p.identity)) reportRecorders();
      if (stageWatchers.delete(p.identity)) applyScreenQuality();
      emit();
    })
    .on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
      // Only an admin or manager may ask for a full-size screen.
      if (topic === STAGE_TOPIC && participant && isSupervisor(participant)) {
        try {
          const { on } = JSON.parse(new TextDecoder().decode(payload)) as { on?: boolean };
          if (on) stageWatchers.set(participant.identity, Date.now() + STAGE_TTL_MS);
          else stageWatchers.delete(participant.identity);
          applyScreenQuality();
        } catch {
          /* not ours */
        }
        return;
      }
      // Only an admin or manager may raise the badge.
      if (topic !== RECORDING_TOPIC || !participant || !isSupervisor(participant)) return;
      try {
        const { on } = JSON.parse(new TextDecoder().decode(payload)) as { on?: boolean };
        if (on) recorders.set(participant.identity, participant.name || "Someone");
        else recorders.delete(participant.identity);
        reportRecorders();
      } catch {
        /* not ours */
      }
    })
    .on(RoomEvent.TrackSubscribed, emit)
    .on(RoomEvent.TrackUnsubscribed, emit)
    .on(RoomEvent.TrackMuted, onMuteChange)
    .on(RoomEvent.TrackUnmuted, onMuteChange)
    .on(RoomEvent.LocalTrackPublished, (pub) => {
      holdMicToButton(pub);
      if (shareWanted) applyScreenPrivacy();
      // A republished screen has a new sender: size it again.
      if (pub.source === Track.Source.ScreenShare) applyScreenQuality();
      emit();
    })
    .on(RoomEvent.LocalTrackUnpublished, (pub) => {
      // A share that really ended has a stopped track (the browser's "Stop
      // sharing" bar, or ours); a reconnect republishes the live one.
      if (
        pub.source === Track.Source.ScreenShare &&
        pub.track?.mediaStreamTrack?.readyState !== "live"
      ) {
        shareWanted = false;
        stageWatchers.clear();
      }
      applyScreenPrivacy();
      emit();
    })
    .on(RoomEvent.Reconnected, () => {
      if (shareWanted) applyScreenPrivacy();
      applyScreenQuality();
    })
    .on(RoomEvent.Disconnected, () => {
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(stagePing);
      clearInterval(stageExpiry);
      remoteStreams.clear();
      localCache.clear();
      onDisconnected();
    });

  try {
    await room.connect(url, token);
  } catch (err) {
    document.removeEventListener("visibilitychange", onVisibility);
    clearInterval(stagePing);
    clearInterval(stageExpiry);
    void room.disconnect().catch(() => undefined);
    throw err;
  }

  // Publish our media using the lobby (or default) choices so the user is
  // not live unmuted / on-camera before they opted in — and as the mute
  // button stands NOW: it may have been pressed while we were connecting.
  // A refused microphone or camera no longer stops anyone joining: they
  // join without it and are told why.
  try {
    await room.localParticipant.setMicrophoneEnabled(micEnabled && micWanted());
  } catch (err) {
    onMediaError?.(err);
    onLocalMic?.(true);
  }
  if (video && cameraEnabled) {
    try {
      await room.localParticipant.setCameraEnabled(true);
    } catch (err) {
      onMediaError?.(err);
    }
  }

  // Browsers can hold remote audio until a gesture; joining is one.
  try {
    await room.startAudio();
  } catch {
    /* best-effort */
  }

  // Mute pressed after the microphone was published but before joining
  // finished (the camera prompt can take seconds): honour it now.
  const micPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
  if (micPub) holdMicToButton(micPub);

  emit();

  return {
    room,
    async setMic(on: boolean) {
      try {
        await room.localParticipant.setMicrophoneEnabled(on);
      } catch (err) {
        if (!on) {
          // Never leave a microphone live after "mute" was pressed.
          const t = room.localParticipant.getTrackPublication(Track.Source.Microphone)
            ?.track?.mediaStreamTrack;
          if (t) t.enabled = false;
        }
        emit();
        throw err;
      }
      emit();
    },
    async setCamera(on: boolean) {
      await room.localParticipant.setCameraEnabled(on);
      emit();
    },
    async setScreenShare(on: boolean) {
      // Before publishing: the screen's own track is not in the allowed list,
      // so it is restricted from its very first frame.
      if (on) {
        shareWanted = true;
        applyScreenPrivacy();
      }
      try {
        await room.localParticipant.setScreenShareEnabled(
          on,
          screenShareCaptureOptions(),
          screenSharePublishOptions(),
        );
        if (!on) {
          shareWanted = false;
          stageWatchers.clear();
        }
        applyScreenPrivacy();
        applyScreenQuality();
        emit();
        return on;
      } catch {
        // User dismissed the picker, or the browser refused.
        shareWanted = localSharing();
        applyScreenPrivacy();
        emit();
        return false;
      }
    },
    micTrack() {
      const pub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
      return pub?.track?.mediaStreamTrack ?? null;
    },
    setRecording(on: boolean) {
      recordingOn = on;
      sendRecording();
      applyVideoPlan(lastPeers);
    },
    setView(next: GroupView) {
      view = next;
      // Not emit(): that would feed React new state, and the caller runs
      // from a React effect.
      applyVideoPlan(lastPeers);
    },
    async disconnect() {
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(stagePing);
      clearInterval(stageExpiry);
      try {
        await room.disconnect();
      } catch {
        /* ignore */
      }
      remoteStreams.clear();
      localCache.clear();
    },
  };
}
