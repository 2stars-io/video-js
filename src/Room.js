import { Peer } from './Peer.js';
import { Message } from './Message.js';
import { VideoProcessor } from './VideoProcessor.js';
import { AvatarRenderer } from './AvatarRenderer.js';
import { Whiteboard } from './Whiteboard.js';
import { Transcription } from './Transcription.js';
import { AIParticipant } from './AIParticipant.js';
import {
  generateEcdhKeypair,
  generateRoomKey,
  wrapRoomKeyForPeer,
  unwrapRoomKey,
  encryptText,
  decryptText,
} from './crypto.js';
import {
  deriveSenderKey,
  encryptFrame,
  decryptFrame,
  newCounterState,
} from './sframe.js';

// Tiny event emitter (no Node 'events' dependency).
class Emitter {
  constructor() { this._listeners = new Map(); }
  on(event, fn) { (this._listeners.get(event) || this._listeners.set(event, new Set()).get(event)).add(fn); return this; }
  off(event, fn) { this._listeners.get(event)?.delete(fn); }
  once(event, fn) {
    const wrap = (...args) => { this.off(event, wrap); fn(...args); };
    this.on(event, wrap);
    return this;
  }
  emit(event, ...args) { this._listeners.get(event)?.forEach((fn) => { try { fn(...args); } catch (_) {} }); }
}

export class Room extends Emitter {
  constructor({ socket, mediasoupClient, mediapipe }) {
    super();
    this._socket = socket;
    this._mediasoupClient = mediasoupClient;
    this._mediapipe = mediapipe || null;
    this._videoProcessor = null;   // Phase 4C: virtual background
    this._avatarRenderer = null;   // Phase 4C: avatar mode
    this._cameraSourceStream = null; // raw getUserMedia stream we hold so we
                                     // can revert to it when bg/avatar is cleared

    this.roomCode = null;
    this.participantId = null;
    this.displayName = null;
    this.mode = null;                     // 'p2p' | 'sfu'
    this.iceServers = [];

    this.peers = new Map();              // participantId -> Peer
    this._localStream = null;
    this._screenStream = null;

    // Local camera/mic intent flags. These mirror what
    // setCameraEnabled() / setMicEnabled() were last asked to do,
    // independent of whether tracks have been published yet. We
    // broadcast the pair to peers via the `participant-state` socket
    // event so they can render the avatar placeholder when our camera
    // is disabled (a `track.enabled = false` sender keeps emitting
    // black frames — peers can't tell from the media alone). Also
    // re-broadcast whenever a new peer joins so they don't miss the
    // current state.
    this._videoEnabled = true;
    this._audioEnabled = true;

    // producerId -> { peer, consumer, mediaType }
    // Built up as we consume each producer; lets _onProducerClosed
    // route the close to the right peer and mediaType so the screen-share
    // tile (or any future media-typed track) actually gets torn down on
    // the receiver. Without this, "stop sharing" left peers stuck looking
    // at a frozen last frame.
    this._consumersByProducer = new Map();

    // D1.1 — auto-managed video subscriptions.
    // Mode 'all' (default): consume every producer the server announces,
    // matching pre-D1.1 behaviour. Mode 'top-n': only consume video/screen
    // for participants currently in the active-speakers set; audio is
    // always consumed. Switching modes re-evaluates existing producers.
    this._subscriptionMode = 'all';
    this._currentTopN = new Set();
    // producerId -> { participantId, mediaType, kind }. Populated for
    // every video/screen producer we ever heard about (consumed or not),
    // so when someone enters the top-N we can consume them on demand.
    this._videoProducerInfo = new Map();

    // P2P
    this._peerConnections = new Map();   // participantId -> RTCPeerConnection

    // SFU
    this._device = null;
    this._sendTransport = null;
    this._recvTransport = null;
    this._sendingProducers = new Map();  // 'camera-video'|'camera-audio'|'screen-video' -> producer
    // `new-producer` events that arrive while mode is 'sfu' but the recv
    // transport is still being negotiated. Drained once _recvTransport
    // exists so we don't lose tracks during the p2p→sfu bootstrap window
    // (otherwise different tabs end up with different blacked-out peers
    // depending on whose transport setup won the race).
    this._pendingProducers = [];

    // E2E messaging
    this._ecdh = null;
    this._roomKey = null;
    this._peerPubKeys = new Map();       // participantId -> JWK

    // E7 — background-tab session resilience.
    //
    // Page Visibility integration. When the tab is hidden, we:
    //   (a) Emit `visibility-changed { visible: false }` so consumer
    //       apps can render "you're in the background" UI;
    //   (b) Optionally pause local video tracks to conserve bandwidth
    //       + battery (off by default — most users want to stay
    //       camera-on; opt-in via option in connect()).
    //   (c) Tell the server via a `visibility` socket event so it can
    //       tolerate longer keepalive gaps before considering us
    //       disconnected.
    //
    // When visible again: reverse all three. If the socket dropped
    // while we were hidden, socket.io's reconnect kicks in
    // automatically and the existing `_onReconnected` rebuilds room
    // state.
    this._isBackgrounded = false;
    this._pauseVideoOnBackground = false; // toggleable via configurePresence()
    // Set of MediaStreamTracks WE specifically paused on background.
    // Resume on foreground only touches tracks in this set, so tracks
    // the user deliberately disabled (camera off button) stay off.
    this._pausedTracksOnBackground = new Set();
    this._visibilityHandler = null;

    // E4 — end-to-end media encryption (SFrame). Off by default; flip
    // via setMediaEncryption(true) once the room key is ready. When
    // enabled, every outgoing producer encrypts encoded frames and
    // every incoming consumer decrypts them. The SFU sees only opaque
    // ciphertext payloads — RTP headers (SSRC, seq, timestamp) stay
    // intact so routing keeps working.
    this._mediaEncryptionEnabled = false;
    // CryptoKey cache so we don't re-derive HKDF on every frame.
    // Keyed by participantId (== sender id). Each entry is the AES-GCM
    // key used to decrypt that sender's frames AND, for our own pid,
    // to encrypt our frames.
    this._senderKeys = new Map();        // participantId -> CryptoKey
    // Per-producer counter state for our outgoing producers. Each
    // producer gets its own counter so a publish/unpublish cycle
    // doesn't reuse IVs across keys.
    this._sframeCounters = new Map();    // producerId -> { counter: BigInt }
    // Track which senders/receivers we've already attached the
    // transform to — createEncodedStreams can only be called once
    // per RTC sender/receiver, so re-attaching during publish/republish
    // would throw.
    this._sframeAttachedSenders = new WeakSet();
    this._sframeAttachedReceivers = new WeakSet();

    // P2P only: maps a remote MediaStream's id to its semantic mediaType.
    // Fed by 'p2p-mediatype-info' socket events sent right before the sender
    // adds a screen-share track (the camera stream defaults to 'camera').
    this._streamMediaTypes = new Map();   // streamId -> 'camera' | 'screen'

    this._disconnected = false;          // idempotency guard
    this._whiteboard = null;             // lazy: created on first .whiteboard access
    this._transcription = null;          // lazy: created on first .transcription access
    this._aiParticipant = null;          // lazy: created on first .aiParticipant access
    /** @type {Set<HTMLVideoElement>} */
    this._attachedLocalVideos = new Set();

    // ---- Readiness signal --------------------------------------------
    // `room.ready` resolves once the SDK is FULLY usable: socket
    // connected + room joined + E2E room key established (so
    // sendMessage doesn't throw "key not yet established"). The
    // `room-ready` event fires at the same moment for consumers that
    // prefer event-style state machines over awaitables.
    this._isReady = false;
    /** @type {() => void} */
    this._readyResolve = () => {};
    this._readyPromise = new Promise((resolve) => { this._readyResolve = resolve; });
    // Self-bind room-key-ready → _markReady so the readiness signal
    // doesn't depend on call sites remembering to fire it.
    this.on('room-key-ready', () => this._markReady());
  }

  _markReady() {
    if (this._isReady) return;
    this._isReady = true;
    try { this._readyResolve(); } catch (_) {}
    this.emit('room-ready');
  }

  /** Promise that resolves once the room is fully usable (socket
   *  connected + joined + E2E key established). Stable reference. */
  get ready() { return this._readyPromise; }
  /** Synchronous boolean equivalent. */
  get isReady() { return this._isReady; }

  /**
   * Choose how the SDK manages remote video subscriptions.
   *
   *   'all'    (default) — consume every remote producer the server announces.
   *                        Right for ≤ 50-peer rooms where every face is on
   *                        screen.
   *   'top-n'            — only consume video/screen for participants in the
   *                        most-recent server-side active-speakers set.
   *                        Audio is always consumed. Bandwidth and CPU on
   *                        the receiver scale with the configured top-N
   *                        (server: SFU_ACTIVE_TOP_N, default 9) instead
   *                        of room size — required for rooms ≥ 100 peers.
   *
   * Switching modes re-evaluates existing subscriptions immediately:
   *   - 'all' → 'top-n': closes video consumers for participants outside
   *                      the current top-N (audio kept).
   *   - 'top-n' → 'all': consumes any video producers that were deferred.
   */
  setVideoSubscriptionMode(mode) {
    if (mode !== 'all' && mode !== 'top-n') {
      throw new Error(`setVideoSubscriptionMode: unknown mode "${mode}"`);
    }
    if (mode === this._subscriptionMode) return;
    this._subscriptionMode = mode;
    if (mode === 'all') {
      this._consumeAllDeferred().catch(() => {});
    } else {
      this._closeOutOfTopN().catch(() => {});
    }
  }

  /** Last active-speakers list received from the server (frozen copy). */
  get activeSpeakers() { return Array.from(this._currentTopN); }

  /**
   * E4 — toggle end-to-end media encryption.
   *
   * When enabled, every outgoing video/audio frame is encrypted with
   * AES-256-GCM under a per-sender key derived from the room's E2E
   * key (the same one chat already uses). The SFU sees only opaque
   * ciphertext; only other participants in the room can decrypt
   * because only they hold the room key.
   *
   * Latency cost: ~0.1-0.3ms per frame on a modern laptop (WebCrypto
   * is hardware-accelerated where available). Bandwidth cost: 10
   * bytes per frame (1 version + 1 kid + 8 ctr + the GCM tag is
   * already counted in mediasoup's overhead model).
   *
   * Requirements:
   *   - The browser must support RTCRtpSender.createEncodedStreams /
   *     RTCRtpReceiver.createEncodedStreams (Chromium 86+, Firefox
   *     115+ behind a flag, Safari 17+). Throws on unsupported
   *     browsers so callers can show a "your browser doesn't
   *     support E2E encryption" UI.
   *   - The room key must be ready (await `room.ready` first).
   *
   * Idempotent — calling with the same value is a no-op.
   */
  setMediaEncryption(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('setMediaEncryption: boolean required');
    if (this._mediaEncryptionEnabled === enabled) return;
    if (enabled && !this._roomKey) {
      throw new Error('setMediaEncryption: room key not ready (await room.ready first)');
    }
    if (enabled && !this._isInsertableStreamsSupported()) {
      throw new Error('setMediaEncryption: browser does not support encoded streams');
    }
    this._mediaEncryptionEnabled = enabled;
    if (!enabled) {
      // We can't UN-attach a transform once attached (the streams
      // pipeline keeps running for the lifetime of the sender/receiver).
      // Disabling here only stops NEW senders/receivers from being
      // wrapped. Callers who need a hard cut should leave + rejoin.
      return;
    }
    // Attach transforms to every existing producer + consumer that
    // doesn't already have one.
    for (const producer of this._sendingProducers.values()) {
      this._attachSenderTransform(producer).catch(() => {});
    }
    for (const rec of this._consumersByProducer.values()) {
      this._attachReceiverTransform(rec).catch(() => {});
    }
  }

  /** True if E2E media encryption is currently active for new + future tracks. */
  get isMediaEncryptionEnabled() { return this._mediaEncryptionEnabled; }

  /**
   * E6 moderation API — only callable when this participant joined
   * with role='moderator' (server-enforced via the JWT claim; we also
   * gate client-side as a UX courtesy so callers get a clear error
   * instead of a silent server-side reject).
   *
   * Each method returns a promise that resolves to the server's
   * `{ ok, ...result }` ack. Throws if not moderator.
   */
  async kickPeer(participantId, reason = null) {
    this._assertModerator('kickPeer');
    return this._modAck('mod-kick', { targetParticipantId: participantId, reason });
  }
  async mutePeer(participantId, kind /* 'audio' | 'video' */) {
    this._assertModerator('mutePeer');
    if (kind !== 'audio' && kind !== 'video') {
      throw new Error("mutePeer: kind must be 'audio' or 'video'");
    }
    return this._modAck('mod-mute', { targetParticipantId: participantId, kind });
  }
  async banPeer(participantId, { durationMs = null, reason = null } = {}) {
    this._assertModerator('banPeer');
    return this._modAck('mod-ban', { targetParticipantId: participantId, durationMs, reason });
  }
  async unbanPeer(participantId) {
    this._assertModerator('unbanPeer');
    return this._modAck('mod-unban', { targetParticipantId: participantId });
  }
  async lockRoom(locked = true) {
    this._assertModerator('lockRoom');
    return this._modAck('mod-lock-room', { locked: !!locked });
  }

  /** True if this participant joined as a moderator. */
  get isModerator() { return this.role === 'moderator'; }

  /**
   * E7 — explicit visibility / lifecycle state. True while the tab is
   * backgrounded (after `document.visibilityState === 'hidden'`). The
   * `visibility-changed` event fires on every transition so consumer
   * apps can render "Reconnecting..." or pause animations.
   */
  get isBackgrounded() { return this._isBackgrounded; }

  /**
   * E7 — opt-in: when the tab is backgrounded, automatically pause
   * the local video producer to save bandwidth + battery. Audio
   * stays live (the user expects to keep hearing the meeting and
   * being heard). Default is false — most apps prefer that the
   * camera light stay on so the user knows they're "still in the
   * room"; flip this to `true` for tabs the user is likely to
   * background often (chat sidebars, kiosk apps, etc.).
   */
  configurePresence({ pauseVideoOnBackground } = {}) {
    if (typeof pauseVideoOnBackground === 'boolean') {
      this._pauseVideoOnBackground = pauseVideoOnBackground;
    }
  }

  // Internal — called from connect() once the socket is wired. Listens
  // for the document's `visibilitychange` events. No-op in environments
  // without `document` (Node tests, server-side rendering) so this is
  // safe to call unconditionally.
  _attachVisibilityListener() {
    if (typeof document === 'undefined' || !document.addEventListener) return;
    if (this._visibilityHandler) return;
    const handler = () => {
      const hidden = document.visibilityState === 'hidden';
      if (hidden && !this._isBackgrounded) this._onBackgrounded();
      else if (!hidden && this._isBackgrounded) this._onForegrounded();
    };
    this._visibilityHandler = handler;
    document.addEventListener('visibilitychange', handler);
  }

  _detachVisibilityListener() {
    if (typeof document === 'undefined' || !this._visibilityHandler) return;
    document.removeEventListener('visibilitychange', this._visibilityHandler);
    this._visibilityHandler = null;
  }

  _onBackgrounded() {
    this._isBackgrounded = true;
    if (this._pauseVideoOnBackground && this._localStream) {
      for (const t of this._localStream.getVideoTracks()) {
        if (t.enabled) {
          try {
            t.enabled = false;
            this._pausedTracksOnBackground.add(t);
          } catch (_) {}
        }
      }
    }
    // Tell the server so it tolerates longer keepalive gaps before
    // considering us disconnected. Best-effort — if the socket is
    // already closing, the server falls back to default behaviour.
    try { this._socket?.emit('visibility', { visible: false }); } catch (_) {}
    this.emit('visibility-changed', { visible: false });
  }

  _onForegrounded() {
    this._isBackgrounded = false;
    // Resume only the tracks WE paused. Tracks the user deliberately
    // disabled (camera-off button) stay disabled.
    for (const t of this._pausedTracksOnBackground) {
      try { t.enabled = true; } catch (_) {}
    }
    this._pausedTracksOnBackground.clear();
    try { this._socket?.emit('visibility', { visible: true }); } catch (_) {}
    this.emit('visibility-changed', { visible: true });
    // If the socket dropped while we were hidden, socket.io's
    // reconnect kicks in automatically and our existing
    // `_onReconnected` rebuilds room state. No need to force it.
  }

  _assertModerator(method) {
    if (this.role !== 'moderator') {
      const e = new Error(`${method}: not a moderator (role=${this.role})`);
      e.code = 'forbidden';
      throw e;
    }
  }
  _modAck(event, payload) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${event} timeout`)), 5000);
      this._socket.emit(event, payload, (ack) => {
        clearTimeout(t);
        if (ack && ack.ok) resolve(ack);
        else reject(Object.assign(new Error(ack?.error || 'unknown'), { code: ack?.error }));
      });
    });
  }

  _isInsertableStreamsSupported() {
    return typeof RTCRtpSender !== 'undefined'
      && typeof RTCRtpSender.prototype.createEncodedStreams === 'function';
  }

  // Resolve (or derive + cache) the per-sender SFrame key for one
  // participantId. Both sides — the sender encrypting their own frames
  // and a receiver decrypting that sender's frames — call this to get
  // the same CryptoKey deterministically from the shared room key.
  async _getSenderKey(participantId) {
    let k = this._senderKeys.get(participantId);
    if (k) return k;
    k = await deriveSenderKey(this._roomKey, participantId);
    this._senderKeys.set(participantId, k);
    return k;
  }

  async _attachSenderTransform(producer) {
    if (!this._mediaEncryptionEnabled) return;
    const sender = producer && producer.rtpSender;
    if (!sender || !sender.createEncodedStreams) return;
    if (this._sframeAttachedSenders.has(sender)) return;
    this._sframeAttachedSenders.add(sender);

    const key = await this._getSenderKey(this.participantId);
    let counter = this._sframeCounters.get(producer.id);
    if (!counter) {
      counter = newCounterState();
      this._sframeCounters.set(producer.id, counter);
    }
    const { readable, writable } = sender.createEncodedStreams();
    readable
      .pipeThrough(new TransformStream({
        async transform(frame, controller) {
          try {
            const cipher = await encryptFrame(key, new Uint8Array(frame.data), counter);
            // EncodedFrame.data is mutable (writable ArrayBuffer slot).
            frame.data = cipher.buffer.slice(
              cipher.byteOffset, cipher.byteOffset + cipher.byteLength,
            );
            controller.enqueue(frame);
          } catch (err) {
            // Drop the frame — better silent loss than corrupt media.
            // Surfaces as a brief glitch; receivers will recover on the
            // next keyframe (video) or audio packet.
          }
        },
      }))
      .pipeTo(writable)
      .catch(() => {});
  }

  // E4.1 — close + recreate the camera producers using the current
  // _localStream + _mediaEncryptionEnabled state. Used by the
  // recording-mode disable/enable round-trip since libwebrtc doesn't
  // let us detach a FrameEncryptor from an in-flight RTCRtpSender.
  async _republishLocalTracks() {
    if (!this._localStream || !this._sendTransport) return;
    const closeKeys = ['camera-audio', 'camera-video'];
    for (const k of closeKeys) {
      const p = this._sendingProducers.get(k);
      if (!p) continue;
      try { p.close(); } catch (_) {}
      try { this._socket.emit('close-producer', { producerId: p.id }); } catch (_) {}
      this._sendingProducers.delete(k);
      this._sframeCounters.delete(p.id);
    }
    // Republish — re-runs the produce flow, which will (or won't)
    // attach the SFrame transform based on the current
    // _mediaEncryptionEnabled flag.
    await this._sfuPublishLocalTracks();
  }

  async _attachReceiverTransform(rec) {
    if (!this._mediaEncryptionEnabled) return;
    const receiver = rec && rec.consumer && rec.consumer.rtpReceiver;
    if (!receiver || !receiver.createEncodedStreams) return;
    if (this._sframeAttachedReceivers.has(receiver)) return;
    this._sframeAttachedReceivers.add(receiver);

    const senderPid = rec.peer && rec.peer.participantId;
    if (!senderPid) return;
    const key = await this._getSenderKey(senderPid);
    const { readable, writable } = receiver.createEncodedStreams();
    readable
      .pipeThrough(new TransformStream({
        async transform(frame, controller) {
          try {
            const plain = await decryptFrame(key, new Uint8Array(frame.data));
            frame.data = plain.buffer.slice(
              plain.byteOffset, plain.byteOffset + plain.byteLength,
            );
            controller.enqueue(frame);
          } catch (err) {
            // Decryption failure: tampered packet, wrong key (e.g.
            // sender on a different key generation), or pre-rotation
            // jitter. Drop and let the next keyframe restore visuals.
          }
        },
      }))
      .pipeTo(writable)
      .catch(() => {});
  }

  /**
   * Snapshot of peers currently sharing a screen, in arbitrary order.
   * Updated reactively on `peer-screen-stream-changed`. Pair with the
   * new `screen-share-started` / `screen-share-stopped` events when
   * the *transition* matters (toast notifications, tile mounts).
   */
  get screenSharers() {
    const out = [];
    for (const peer of this.peers.values()) {
      if (peer.screenStream && peer.screenStream.getTracks().length > 0) out.push(peer);
    }
    return out;
  }

  /**
   * Internal: emit screen-share-started / -stopped transitions for a
   * peer when their screenStream's track count crosses zero. Called
   * from the three code paths that mutate screen tracks.
   */
  _emitScreenShareTransition(peer) {
    const isSharingNow = !!(peer.screenStream && peer.screenStream.getTracks().length > 0);
    if (!this._screenSharingPeers) this._screenSharingPeers = new Set();
    const wasSharing = this._screenSharingPeers.has(peer.participantId);
    if (isSharingNow && !wasSharing) {
      this._screenSharingPeers.add(peer.participantId);
      this.emit('screen-share-started', peer);
    } else if (!isSharingNow && wasSharing) {
      this._screenSharingPeers.delete(peer.participantId);
      this.emit('screen-share-stopped', peer);
    }
  }

  // Lazy AI whiteboard accessor. Creates a Whiteboard SDK instance bound to
  // this room's socket on first read. Pair with WhiteboardEditor for a
  // drop-in UI, or consume the events directly:
  //   room.whiteboard.on('update', (m) => render(m.svg));
  //   room.whiteboard.on('shape-added', (sh) => addToCanvas(sh));
  //   await room.whiteboard.generate('flowchart of CPU cache');
  get whiteboard() {
    if (!this._whiteboard) {
      this._whiteboard = new Whiteboard({
        socket: this._socket,
        participantId: this.participantId,
      });
    }
    return this._whiteboard;
  }

  // Lazy transcription accessor. Captures the local mic via AudioWorklet
  // with VAD endpointing and ships per-utterance audio chunks to the server
  // for STT. Forwards `transcription` and `translation` socket events as
  // typed events on the returned object.
  //   await room.transcription.start({ language: 'en' });
  //   room.transcription.on('transcript', (e) => render(e.text));
  get transcription() {
    if (!this._transcription) {
      this._transcription = new Transcription({
        socket: this._socket,
        getLocalStream: () => this._localStream,
      });
    }
    return this._transcription;
  }

  // Lazy AI participant wrapper.
  //   room.aiParticipant.on('joined',  () => addAiTile());
  //   room.aiParticipant.on('voice',   ({audio, mimeType}) => playClip(audio, mimeType));
  //   await room.aiParticipant.invite({ displayName: 'Hebbs' });
  get aiParticipant() {
    if (!this._aiParticipant) {
      this._aiParticipant = new AIParticipant({
        socket: this._socket,
        room: this,
      });
    }
    return this._aiParticipant;
  }

  /**
   * Attach a <video> element to the local stream and keep it bound across
   * track-recovery swaps. Without this helper, consumers have to listen for
   * `local-stream-updated` and re-set srcObject themselves — Chrome doesn't
   * always re-render when tracks are swapped on an already-bound stream.
   *
   * Returns a `detach()` function. The element is auto-detached on
   * `room.disconnect()`.
   */
  attachLocalVideo(el) {
    if (!el) throw new Error('attachLocalVideo requires a video element');
    el.muted = true;        // local preview is always muted (avoid feedback)
    el.playsInline = true;
    el.autoplay = true;
    const bind = () => {
      if (!this._localStream) return;
      el.srcObject = null;
      el.srcObject = this._localStream;
      el.play().catch(() => { /* user-gesture autoplay restriction — fine */ });
    };
    bind();
    const onUpdated = () => bind();
    this.on('local-stream-updated', onUpdated);
    this.on('local-track-recovered', onUpdated);
    this._attachedLocalVideos.add(el);
    return () => {
      this.off('local-stream-updated', onUpdated);
      this.off('local-track-recovered', onUpdated);
      this._attachedLocalVideos.delete(el);
      try { el.srcObject = null; } catch (_) {}
    };
  }

  // ---------- Public API -------------------------------------------------
  async publish(stream, { constraints, autoRecover = true, autoFrame } = {}) {
    this._localStream = stream;
    // Tell anyone holding an attached <video> that the stream is ready —
    // attachLocalVideo() listens for this so consumers can call it before
    // publish() (the natural order in most apps) and still get the right
    // srcObject bound on the first paint.
    this.emit('local-stream-updated', { stream });
    // Remember how to ask for a fresh stream if a track ends mid-call.
    // Fall back to a sensible 720p profile if the caller didn't tell us.
    this._publishConstraints = constraints || {
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    };
    this._autoRecover = autoRecover;
    this._wireLocalTrackEnded();

    // Auto-frame: opt-in via the resolved per-key feature flag, or via an
    // explicit autoFrame:true override on publish(). Two effects:
    //   1. Set focusMode:continuous on the camera track (free, optical).
    //   2. Start a frame-only VideoProcessor that crops the published canvas
    //      around the user's face (~5fps face detection, every-frame crop).
    const effectiveAutoFrame = autoFrame !== undefined
      ? !!autoFrame
      : !!this.features?.['auto-frame'];
    if (effectiveAutoFrame) {
      this._tryApplyContinuousFocus(stream);
      // Defer the processor start so initial publish path runs first; we
      // replaceTrack with the canvas stream once it's producing frames.
      // Don't await — failure here shouldn't block publish.
      this._enableAutoFrame().catch((e) => console.warn('[Room] auto-frame failed:', e.message));
    }
    if (this.mode === 'sfu') {
      await this._sfuPublishLocalTracks();
      return;
    }
    // P2P: for every peer we know about, make sure we've offered (with our
    // tracks) so they can render us. Offers are intentionally deferred to
    // here rather than to _connect — connect typically runs before publish,
    // so _localStream isn't set yet at join-room time.
    for (const peer of this.peers.values()) {
      const existing = this._peerConnections.get(peer.participantId);
      if (!existing) {
        // No PC yet — we initiate.
        await this._p2pOfferTo(peer.participantId);
      } else {
        // PC was built by an inbound offer from this peer (rare). Add our
        // tracks if they're not already attached, then renegotiate.
        const senders = existing.getSenders();
        const newSenders = [];
        for (const t of stream.getTracks()) {
          if (!senders.find((s) => s.track === t)) {
            newSenders.push({ sender: existing.addTrack(t, stream), kind: t.kind });
          }
        }
        if (newSenders.length) {
          const offer = await existing.createOffer();
          await existing.setLocalDescription(offer);
          this._socket.emit('offer', { to: peer.participantId, sdp: existing.localDescription });
          // Tune after a short delay so the new SDP has time to apply.
          setTimeout(() => { for (const { sender, kind } of newSenders) this._tuneSender(sender, kind); }, 1000);
        }
      }
    }
  }

  async shareScreen(stream) {
    this._screenStream = stream;
    if (this.mode === 'sfu' && this._sendTransport) {
      const track = stream.getVideoTracks()[0];
      const producer = await this._sendTransport.produce({ track, appData: { mediaType: 'screen' } });
      this._sendingProducers.set('screen-video', producer);
      this._attachSenderTransform(producer).catch(() => {});
      // track.ended fires when the source ends from outside the page
      // (Chrome's "Stop sharing" pill, OS revoking capture, etc.).
      // Calling track.stop() from script does NOT fire it. So this is the
      // fallback path for external-stop; explicit script-driven stops go
      // through stopShareScreen() directly.
      //
      // Route through stopShareScreen() so we get the FULL teardown:
      // producer.close() AND emit close-producer to the server. Closing
      // the producer locally without notifying the server leaves the SFU
      // forwarding the dead track to every consumer — receivers stay
      // stuck on the last frame (real bug from the Chrome-pill path).
      // stopShareScreen() is idempotent so it's safe to call here even
      // though the user may have triggered it elsewhere.
      //
      // Then emit 'screenshare-ended' so UI consumers (the demo) can
      // tear down their own state without needing to inspect SDK
      // internals — by the time they hear about it, isSharingScreen()
      // already returns false.
      //
      // Use addEventListener (not `onended = ...`) so consumers can
      // attach their own ended listeners without clobbering this hook.
      track.addEventListener('ended', () => {
        this.stopShareScreen()
          .catch(() => {})
          .finally(() => { try { this.emit('screenshare-ended'); } catch (_) {} });
      });
    } else {
      // P2P screen share: add the track to all existing connections + renegotiate.
      const track = stream.getVideoTracks()[0];
      for (const [pid, pc] of this._peerConnections) {
        // Tell the receiver that the about-to-arrive stream is a screen
        // share, so its ontrack handler routes it into a separate tile
        // instead of merging into the camera tile.
        this._socket.emit('p2p-mediatype-info', {
          to: pid,
          streamId: stream.id,
          mediaType: 'screen',
        });
        pc.addTrack(track, stream);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        this._socket.emit('offer', { to: pid, sdp: pc.localDescription });
      }
    }
  }

  // True when this peer has an active outbound screen share. SFU mode:
  // a screen-video producer exists. P2P mode: _screenStream still has
  // live tracks. Useful for UI state — e.g. show "Stop sharing" vs
  // "Share screen" without tracking it locally.
  isSharingScreen() {
    if (this.mode === 'sfu') {
      const p = this._sendingProducers.get('screen-video');
      return !!(p && !p.closed);
    }
    if (!this._screenStream) return false;
    return this._screenStream.getTracks().some((t) => t.readyState === 'live');
  }

  // Stop sharing the screen. ALWAYS call this from in-app stop buttons
  // — DON'T rely on track.stop() to trigger cleanup, because per the
  // WebRTC spec script-initiated track.stop() does not fire 'ended' on
  // the track. Without explicit producer.close(), the SFU keeps
  // forwarding to every consumer and receivers stay stuck on the last
  // frame.
  //
  // Idempotent: safe to call repeatedly or after an external 'ended'
  // already fired.
  async stopShareScreen() {
    // 1. Close the SFU producer. mediasoup-client's producer.close() is
    //    LOCAL-ONLY — it doesn't signal the server. We must explicitly
    //    emit close-producer so the server side actually tears down and
    //    broadcasts producer-closed to peers. Otherwise the SFU keeps
    //    forwarding the screen track to every consumer until the sharer
    //    disconnects (real bug observed during QA).
    if (this.mode === 'sfu') {
      const producer = this._sendingProducers.get('screen-video');
      if (producer) {
        const producerId = producer.id;
        try { producer.close(); } catch (_) {}
        this._sendingProducers.delete('screen-video');
        // Server-side close + broadcast. Best-effort: if it fails the
        // disconnect path will still clean up eventually, but the
        // synchronous server close is what makes the receivers update
        // immediately.
        try { await this._emitAck('close-producer', { producerId }); } catch (_) {}
      }
    } else if (this._screenStream && this._peerConnections) {
      // P2P: removeTrack on every PC that's sending the screen track,
      // then renegotiate. Run the renegotiations in parallel so a
      // larger room doesn't serialize on each peer's offer/setLocalDescription
      // round-trip — those are independent and were doing nothing for
      // each other.
      const screenTracks = new Set(this._screenStream.getTracks());
      const tasks = [];
      for (const [pid, pc] of this._peerConnections) {
        let changed = false;
        for (const sender of pc.getSenders()) {
          if (sender.track && screenTracks.has(sender.track)) {
            try { pc.removeTrack(sender); changed = true; } catch (_) {}
          }
        }
        if (!changed) continue;
        tasks.push((async () => {
          try {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            this._socket.emit('offer', { to: pid, sdp: pc.localDescription });
          } catch (_) {}
        })());
      }
      if (tasks.length) await Promise.all(tasks);
    }
    // 2. Stop the local capture tracks. Idempotent — stop() on an
    //    already-stopped track is a no-op.
    if (this._screenStream) {
      for (const t of this._screenStream.getTracks()) {
        try { t.stop(); } catch (_) {}
      }
    }
    // 3. Drop the SDK's reference so isSharing() / future shareScreen()
    //    calls start fresh.
    this._screenStream = null;
  }

  // ---------- Phase 4C: virtual backgrounds + avatar -------------------
  // setBackground(prompt) generates an image via Gemini, runs it through
  // MediaPipe Selfie Segmentation in VideoProcessor, and replaces the
  // video track on every active sender / SFU producer with the composited
  // canvas stream.
  async setBackground(prompt) {
    if (!this._localStream) throw new Error('publish a stream before applying a background');
    const result = await this._emitAck('generate-background', { prompt });
    if (!result?.ok) throw new Error(result?.error || 'background generation failed');
    return this._applyVideoFx({
      kind: 'background',
      buildProcessor: () => new VideoProcessor({
        sourceStream: this._cameraSourceStream || this._localStream,
        backgroundImageUrl: result.imageUrl,
        // Carry the auto-frame flag through so peers see a face-centred
        // crop when both blur and autoframe are enabled. Single processor
        // instance does both pipelines (segmentation @10fps + face @5fps).
        autoFrame: !!this.features?.['auto-frame'],
        mediapipe: this._mediapipe,
      }),
      cleanupExisting: () => this._stopVideoProcessors(),
    });
  }

  async clearBackground() {
    // Order matters: restore the camera track BEFORE stopping the processor.
    // _stopVideoProcessors() ends the canvas track that's currently live on
    // every P2P sender + the SFU producer. If we stop first, mediasoup-
    // client sees the producer's track go to readyState='ended' and a
    // subsequent producer.replaceTrack({track: T_orig}) silently no-ops
    // (you can't revive an ended producer). Symptom we hit:
    //   - peers stay frozen on the last forest frame (producer dead)
    //   - the local self-view goes black (Chrome keeps the stopped canvas
    //     track painted on the bound <video>)
    // By restoring first, the producer is still happily forwarding frames
    // when replaceTrack runs, so the swap to the raw camera track is
    // observed by the SFU and propagated. We then tear down the now-
    // detached processor, which is purely a memory cleanup.
    await this._restoreCameraTrack();
    await this._stopVideoProcessors();
    this.emit('background-cleared');
  }

  // setAvatar({ description, photo }) generates avatar style data via Gemini,
  // hands it to AvatarRenderer (FaceMesh + audio analyser → canvas), and
  // replaces the video track with the rendered avatar canvas stream.
  async setAvatar(opts = {}) {
    if (!this._localStream) throw new Error('publish a stream before enabling avatar mode');
    const result = await this._emitAck('generate-avatar', {
      description: opts.description,
      photo: opts.photo,
    });
    if (!result?.ok) throw new Error(result?.error || 'avatar generation failed');
    return this._applyVideoFx({
      kind: 'avatar',
      buildProcessor: () => new AvatarRenderer({
        sourceStream: this._cameraSourceStream || this._localStream,
        avatarData: result.avatarData,
        mediapipe: this._mediapipe,
      }),
      cleanupExisting: () => this._stopVideoProcessors(),
    });
  }

  async clearAvatar() {
    // Same order rule as clearBackground — restore the live camera track to
    // the SFU producer / P2P senders BEFORE stopping the avatar renderer.
    // See clearBackground() for the full reasoning.
    await this._restoreCameraTrack();
    await this._stopVideoProcessors();
    this.emit('avatar-cleared');
  }

  async _applyVideoFx({ kind, buildProcessor, cleanupExisting }) {
    // Remember the raw camera stream (we may have published a processed one
    // already). On first FX application, freeze the original tracks here.
    if (!this._cameraSourceStream) {
      // Snapshot whichever live tracks the application currently holds.
      this._cameraSourceStream = new MediaStream();
      for (const t of this._localStream.getTracks()) this._cameraSourceStream.addTrack(t);
    }

    await cleanupExisting();
    const processor = buildProcessor();
    const processed = await processor.start();
    if (kind === 'background') this._videoProcessor = processor;
    else this._avatarRenderer = processor;

    const fxVideoTrack = processed.getVideoTracks()[0];
    if (!fxVideoTrack) throw new Error(kind + ' processor produced no video track');

    await this._replaceLocalVideoTrack(fxVideoTrack);
    this.emit(kind === 'background' ? 'background-applied' : 'avatar-applied');
    return processed;
  }

  async _stopVideoProcessors() {
    if (this._videoProcessor) { try { this._videoProcessor.stop(); } catch (_) {} this._videoProcessor = null; }
    if (this._avatarRenderer) { try { this._avatarRenderer.stop(); } catch (_) {} this._avatarRenderer = null; }
  }

  // Set focusMode: 'continuous' on the camera track. Free (optical) auto-
  // focus that keeps the lens sharp as the user moves. Supported on
  // Chromium-based browsers and partially on Safari iOS 17+. Silently
  // ignored where unsupported — the track simply continues with its
  // default focus mode.
  async _tryApplyContinuousFocus(stream) {
    try {
      const v = stream?.getVideoTracks?.()?.[0];
      if (!v) return;
      const caps = v.getCapabilities?.() || {};
      if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
        await v.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
      }
    } catch (_) { /* best-effort */ }
  }

  // Start a frame-only VideoProcessor (no background) that crops the
  // published video around the user's face. Composes with setBackground:
  // if the user later flips on a virtual bg, _applyVideoFx tears down the
  // frame-only processor and rebuilds it with both bg + autoFrame on.
  async _enableAutoFrame() {
    if (this._videoProcessor || this._avatarRenderer) return; // bg / avatar takes precedence
    if (!this._localStream) return;
    if (!this._cameraSourceStream) {
      this._cameraSourceStream = new MediaStream();
      for (const t of this._localStream.getTracks()) this._cameraSourceStream.addTrack(t);
    }
    const processor = new VideoProcessor({
      sourceStream: this._cameraSourceStream,
      autoFrame: true,
      mediapipe: this._mediapipe,
    });
    const processed = await processor.start();
    this._videoProcessor = processor;
    const fxTrack = processed.getVideoTracks()[0];
    if (fxTrack) await this._replaceLocalVideoTrack(fxTrack);
    this.emit('auto-frame-enabled');
  }

  // Swap the video track on every P2P sender + SFU producer. Mirrors the
  // logic from local-track recovery but takes a track directly.
  async _replaceLocalVideoTrack(newTrack) {
    for (const pc of this._peerConnections.values()) {
      const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
      if (sender) {
        try { await sender.replaceTrack(newTrack); } catch (e) { console.warn('replaceTrack(P2P) failed', e); }
      }
    }
    const producer = this._sendingProducers.get('camera-video');
    if (producer && !producer.closed) {
      try { await producer.replaceTrack({ track: newTrack }); }
      catch (e) { console.warn('replaceTrack(SFU) failed', e); }
    }
    // Mirror the change into _localStream so any consumer-bound <video
    // srcObject={localStream}> shows the FX preview without further work.
    const oldVideo = this._localStream.getVideoTracks()[0];
    if (oldVideo && oldVideo !== newTrack) this._localStream.removeTrack(oldVideo);
    if (!this._localStream.getVideoTracks().includes(newTrack)) {
      this._localStream.addTrack(newTrack);
    }
  }

  async _restoreCameraTrack() {
    if (!this._cameraSourceStream) return;
    const original = this._cameraSourceStream.getVideoTracks()[0];
    if (!original) return;
    await this._replaceLocalVideoTrack(original);
    // Why this emit: replaceTrack mutates `_localStream` in place, which
    // browsers *should* observe via addtrack/removetrack on bound
    // <video srcObject> elements — but Chrome on Windows occasionally
    // keeps the old (now stopped) canvas track painted as a black
    // frame. Telling attachLocalVideo to rebind via this event force-
    // refreshes the element with srcObject=null then srcObject=stream
    // and a fresh play() call. Symptom we hit before adding this:
    // clicking "Clear background" left the local tile black until the
    // user toggled their camera.
    this.emit('local-stream-updated', { stream: this._localStream });
  }

  // ---------- Phase 4B: AI assistant + corrections ---------------------
  // Trigger a "Hey Hebbs" command. Resolves with the structured response
  // ({ type: 'chat'|'document'|'action', content, metadata }). Listeners
  // attached via room.on('hebbs-response', ...) also fire for every command.
  async askHebbs(text) {
    return this._emitAck('hebbs-command', { text });
  }

  // Send a chat command to Hebbs. The server emits a `hebbs-message` event
  // (broadcast or private). Returns the ack which contains the message that
  // was emitted (so consumers can echo it locally if they wish).
  async askHebbsInChat(text, { private: priv = false } = {}) {
    return this._emitAck('hebbs-chat-command', { text, private: !!priv });
  }

  // Ask Gemini for a correction of a draft message. Resolves with
  // { original, corrected, changes } or null if throttled / disabled.
  async requestCorrection(text, { language, tone } = {}) {
    return this._emitAck('request-correction', { text, language, tone });
  }

  // ---------- Hebbs AI participant -------------------------------------
  // Toggle Hebbs as a live call participant. When enabled, the server
  // spawns an AI participant, generates an avatar, and starts listening
  // for "Hey Hebbs" in the transcript. Resolves with the ack payload
  // ({ ok, ai }). Listen to room.on('ai-participant-joined' | 'ai-participant-updated'
  // | 'ai-participant-left' | 'ai-voice') for ongoing updates.
  async enableAssistant(enabled, options = {}) {
    return this._emitAck('set-ai-assistant', { enabled: !!enabled, ...options });
  }
  // Re-roll Hebbs' avatar. Pass a description ("a pirate duck") for a
  // specific look, or omit for a fresh random one.
  async regenerateAssistantAvatar(description) {
    return this._emitAck('regenerate-ai-avatar', { description: description || null });
  }

  // ---------- Phase 5B: remote desktop control -------------------------
  // Ask another participant for control of their shared screen. Resolves
  // with { requestId } once the request has been delivered (the target's
  // approval/denial fires asynchronously as 'control-granted' or 'control-denied').
  requestControl(targetParticipantId) {
    return this._emitAck('request-control', { target: targetParticipantId });
  }
  // Approve a pending request. Listen for 'control-request-incoming' to get
  // the requestId.
  grantControl(requestId) { return this._emitAck('grant-control', { requestId }); }
  denyControl(requestId, reason) { return this._emitAck('deny-control', { requestId, reason }); }
  revokeControl(reason) { return this._emitAck('revoke-control', { reason }); }
  // Send a single sanitized input event to the sharer. Coordinates `nx, ny`
  // are normalized 0..1 to map onto the sharer's actual viewport.
  sendRemoteInput(event) {
    if (!this._socket || !event) return;
    this._socket.emit('remote-input', event);
  }

  // ---------- Public membership API --------------------------------------
  // Most apps don't need to call these directly — `StarsClient.connect()`
  // auto-joins the room baked into the participant token's claims. They
  // exist for React-style mount/unmount lifecycles where a host
  // component wants explicit control:
  //
  //   const room = await stars.connect(token);
  //   await room.join();      // idempotent — no-op if already joined
  //   ...                     // user is in the call
  //   await room.leave();     // tear everything down

  /**
   * Join the room. Idempotent: no-op if already joined to the same
   * roomCode (the JWT pins it server-side, so passing a different
   * roomCode would be rejected anyway).
   *
   * Returns the same ack shape `_connect` originally consumed:
   *   { ok: boolean, mode: 'p2p'|'sfu', peers: [...], features: {...},
   *     rtpCapabilities?: {...} }
   */
  async join(roomCode = this.roomCode) {
    // _connect already auto-joined as part of StarsClient.connect();
    // skip the duplicate emit unless we've been explicitly torn down.
    if (this.roomCode && roomCode === this.roomCode && !this._disconnected) {
      return {
        ok: true,
        mode: this.mode,
        peers: Array.from(this.peers.values())
          .map((p) => ({ participantId: p.participantId, displayName: p.displayName })),
        features: this.features || {},
      };
    }
    const ack = await this._emitAck('join-room', { roomCode });
    if (!ack?.ok) throw new Error(ack?.error || 'join_failed');
    this.roomCode = roomCode;
    this.mode = ack.mode;
    this.features = ack.features || {};
    // D1.1 — seed the active-speakers set from the join ack so subsequent
    // list-producers in 'top-n' mode can correctly admit/defer video on
    // the first pass, before any active-speakers broadcast arrives.
    if (Array.isArray(ack.recentSpeakers)) {
      this._currentTopN = new Set(ack.recentSpeakers);
    }
    // E4.1 — server-declared room E2E policy. We remember it so the
    // recording-mode disable/enable round-trip uses the right baseline,
    // and so callers can read room.e2eRequired to render UI hints.
    this.e2eRequired = ack.e2eRequired === true;
    // E6 — token-declared role. 'moderator' unlocks moderator methods.
    this.role = ack.role === 'moderator' ? 'moderator' : 'participant';
    return ack;
  }

  /**
   * Leave the room and tear down the connection. Idempotent — safe to
   * call from React unmount handlers without checking state. Equivalent
   * to `disconnect()`; the alias exists so React hooks can pair join/
   * leave symmetrically.
   */
  async leave() { return this.disconnect(); }

  /**
   * Stop publishing local tracks but keep the signaling socket open
   * (so we still receive remote tracks, messages, and events). The
   * inverse of `publish()`. Surgical alternative to `disconnect()`.
   *
   * SFU mode: closes every send-side producer.
   * P2P mode: removes our tracks from each peer connection and
   * triggers renegotiation so peers stop receiving us.
   */
  async unpublish() {
    if (!this._localStream) return;
    const trackIds = new Set(this._localStream.getTracks().map((t) => t.id));
    // Stop the local tracks so the camera light goes off.
    for (const t of this._localStream.getTracks()) {
      try { t.stop(); } catch (_) {}
    }
    this._localStream = null;

    if (this.mode === 'sfu') {
      // Close all send-side producers (camera + audio); leave the
      // recv transport intact so we keep getting remote tracks.
      for (const [, p] of this._sendingProducers) {
        try { p.close(); } catch (_) {}
      }
      this._sendingProducers.clear();
      return;
    }

    // P2P: drop our tracks from each PC and renegotiate so peers
    // know we're not sending anymore.
    const renegs = [];
    for (const [pid, pc] of this._peerConnections) {
      const senders = pc.getSenders().filter((s) => s.track && trackIds.has(s.track.id));
      for (const s of senders) {
        try { pc.removeTrack(s); } catch (_) {}
      }
      if (senders.length > 0) {
        renegs.push((async () => {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          try { this._socket.emit('offer', { to: pid, sdp: pc.localDescription }); } catch (_) {}
        })());
      }
    }
    await Promise.all(renegs);
  }

  /**
   * Fetch up to `limit` past messages for this room, oldest first.
   * Pass `before` (ISO timestamp string) for pagination — only messages
   * with `created_at < before` are returned. Each row is decrypted in
   * place using the room key; if decryption fails for a message the
   * `text` field is `null` (e.g. message was sent before the local
   * client established the key bundle).
   *
   * Server-side this calls a Socket.IO `fetch-history` handler that
   * authenticates from the existing socket presence — no separate API
   * key is needed in the browser.
   */
  async fetchHistory({ limit = 100, before = null } = {}) {
    const ack = await this._emitAck('fetch-history', { limit, before });
    if (!ack?.ok) throw new Error(ack?.error || 'fetch_history_failed');
    const rows = Array.isArray(ack.messages) ? ack.messages : [];
    // Decrypt in parallel — each is independent and CPU-cheap.
    const out = await Promise.all(rows.map(async (r) => {
      let text = null;
      if (this._roomKey && r.encrypted && r.iv) {
        try { text = await decryptText(this._roomKey, r.encrypted, r.iv); }
        catch (_) { /* keep text=null; encrypted+iv preserved */ }
      }
      return new Message({
        id: r.id,
        senderId: r.senderId,
        senderDisplayName: r.senderDisplayName ?? null,
        timestamp: r.timestamp,
        text,
        encrypted: r.encrypted,
        iv: r.iv,
      });
    }));
    return out;
  }

  // Toggle local camera and broadcast the new state to peers.
  //
  // Why this exists: setting `track.enabled = false` on the local
  // video track keeps the SFU/peer-connection alive and just sends
  // black frames over the wire. From the receive side that looks
  // identical to "the user is staring at a dark room" — there is no
  // observable WebRTC event that says "the publisher chose to turn
  // off their camera." Apps that want to render an avatar placeholder
  // need this state out-of-band. Going through the SDK keeps that
  // signal in one place: it owns both the local enable-flip AND the
  // broadcast, so consumers can't accidentally desync the two.
  //
  // Idempotent: calling with the current value is a no-op (no track
  // mutation, no socket emit). Safe to call before publish() — we
  // record the intent and apply it to tracks the moment they exist.
  setCameraEnabled(enabled) {
    enabled = !!enabled;
    if (this._videoEnabled === enabled) return;
    this._videoEnabled = enabled;
    if (this._localStream) {
      for (const t of this._localStream.getVideoTracks()) {
        try { t.enabled = enabled; } catch (_) {}
      }
    }
    this._socket.emit('participant-state', { videoEnabled: enabled });
  }

  setMicEnabled(enabled) {
    enabled = !!enabled;
    if (this._audioEnabled === enabled) return;
    this._audioEnabled = enabled;
    if (this._localStream) {
      for (const t of this._localStream.getAudioTracks()) {
        try { t.enabled = enabled; } catch (_) {}
      }
    }
    this._socket.emit('participant-state', { audioEnabled: enabled });
  }

  /** Read-only view of our current camera/mic enabled flags. */
  isCameraEnabled() { return this._videoEnabled; }
  isMicEnabled()    { return this._audioEnabled; }

  async sendMessage(text) {
    if (!this._roomKey) throw new Error('Room E2E key not yet established');
    const { encrypted, iv } = await encryptText(this._roomKey, text);
    return new Promise((resolve, reject) => {
      this._socket.emit('send-message', { roomCode: this.roomCode, encrypted, iv }, (ack) => {
        if (!ack?.ok) return reject(new Error(ack?.error || 'send_failed'));
        resolve(new Message({
          id: ack.id,
          senderId: this.participantId,
          timestamp: ack.timestamp,
          text,
          encrypted,
          iv,
        }));
      });
    });
  }

  disconnect() {
    if (this._disconnected) return;
    this._disconnected = true;
    // E7 — stop listening for tab visibility once we're tearing down,
    // otherwise the document keeps a reference to a closed Room.
    this._detachVisibilityListener();
    try { this._socket.emit('leave-room', {}); } catch (_) {}
    try { this._socket.disconnect(); } catch (_) {}
    for (const pc of this._peerConnections.values()) { try { pc.close(); } catch (_) {} }
    this._peerConnections.clear();
    for (const p of this._sendingProducers.values()) { try { p.close(); } catch (_) {} }
    this._sendingProducers.clear();
    this._consumersByProducer.clear();
    this._pendingProducers.length = 0;
    try { this._sendTransport?.close(); } catch (_) {}
    try { this._recvTransport?.close(); } catch (_) {}
    if (this._localStream) for (const t of this._localStream.getTracks()) try { t.stop(); } catch (_) {}
    if (this._screenStream) for (const t of this._screenStream.getTracks()) try { t.stop(); } catch (_) {}
    if (this._whiteboard)    { try { this._whiteboard.destroy(); } catch (_) {} this._whiteboard = null; }
    if (this._transcription) { try { this._transcription.destroy(); } catch (_) {} this._transcription = null; }
    if (this._aiParticipant) { try { this._aiParticipant.destroy(); } catch (_) {} this._aiParticipant = null; }
    for (const el of this._attachedLocalVideos) { try { el.srcObject = null; } catch (_) {} }
    this._attachedLocalVideos.clear();
    this.emit('disconnected');
  }

  // ---------- Internal: connect lifecycle --------------------------------
  async _connect(token) {
    // Auth/ICE servers come from the 'authenticated' event.
    const authedPromise = new Promise((resolve) => this._socket.once('authenticated', resolve));
    await new Promise((resolve, reject) => {
      this._socket.once('connect', resolve);
      this._socket.once('connect_error', reject);
    });
    const authed = await authedPromise;
    this.iceServers = authed.iceServers || [];

    // Decode roomCode + participantId from JWT (no verification — server has done that).
    const [, payloadB64] = token.split('.');
    const payload = JSON.parse(atob(payloadB64.replace(/-/g, '+').replace(/_/g, '/')));
    this.roomCode = payload.roomCode;
    this.participantId = payload.sub;
    this.displayName = payload.displayName || payload.sub;

    // Generate ECDH keypair so we can establish the room key.
    this._ecdh = await generateEcdhKeypair();

    this._wireSocketEvents();
    // E7 — start watching tab visibility once we're connected. No-op
    // when document is undefined (Node smoke).
    this._attachVisibilityListener();

    const ack = await this._emitAck('join-room', { roomCode: this.roomCode });
    if (!ack?.ok) throw new Error(ack?.error || 'join_failed');
    this.mode = ack.mode;
    // Effective features for this room (admin-resolved). The publish path
    // and VideoProcessor read this to self-enable auto-frame / blur etc.
    // without forcing the integrating dev to mirror the admin UI state.
    this.features = ack.features || {};
    // D1.1 — seed top-N from join ack so 'top-n' subscribers don't have
    // to wait for the next dominantspeaker change before any video appears.
    if (Array.isArray(ack.recentSpeakers)) {
      this._currentTopN = new Set(ack.recentSpeakers);
    }

    // Advertise our pubkey to the room.
    this._socket.emit('key-bundle', { bundle: { type: 'pubkey', pubKey: this._ecdh.pubJwk } });

    // Always register the existing peers in our `peers` map — both in P2P
    // and SFU mode — so name/displayName lookups work and so the demo can
    // render an accurate participant list immediately. We pass silent:true
    // because these peers are already in the room — the consumer renders
    // them by iterating `room.peers` after attaching listeners. peer-joined
    // is reserved for *newcomers* arriving after we've connected.
    for (const peer of ack.peers) {
      this._addPeer(peer.participantId, peer.displayName, { silent: true });
    }

    // If we're alone, mint the room key now.
    if (ack.peers.length === 0) {
      this._roomKey = await generateRoomKey();
      // Defer the emit so consumers that register listeners synchronously
      // after `await hebbs.connect()` have a chance to attach before the
      // event fires.
      queueMicrotask(() => this.emit('room-key-ready'));
    }

    // Setup mode-specific media plane.
    if (this.mode === 'sfu') {
      await this._enterSfuMode(ack.rtpCapabilities);
    }

    // E4.1 — server-declared E2E policy. If the room requires E2E,
    // auto-enable SFrame as soon as the room key is ready (which may
    // be now if alone, or shortly via the key-bundle exchange when
    // joining a non-empty room). The ready handler in the constructor
    // already wires room-key-ready → _markReady; we just need to also
    // trigger setMediaEncryption(true) at that point.
    this.e2eRequired = ack.e2eRequired === true;

    // E6 — participant role from token. 'moderator' unlocks the
    // kickPeer/mutePeer/banPeer/lockRoom methods; 'participant'
    // (default) gets a clear error if it tries.
    this.role = ack.role === 'moderator' ? 'moderator' : 'participant';
    if (this.e2eRequired) {
      const enable = () => {
        try { this.setMediaEncryption(true); }
        catch (err) { /* room key not ready yet — retry on the event */ }
      };
      if (this._roomKey) enable();
      else this.once('room-key-ready', enable);
    }

    return this;
  }

  // Public getter so consumers that registered listeners *after* the SDK
  // already emitted 'room-key-ready' (rare race) can still query state.
  get isRoomKeyReady() { return !!this._roomKey; }

  // Per-event ack timeouts. Most signaling events (offer/answer/produce)
  // resolve in a few hundred ms; 8s is plenty. AI events that round-trip
  // through Gemini for image generation legitimately take 10–25s, so an
  // 8s default would always reject before the server's own bounded
  // timeout (25s) gets a chance to ack with a clear server-side
  // failure. Keep the default tight so transport problems surface fast.
  static _ackTimeouts = {
    'generate-background': 30000,
    'generate-avatar':     30000,
    'regenerate-ai-avatar': 30000,
  };

  _emitAck(event, payload) {
    const ms = Room._ackTimeouts[event] || 8000;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout: ' + event)), ms);
      this._socket.emit(event, payload, (ack) => { clearTimeout(t); resolve(ack); });
    });
  }

  _wireSocketEvents() {
    const s = this._socket;

    // Surface connection lifecycle so consumers can render banners.
    // The very first 'connect' is consumed in _connect via .once(); these
    // handlers cover *subsequent* drops and reconnects only.
    s.on('disconnect', (reason) => {
      this.emit('connection-state', { connected: false, reason });
    });
    s.io.on('reconnect', () => this._onReconnected().catch((e) => this.emit('error', e)));

    s.on('peer-joined', (info) => this._onPeerJoined(info));
    s.on('peer-left', (info) => this._onPeerLeft(info));
    s.on('participant-state-changed', (msg) => this._onParticipantStateChanged(msg));

    // P2P
    s.on('offer', (msg) => this._onOffer(msg));
    s.on('answer', (msg) => this._onAnswer(msg));
    s.on('ice-candidate', (msg) => this._onIce(msg));

    // SFU
    s.on('room-mode-changed', (info) => this._onModeChanged(info));
    s.on('new-producer', (info) => this._onNewProducer(info));
    s.on('producer-closed', (info) => this._onProducerClosed(info));

    // Messaging
    s.on('key-bundle', (msg) => this._onKeyBundle(msg));
    s.on('new-message', (msg) => this._onNewMessage(msg));

    // J4: dominant-speaker tracking. The server runs a mediasoup
    // ActiveSpeakerObserver per router (interval 300ms) and broadcasts
    // `active-speaker` { participantId } whenever the speaker changes.
    // Surface as a string-only event for SDK consumers (the React
    // useActiveSpeaker hook subscribes to this).
    s.on('active-speaker', (msg) => {
      const pid = msg && typeof msg === 'object' ? msg.participantId : msg;
      if (typeof pid === 'string') this.emit('active-speaker', pid);
    });

    // D1 — rolling top-N speaker list. Server fires this whenever the
    // SET (not the order) of recent speakers changes. Consumers in
    // "speaker grid" UX subscribe to video for these participantIds
    // and tear down consumers for anyone who fell out of the list.
    s.on('active-speakers', (msg) => {
      const list = msg && Array.isArray(msg.speakers) ? msg.speakers : null;
      if (!list) return;
      this.emit('active-speakers', list);
      // D1.1 — drives consume/close for video tracks when in 'top-n' mode.
      // No-op when mode is 'all'.
      this._applyTopN(list).catch(() => {});
    });

    // E4.1 — server tells us "a recording is starting / has ended; you
    // need to (re)disable / (re)enable SFrame for the duration." Applies
    // only on rooms with e2eRequired=true; servers don't fire it
    // otherwise. We re-emit a public `e2e-recording-mode` event so
    // consumer apps can render a "E2E paused for recording" disclosure
    // banner.
    // E6 inbound moderation events. These are server → client; the
    // SDK re-emits as public Room events for consumer apps to render
    // toasts / banners. For 'force-muted' we ALSO mutate the local
    // track so the camera/mic actually goes off (with the user's
    // explicit knowledge via the public event).
    s.on('kicked', (msg) => {
      this.emit('kicked', { reason: msg?.reason || null, by: msg?.by || null });
      // Server will disconnect us shortly (see moderation.js _doKick
      // — 150ms grace then sock.disconnect). The 'disconnect' event
      // will fire naturally; we just surfaced the reason first.
    });
    s.on('force-muted', (msg) => {
      const kind = msg?.kind;
      const by   = msg?.by || null;
      // Mutate the local stream so the user actually gets muted, not
      // just notified. Track.enabled = false stops bytes-on-the-wire
      // immediately + matches the camera light going off.
      if (this._localStream) {
        if (kind === 'audio') {
          for (const t of this._localStream.getAudioTracks()) {
            try { t.enabled = false; } catch (_) {}
          }
        } else if (kind === 'video') {
          for (const t of this._localStream.getVideoTracks()) {
            try { t.enabled = false; } catch (_) {}
          }
        }
      }
      this.emit('force-muted', { kind, by });
    });
    s.on('banned', (msg) => {
      this.emit('banned', {
        reason: msg?.reason || null,
        bannedUntil: msg?.bannedUntil || null,
        by: msg?.by || null,
      });
    });
    s.on('room-locked', (msg) => {
      this.emit('room-locked', { locked: !!msg?.locked, by: msg?.by || null });
    });
    s.on('moderation-event', (msg) => {
      // Generic audit feed — useful for showing "{moderator} kicked
      // {target}" toasts in the UI even on bystanders' screens.
      this.emit('moderation-event', msg);
    });

    s.on('e2e-recording-mode', async (msg) => {
      if (!msg || typeof msg.enabled !== 'boolean') return;
      this.emit('e2e-recording-mode', msg);
      try {
        // Flip the flag FIRST, then republish. The republish calls
        // _sfuPublishLocalTracks which decides per-producer whether
        // to attach a FrameEncryptor based on _mediaEncryptionEnabled
        // at that moment.
        this._mediaEncryptionEnabled = msg.enabled;
        await this._republishLocalTracks().catch(() => {});
      } catch (err) {
        // Surface but don't crash — worst case the recording captures
        // some encrypted frames at the boundary. Still better than
        // dropping the call.
      }
    });

    // AI: live transcription / translation
    s.on('transcription', (msg) => this.emit('transcription', msg));
    s.on('translation',   (msg) => this.emit('translation', msg));

    // AI: assistant + corrections
    s.on('hebbs-response',        (msg) => this.emit('hebbs-response', msg));
    s.on('hebbs-message',         (msg) => this.emit('hebbs-message', msg));
    s.on('correction-suggestion', (msg) => this.emit('correction-suggestion', msg));
    s.on('fact-check',            (msg) => this.emit('fact-check', msg));

    // Phase 4F
    s.on('translated-audio',        (msg) => this.emit('translated-audio', msg));
    s.on('whiteboard-update',       (msg) => this.emit('whiteboard-update', msg));
    s.on('whiteboard-annotations',  (msg) => this.emit('whiteboard-annotations', msg));

    // Phase 5B — remote control
    s.on('control-request-incoming', (msg) => this.emit('control-request-incoming', msg));
    s.on('control-granted',          (msg) => this.emit('control-granted', msg));
    s.on('control-denied',           (msg) => this.emit('control-denied', msg));
    s.on('control-revoked',          (msg) => this.emit('control-revoked', msg));
    s.on('control-active',           (msg) => this.emit('control-active', msg));
    s.on('control-inactive',         (msg) => this.emit('control-inactive', msg));
    s.on('remote-input',             (msg) => this.emit('remote-input', msg));

    // AI: backgrounds + avatar generation results (pushed regardless of
    // whether the consumer awaited the ack-style return path).
    s.on('background-ready', (msg) => this.emit('background-ready', msg));
    s.on('background-error', (msg) => this.emit('background-error', msg));
    s.on('avatar-ready',     (msg) => this.emit('avatar-ready', msg));

    // Hebbs as a live participant — surface every lifecycle event so a
    // consumer that calls `room.enableAssistant(true)` only needs listeners,
    // not a polling loop, to render the AI tile and play its voice.
    s.on('ai-participant-joined',  (msg) => this.emit('ai-participant-joined', msg));
    s.on('ai-participant-updated', (msg) => this.emit('ai-participant-updated', msg));
    s.on('ai-participant-left',    (msg) => this.emit('ai-participant-left', msg));
    s.on('ai-voice',               (msg) => this.emit('ai-voice', msg));
    s.on('ai-screen-context',      (msg) => this.emit('ai-screen-context', msg));

    // P2P out-of-band stream-type hint (see senderSide call in shareScreen).
    s.on('p2p-mediatype-info', ({ streamId, mediaType }) => {
      if (streamId && mediaType) this._streamMediaTypes.set(streamId, mediaType);
    });
  }

  // ---------- Local-track lifecycle (graceful camera/mic recovery) -------
  // The local camera/mic track can stop producing frames in three ways:
  //   1. `ended` — the underlying device handle was lost (driver glitch, OS
  //      device unplug, another browser tab grabbing the camera on Windows
  //      where the driver doesn't allow multi-tenant capture).
  //   2. `mute` for >2s — the track is still "live" but no frames flow.
  //      Chrome fires this when another foreground app or tab grabs the
  //      camera and the OS multiplexer can't satisfy both. Often paired with
  //      a later `unmute` if the other consumer goes away on its own.
  //   3. Encoder pipeline reset during SDP renegotiation — fires `ended`
  //      transiently. We debounce by re-checking readyState after 600ms.
  //
  // Recovery: get a fresh getUserMedia source and `replaceTrack` it onto
  // every active sender. This avoids `track.stop()` (which would close+reopen
  // the camera and ring Windows' USB-disconnect chime) and any SDP-level
  // renegotiation (which would cascade encoder restarts on the remote side).
  //
  // After 3 failed retries we stop the busy loop, surface a `local-track-failed`
  // event, and arm an opportunistic listener on `mediadevices.devicechange` so
  // recovery resumes the moment the camera is released by whoever has it.
  _wireLocalTrackEnded() {
    if (!this._localStream) return;
    for (const t of this._localStream.getTracks()) this._bindTrackLifecycle(t);
    this._wireDeviceChange();
  }

  _bindTrackLifecycle(t) {
    if (t._hebbsBound) return;
    t._hebbsBound = true;
    // log() helps in the field — kept at info level so failed-camera reports
    // include a track-lifecycle trail without needing verbose mode.
    const log = (msg, extra) =>
      console.info('[hebbs] track ' + msg, { kind: t.kind, id: t.id, ...(extra || {}) });
    t.addEventListener('ended', () => {
      log('ended');
      this._onLocalTrackEnded(t);
    });
    t.addEventListener('mute', () => {
      log('mute');
      // Don't react immediately — many transient mutes self-resolve.
      const pendingId = setTimeout(() => {
        if (t.muted && t.readyState === 'live') {
          log('mute persistent → reacquire');
          this._onLocalTrackEnded(t);
        }
      }, 2000);
      t._hebbsMuteTimer = pendingId;
    });
    t.addEventListener('unmute', () => {
      log('unmute');
      if (t._hebbsMuteTimer) { clearTimeout(t._hebbsMuteTimer); t._hebbsMuteTimer = null; }
    });
  }

  _wireDeviceChange() {
    if (this._deviceChangeBound) return;
    this._deviceChangeBound = true;
    if (!navigator.mediaDevices?.addEventListener) return;
    navigator.mediaDevices.addEventListener('devicechange', () => {
      // Only react if we previously gave up on a recovery — otherwise the
      // active reacquire loop will catch it.
      if (!this._recoveryAbandoned || this._recovering || !this._localStream) return;
      const dead = this._localStream.getTracks().find(
        (t) => t.readyState === 'ended' || (t.muted && t.kind === 'video'),
      );
      if (dead) {
        console.info('[hebbs] devicechange — opportunistic reacquire');
        this._onLocalTrackEnded(dead);
      }
    });
  }

  async _onLocalTrackEnded(deadTrack) {
    // Wait briefly: many drivers fire 'ended' transiently during the encoder
    // pipeline reset that happens at the start of a renegotiation, then the
    // track recovers on its own without us doing anything.
    await new Promise((r) => setTimeout(r, 600));
    if (deadTrack.readyState === 'live' && !deadTrack.muted) return;
    if (this._recovering || !this._autoRecover) return;
    if (!this._localStream || !this._localStream.getTracks().includes(deadTrack)) return;

    this._recovering = true;
    this._recoveryAbandoned = false;
    this.emit('local-track-recovering', { kind: deadTrack.kind });

    try {
      // Reacquire only the kind we lost — leaves the surviving track alone so
      // mic isn't briefly muted when only the camera died (and vice versa).
      const constraints = { ...this._publishConstraints };
      if (deadTrack.kind === 'video') delete constraints.audio;
      else if (deadTrack.kind === 'audio') delete constraints.video;

      // Retry with jittered backoff. Two browser tabs can race for the same
      // camera handle on Windows — one wins, the other gets "Requested device
      // not found" or "NotReadableError". A short wait lets the OS finish
      // re-binding the device and the second tab succeeds on the next try.
      // Cap at 3 attempts (~5s total) — past that we bail and let the
      // devicechange listener resume recovery if the situation changes.
      const fresh = await this._getUserMediaWithRetry(constraints, 3);
      const newTrack = fresh.getTracks().find((t) => t.kind === deadTrack.kind);
      if (!newTrack) throw new Error('no track of kind ' + deadTrack.kind);

      // Swap into every P2P sender. replaceTrack is renegotiation-free.
      for (const pc of this._peerConnections.values()) {
        const sender = pc.getSenders().find((s) => s.track && s.track.kind === deadTrack.kind);
        if (sender) await sender.replaceTrack(newTrack);
      }
      // Swap into the SFU producer if any.
      const producerKey = deadTrack.kind === 'video' ? 'camera-video' : 'camera-audio';
      const producer = this._sendingProducers.get(producerKey);
      if (producer && !producer.closed) await producer.replaceTrack({ track: newTrack });

      // Update the application-visible MediaStream in place — the consumer's
      // <video srcObject={localStream}> picks up the new track automatically
      // *only on some Chrome paths*; consumers that re-bind srcObject in the
      // 'local-stream-updated' event get reliable refresh.
      try { this._localStream.removeTrack(deadTrack); } catch (_) {}
      try { deadTrack.stop(); } catch (_) {}
      this._localStream.addTrack(newTrack);

      // Wire lifecycle on the replacement.
      this._bindTrackLifecycle(newTrack);

      this.emit('local-stream-updated', { stream: this._localStream });
      this.emit('local-track-recovered', { kind: newTrack.kind, track: newTrack });
    } catch (err) {
      this._recoveryAbandoned = true;
      this.emit('local-track-failed', { kind: deadTrack.kind, error: err });
    } finally {
      this._recovering = false;
    }
  }

  async _getUserMediaWithRetry(constraints, maxAttempts) {
    // Backoff schedule (ms): 0, 800, 2000 — total budget ~3-5s before bail.
    const delays = [0, 800, 2000, 4000, 7000];
    let lastErr = null;
    for (let i = 0; i < maxAttempts; i += 1) {
      if (delays[i] > 0) {
        // Add ±200ms jitter so two racing tabs don't retry in lockstep.
        const jitter = Math.floor((Math.random() - 0.5) * 400);
        await new Promise((r) => setTimeout(r, delays[i] + jitter));
      }
      try {
        return await navigator.mediaDevices.getUserMedia(constraints);
      } catch (err) {
        lastErr = err;
        // Only retry the kinds of errors that are likely transient.
        // NotAllowedError (permission denied) is permanent; bail immediately.
        if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) throw err;
        this.emit('local-track-recovery-attempt', { attempt: i + 1, error: err });
      }
    }
    throw lastErr || new Error('getUserMedia retry exhausted');
  }

  // Public API: manually trigger camera recovery — bound to a Retry button
  // that the consumer surfaces in the UI when `local-track-failed` fires.
  async retryLocalTrack(kind = 'video') {
    if (!this._localStream) return;
    const dead = this._localStream.getTracks().find((t) => t.kind === kind);
    if (!dead) return;
    this._recoveryAbandoned = false;
    return this._onLocalTrackEnded(dead);
  }

  // Re-establish room state after a transparent socket reconnect. The new
  // socket is already authenticated by the io.use middleware (our token is
  // re-validated). The server has long since cleaned up the previous socket's
  // presence, so we re-emit join-room and rebuild the media plane as needed.
  async _onReconnected() {
    // Wait for the new socket's `authenticated` packet so iceServers refresh.
    const authedPromise = new Promise((resolve) => this._socket.once('authenticated', resolve));
    const authed = await Promise.race([
      authedPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);
    if (authed?.iceServers) this.iceServers = authed.iceServers;

    // Tear down stale P2P PCs and SFU transports — the server has forgotten them.
    for (const pc of this._peerConnections.values()) try { pc.close(); } catch (_) {}
    this._peerConnections.clear();
    for (const p of this._sendingProducers.values()) try { p.close(); } catch (_) {}
    this._sendingProducers.clear();
    try { this._sendTransport?.close(); } catch (_) {}
    try { this._recvTransport?.close(); } catch (_) {}
    this._sendTransport = null; this._recvTransport = null; this._device = null;
    // Drop any producer-events queued under the old transport — their
    // producerIds are stale; the post-rejoin SFU bootstrap will fetch
    // the current set via list-producers.
    this._pendingProducers.length = 0;

    // Re-join.
    const ack = await this._emitAck('join-room', { roomCode: this.roomCode });
    if (!ack?.ok) throw new Error('rejoin failed: ' + ack?.error);
    this.mode = ack.mode;
    // D1.1 — reseed top-N after a reconnect: producers will be re-listed
    // under fresh ids and we'd otherwise defer everything until the next
    // dominantspeaker fires.
    if (Array.isArray(ack.recentSpeakers)) {
      this._currentTopN = new Set(ack.recentSpeakers);
    }
    // The producer-info cache is keyed by producerId, which changes on
    // rejoin (transport teardown invalidated server-side consumers).
    // Drop the cache so stale entries don't accumulate.
    this._videoProducerInfo.clear();

    // Re-advertise our pubkey so the room key can be re-shared if needed.
    this._socket.emit('key-bundle', { bundle: { type: 'pubkey', pubKey: this._ecdh.pubJwk } });

    // Sync peer list — drop anyone the server doesn't know about anymore.
    const seen = new Set(ack.peers.map((p) => p.participantId));
    for (const pid of [...this.peers.keys()]) if (!seen.has(pid)) this._removePeer(pid);
    for (const peer of ack.peers) this._addPeer(peer.participantId, peer.displayName);

    // Re-publish if we already had a stream.
    if (this._localStream) {
      if (this.mode === 'sfu') {
        await this._enterSfuMode(ack.rtpCapabilities);
      } else {
        await this.publish(this._localStream);
      }
    }

    this.emit('connection-state', { connected: true, reconnected: true });
  }

  _addPeer(participantId, displayName, opts = {}) {
    if (this.peers.has(participantId)) return this.peers.get(participantId);
    const peer = new Peer({ participantId, displayName });
    this.peers.set(participantId, peer);
    // Suppress the event for peers that were *already* in the room when we
    // joined — they're not new. Consumers should render them by iterating
    // `room.peers` after registering their listeners.
    if (!opts.silent) this.emit('peer-joined', peer);
    return peer;
  }

  _removePeer(participantId) {
    const peer = this.peers.get(participantId);
    if (!peer) return;
    peer.removeTracks('all');
    this.peers.delete(participantId);
    this._peerPubKeys.delete(participantId);
    // Drop any consumer records for this peer so the map doesn't leak
    // across long sessions where peers cycle in/out repeatedly.
    for (const [producerId, rec] of this._consumersByProducer) {
      if (rec.peer === peer) this._consumersByProducer.delete(producerId);
    }
    this.emit('peer-left', peer);
  }

  _onPeerJoined(info) {
    this._addPeer(info.participantId, info.displayName);
    // Re-advertise our pubkey so the newcomer can establish E2E.
    this._socket.emit('key-bundle', { bundle: { type: 'pubkey', pubKey: this._ecdh.pubJwk } });
    // Tell the newcomer our current camera/mic enabled state so they
    // render our tile correctly from the start. Defaults are true on
    // both sides, so this only matters when we've previously toggled
    // off — but we always send to keep the protocol simple.
    this._broadcastParticipantState();
  }

  // Send current { videoEnabled, audioEnabled } to peers in the room.
  // Idempotent — server fans this out without persisting it.
  _broadcastParticipantState() {
    try {
      this._socket.emit('participant-state', {
        videoEnabled: this._videoEnabled,
        audioEnabled: this._audioEnabled,
      });
    } catch (_) { /* socket not open yet — peers will catch up on next change or peer-joined */ }
  }

  // Server told us a peer's camera/mic state. Update the Peer object
  // and emit `peer-state-changed` so consumers (React tiles, the demo
  // UI, etc.) can re-render. We *always* emit when a payload arrives,
  // even if neither value differs from what we already had — this is
  // important for the first broadcast after a peer-joined: both sides
  // default to true on construction, so the no-change path would
  // otherwise swallow that initial confirmation. Apps then know "I've
  // heard from this peer at least once" rather than "I've assumed
  // their state from defaults."
  _onParticipantStateChanged(msg) {
    if (!msg || typeof msg !== 'object') return;
    const peer = this.peers.get(msg.participantId);
    if (!peer) return;
    if (typeof msg.videoEnabled === 'boolean') peer.videoEnabled = msg.videoEnabled;
    if (typeof msg.audioEnabled === 'boolean') peer.audioEnabled = msg.audioEnabled;
    this.emit('peer-state-changed', peer);
  }

  _onPeerLeft(info) {
    const pc = this._peerConnections.get(info.participantId);
    if (pc) { try { pc.close(); } catch (_) {} this._peerConnections.delete(info.participantId); }
    this._removePeer(info.participantId);
  }

  // ---------- P2P --------------------------------------------------------
  _makePeerConnection(remoteId) {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const pendingTunes = [];
    pc.onicecandidate = (ev) => {
      if (ev.candidate) this._socket.emit('ice-candidate', { to: remoteId, candidate: ev.candidate });
    };
    pc.ontrack = (ev) => {
      const peer = this._addPeer(remoteId);
      // Each track may belong to one or more streams. Use the first stream's
      // id to look up the sender's mediaType hint; default to 'camera'.
      const stream = ev.streams[0];
      const mediaType = (stream && this._streamMediaTypes.get(stream.id)) || 'camera';
      peer.addTrack(ev.track, mediaType);
      this.emit('peer-track', peer, ev.track, { mediaType });
      if (mediaType === 'screen') {
        this.emit('peer-screen-stream-changed', peer);
        this._emitScreenShareTransition(peer);
      }
    };
    // Apply bitrate tuning once the connection is up — calling setParameters
    // mid-negotiation can restart the encoder pipeline on some Windows
    // webcam drivers and trigger a transient track 'ended'.
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        for (const { sender, kind } of pendingTunes) this._tuneSender(sender, kind);
        pendingTunes.length = 0;
      }
    };
    if (this._localStream) {
      for (const t of this._localStream.getTracks()) {
        const sender = pc.addTrack(t, this._localStream);
        pendingTunes.push({ sender, kind: t.kind });
      }
    }
    this._peerConnections.set(remoteId, pc);
    return pc;
  }

  // Lift the default ~1 Mbps per-sender cap so 720p motion stops stuttering,
  // and give media packets priority over background tabs / other flows.
  async _tuneSender(sender, kind) {
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      const e = params.encodings[0];
      if (kind === 'video') {
        e.maxBitrate = 2_500_000;
        e.priority = 'high';
        e.networkPriority = 'high';
      } else if (kind === 'audio') {
        e.maxBitrate = 64_000;
        e.priority = 'high';
        e.networkPriority = 'high';
      }
      await sender.setParameters(params);
    } catch (_) { /* setParameters not supported in older browsers — fine */ }
  }

  async _p2pOfferTo(remoteId) {
    const pc = this._peerConnections.get(remoteId) || this._makePeerConnection(remoteId);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this._socket.emit('offer', { to: remoteId, sdp: pc.localDescription });
  }

  async _onOffer({ from, sdp }) {
    const pc = this._peerConnections.get(from) || this._makePeerConnection(from);
    await pc.setRemoteDescription(sdp);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this._socket.emit('answer', { to: from, sdp: pc.localDescription });
    // Inbound renegotiation may have removed senders on the remote
    // side (e.g. peer stopped P2P screen share). Browsers don't auto-
    // remove the corresponding tracks from peer.stream / peer.screenStream
    // — they just permanently mute them, which leaves the bound
    // <video> painting its last frame. Reconcile against transceiver
    // directions: anything no longer in a recv-capable transceiver was
    // removed by the remote and must be pruned from the outward-facing
    // peer streams.
    this._pruneRemovedReceiverTracks(from);
  }

  _pruneRemovedReceiverTracks(remoteId) {
    const peer = this.peers.get(remoteId);
    const pc = this._peerConnections.get(remoteId);
    if (!peer || !pc || typeof pc.getTransceivers !== 'function') return;
    const liveIds = new Set();
    for (const tr of pc.getTransceivers()) {
      const dir = tr.currentDirection;
      if (dir === 'sendrecv' || dir === 'recvonly') {
        const t = tr.receiver && tr.receiver.track;
        if (t && t.id) liveIds.add(t.id);
      }
    }
    let screenChanged = false;
    for (const t of [...peer.screenStream.getTracks()]) {
      if (!liveIds.has(t.id)) {
        try { peer.screenStream.removeTrack(t); } catch (_) {}
        screenChanged = true;
      }
    }
    for (const t of [...peer.stream.getTracks()]) {
      if (!liveIds.has(t.id)) {
        try { peer.stream.removeTrack(t); } catch (_) {}
      }
    }
    if (screenChanged) {
      this.emit('peer-screen-stream-changed', peer);
      this._emitScreenShareTransition(peer);
    }
  }

  async _onAnswer({ from, sdp }) {
    const pc = this._peerConnections.get(from);
    if (pc) await pc.setRemoteDescription(sdp);
  }

  async _onIce({ from, candidate }) {
    const pc = this._peerConnections.get(from);
    if (pc && candidate) try { await pc.addIceCandidate(candidate); } catch (_) {}
  }

  // ---------- SFU --------------------------------------------------------
  async _enterSfuMode(rtpCapabilities) {
    this.mode = 'sfu';
    if (!this._mediasoupClient) throw new Error('Phase 2 requires mediasoup-client; pass it to HebbsClient');
    if (!this._device) {
      this._device = new this._mediasoupClient.Device();
      await this._device.load({ routerRtpCapabilities: rtpCapabilities });
    }
    await this._setupSendTransport();
    await this._setupRecvTransport();
    // Drain any new-producer events that arrived during the transport
    // setup window. _consumeProducer is idempotent, so a producer that
    // also shows up in list-producers below is safe to encounter twice.
    await this._drainPendingProducers();
    if (this._localStream) await this._sfuPublishLocalTracks();
    const list = await this._emitAck('list-producers', {});
    for (const p of list.producers) await this._consumeProducer(p);
    // Pick up anything that fired between the snapshot and now.
    await this._drainPendingProducers();
    this.emit('mode-changed', this.mode);
  }

  async _drainPendingProducers() {
    if (!this._pendingProducers.length) return;
    const drain = this._pendingProducers.splice(0);
    for (const p of drain) await this._consumeProducer(p);
  }

  async _setupSendTransport() {
    const params = await this._emitAck('create-transport', { direction: 'send' });
    const t = this._device.createSendTransport({
      id: params.id,
      iceParameters: params.iceParameters,
      iceCandidates: params.iceCandidates,
      dtlsParameters: params.dtlsParameters,
    });
    t.on('connect', ({ dtlsParameters }, cb, errcb) =>
      this._emitAck('connect-transport', { transportId: t.id, dtlsParameters }).then(cb).catch(errcb));
    t.on('produce', ({ kind, rtpParameters, appData }, cb, errcb) =>
      this._emitAck('produce', { transportId: t.id, kind, rtpParameters, appData }).then((res) => cb({ id: res.id })).catch(errcb));
    this._sendTransport = t;
  }

  async _setupRecvTransport() {
    const params = await this._emitAck('create-transport', { direction: 'recv' });
    const t = this._device.createRecvTransport({
      id: params.id,
      iceParameters: params.iceParameters,
      iceCandidates: params.iceCandidates,
      dtlsParameters: params.dtlsParameters,
    });
    t.on('connect', ({ dtlsParameters }, cb, errcb) =>
      this._emitAck('connect-transport', { transportId: t.id, dtlsParameters }).then(cb).catch(errcb));
    this._recvTransport = t;
  }

  async _sfuPublishLocalTracks() {
    const stream = this._localStream;
    if (!stream || !this._sendTransport) return;
    const audio = stream.getAudioTracks()[0];
    const video = stream.getVideoTracks()[0];
    if (audio && !this._sendingProducers.has('camera-audio')) {
      const ap = await this._sendTransport.produce({
        track: audio,
        appData: { mediaType: 'camera' },
        codecOptions: { opusStereo: false, opusDtx: true, opusFec: true },
        encodings: [{ maxBitrate: 64_000 }],
      });
      this._sendingProducers.set('camera-audio', ap);
      this._attachSenderTransform(ap).catch(() => {});
    }
    if (video && !this._sendingProducers.has('camera-video')) {
      const vp = await this._sendTransport.produce({
        track: video,
        appData: { mediaType: 'camera' },
        codecOptions: {
          videoGoogleStartBitrate: 1500,
          videoGoogleMinBitrate:    300,
          videoGoogleMaxBitrate:   2500,
        },
        encodings: [{ maxBitrate: 2_500_000 }],
      });
      this._sendingProducers.set('camera-video', vp);
      this._attachSenderTransform(vp).catch(() => {});
    }
  }

  async _consumeProducer({ producerId, participantId, mediaType, kind }) {
    if (!this._recvTransport) return;
    // Idempotency: list-producers and the new-producer event stream can
    // both reference the same producerId in close succession during the
    // p2p→sfu bootstrap. Consuming twice would create a duplicate
    // mediasoup-client consumer and double-add the track to peer.stream.
    if (this._consumersByProducer.has(producerId)) return;
    // D1.1 — in 'top-n' mode, hold off consuming video/screen producers
    // for participants outside the active-speakers set. Audio always
    // passes through (we want to hear everyone). Cache the producer
    // info so _applyTopN can consume it once the participant enters
    // the set, and so setVideoSubscriptionMode('all') can consume any
    // producers we deferred.
    const isVideoLike = kind === 'video' || mediaType === 'screen';
    if (isVideoLike) {
      this._videoProducerInfo.set(producerId, { participantId, mediaType, kind });
    }
    if (this._subscriptionMode === 'top-n'
        && isVideoLike
        && !this._currentTopN.has(participantId)) {
      return;
    }
    const ack = await this._emitAck('consume', {
      transportId: this._recvTransport.id,
      producerId,
      rtpCapabilities: this._device.rtpCapabilities,
    });
    const consumer = await this._recvTransport.consume({
      id: ack.id, producerId: ack.producerId, kind: ack.kind, rtpParameters: ack.rtpParameters,
    });
    const peer = this._addPeer(participantId);
    const effectiveMediaType = mediaType || ack.mediaType || 'camera';
    peer.addTrack(consumer.track, effectiveMediaType);
    const rec = { peer, consumer, mediaType: effectiveMediaType };
    this._consumersByProducer.set(producerId, rec);
    // E4 — attach SFrame decryption transform if the room has E2E
    // media encryption enabled. The receiver decrypts opaque frame
    // payloads using the sender's per-sender key (derived from the
    // shared room key + the producer's participantId).
    this._attachReceiverTransform(rec).catch(() => {});
    this.emit('peer-track', peer, consumer.track, { mediaType: effectiveMediaType });
    if (effectiveMediaType === 'screen') {
      this.emit('peer-screen-stream-changed', peer);
      this._emitScreenShareTransition(peer);
    }
  }

  // D1.1 — diff the new top-N against `_currentTopN`, consume newcomers'
  // deferred video, close consumers for departures. Audio consumers are
  // never touched. No-op when subscription mode is 'all'.
  async _applyTopN(speakers) {
    const next = new Set(speakers);
    this._currentTopN = next;
    if (this._subscriptionMode !== 'top-n') return;

    const consumes = [];
    for (const [producerId, info] of this._videoProducerInfo) {
      const inSet = next.has(info.participantId);
      const hasConsumer = this._consumersByProducer.has(producerId);
      if (inSet && !hasConsumer) {
        consumes.push(this._consumeProducer({ producerId, ...info }));
      } else if (!inSet && hasConsumer) {
        this._closeConsumerLocal(producerId);
      }
    }
    if (consumes.length) await Promise.allSettled(consumes);
  }

  // Used when switching mode 'top-n' → 'all'. Consume anything we held back.
  async _consumeAllDeferred() {
    const consumes = [];
    for (const [producerId, info] of this._videoProducerInfo) {
      if (!this._consumersByProducer.has(producerId)) {
        consumes.push(this._consumeProducer({ producerId, ...info }));
      }
    }
    if (consumes.length) await Promise.allSettled(consumes);
  }

  // Used when switching mode 'all' → 'top-n' to enforce the cap immediately.
  async _closeOutOfTopN() {
    for (const [producerId, info] of this._videoProducerInfo) {
      if (!this._currentTopN.has(info.participantId)
          && this._consumersByProducer.has(producerId)) {
        this._closeConsumerLocal(producerId);
      }
    }
  }

  // Close a consumer locally and detach its track from the peer's stream,
  // mirroring the cleanup _onProducerClosed does for the upstream-close
  // path. Also tell the server (`close-consumer`) so its mediasoup
  // consumer is freed and SFU stops sending RTP for this track — this
  // is the bandwidth-saving half of D1.1; without the server-side close
  // we'd just stop decoding while the SFU still pumped the bytes.
  // The producer itself stays up for other consumers in the room. The
  // info entry in `_videoProducerInfo` is kept so a future top-N
  // entry for the same participant can re-consume from scratch.
  _closeConsumerLocal(producerId) {
    const rec = this._consumersByProducer.get(producerId);
    if (!rec) return;
    this._consumersByProducer.delete(producerId);
    const consumerId = rec.consumer && rec.consumer.id;
    try { rec.consumer.close(); } catch (_) {}
    if (consumerId) {
      try { this._socket.emit('close-consumer', { consumerId }); } catch (_) {}
    }
    try {
      const stream = rec.mediaType === 'screen' ? rec.peer.screenStream : rec.peer.stream;
      if (stream) {
        for (const t of [...stream.getTracks()]) {
          if (t.id === rec.consumer?.track?.id) {
            try { stream.removeTrack(t); } catch (_) {}
          }
        }
      }
      if (rec.mediaType === 'screen') {
        this.emit('peer-screen-stream-changed', rec.peer);
        this._emitScreenShareTransition(rec.peer);
      }
    } catch (_) {}
    this.emit('peer-track', rec.peer, null, { mediaType: rec.mediaType, removed: true });
  }

  async _onModeChanged({ mode, rtpCapabilities }) {
    if (mode === 'sfu' && this.mode !== 'sfu') {
      // Tear down P2P connections before going SFU.
      for (const pc of this._peerConnections.values()) try { pc.close(); } catch (_) {}
      this._peerConnections.clear();
      // Drop the (now-stale) P2P remote tracks so SFU consumers attach to a
      // clean per-peer stream. The freshly-consumed tracks come in via
      // `new-producer` and get added through _consumeProducer.
      for (const peer of this.peers.values()) peer.removeTracks('all');
      await this._enterSfuMode(rtpCapabilities);
    }
  }

  async _onNewProducer(info) {
    if (this.mode !== 'sfu') return;
    if (!this._recvTransport) {
      // Recv transport still negotiating — queue and let _enterSfuMode
      // drain us once it's ready. Without this, a producer announced
      // during the setup window is silently lost and the corresponding
      // peer renders black until the next mode change.
      this._pendingProducers.push(info);
      return;
    }
    await this._consumeProducer(info);
  }

  _onProducerClosed(info) {
    // We do NOT close the consumer or stop its track here. mediasoup-client
    // already closes the consumer when the upstream producer closes;
    // calling stop() / close() ourselves races with that auto-close and
    // can hang the receiving page (real bug observed during QA).
    //
    // Just unhook the track from peer.screenStream so the demo's
    // attachStreams sees an empty stream and tears down the tile. The
    // browser will reclaim the consumer's track naturally once the
    // mediasoup-client lifecycle completes.
    const producerId = info && info.producerId;
    if (!producerId) return;
    // Whether we currently have a consumer or just a deferred-info entry,
    // the producer is gone — drop both so a future re-publish under the
    // same id (which mediasoup won't actually do, but defence in depth)
    // doesn't see stale state.
    this._videoProducerInfo.delete(producerId);
    const rec = this._consumersByProducer.get(producerId);
    if (!rec) return;
    this._consumersByProducer.delete(producerId);
    try {
      if (rec.mediaType === 'screen' && rec.peer.screenStream) {
        for (const t of [...rec.peer.screenStream.getTracks()]) {
          try { rec.peer.screenStream.removeTrack(t); } catch (_) {}
        }
        // No more `rec.peer.screenStream = null`. The MediaStream
        // reference is stable now (Peer.js); we just emptied its
        // tracks so consumers see an empty stream.
        this.emit('peer-screen-stream-changed', rec.peer);
        this._emitScreenShareTransition(rec.peer);
      } else if (rec.peer.stream) {
        // Camera/mic track gone — remove from peer.stream (don't stop it).
        for (const t of [...rec.peer.stream.getTracks()]) {
          if (t.id === rec.consumer?.track?.id) {
            try { rec.peer.stream.removeTrack(t); } catch (_) {}
          }
        }
      }
    } catch (_) {}
    // Re-emit peer-track so consumers (the demo's attachStreams) re-run
    // their tile-state logic. They'll now see screenStream is empty and
    // can remove the tile.
    this.emit('peer-track', rec.peer, null, { mediaType: rec.mediaType, removed: true });
  }

  // ---------- Messaging --------------------------------------------------
  async _onKeyBundle({ from, bundle }) {
    if (!bundle || from === this.participantId) return;
    if (bundle.type === 'pubkey') {
      this._peerPubKeys.set(from, bundle.pubKey);
      // If we already hold the room key, wrap it for the new peer.
      if (this._roomKey) {
        const wrap = await wrapRoomKeyForPeer(this._roomKey, this._ecdh.keypair.privateKey, bundle.pubKey);
        this._socket.emit('key-bundle', {
          to: from,
          bundle: { type: 'room-key', wrapped: wrap.wrapped, iv: wrap.iv, senderPubKey: this._ecdh.pubJwk },
        });
      }
    } else if (bundle.type === 'room-key' && !this._roomKey) {
      try {
        this._roomKey = await unwrapRoomKey(
          bundle.wrapped, bundle.iv, this._ecdh.keypair.privateKey, bundle.senderPubKey,
        );
        this.emit('room-key-ready');
      } catch (e) {
        this.emit('error', new Error('Failed to unwrap room key: ' + e.message));
      }
    }
  }

  async _onNewMessage({ id, senderId, senderDisplayName, encrypted, iv, timestamp }) {
    let text = null;
    if (this._roomKey) {
      try { text = await decryptText(this._roomKey, encrypted, iv); } catch (_) {}
    }
    this.emit('message', new Message({
      id, senderId, senderDisplayName, timestamp, text, encrypted, iv,
    }));
  }
}

// J4 #11 — typed event-name constants. Use as
// `room.on(Room.Events.PEER_JOINED, ...)` instead of stringly-typed
// `room.on('peer-joined', ...)`. Identical at runtime; saves callers
// from typo-induced silent failures.
Room.Events = Object.freeze({
  // Connection lifecycle
  CONNECTION_STATE: 'connection-state',
  DISCONNECTED: 'disconnected',
  ROOM_KEY_READY: 'room-key-ready',
  ROOM_READY: 'room-ready',
  // Membership
  PEER_JOINED: 'peer-joined',
  PEER_LEFT: 'peer-left',
  PEER_TRACK: 'peer-track',
  PEER_SCREEN_STREAM_CHANGED: 'peer-screen-stream-changed',
  ROOM_MODE_CHANGED: 'room-mode-changed',
  // Local stream + screen share
  LOCAL_STREAM_UPDATED: 'local-stream-updated',
  SCREENSHARE_ENDED: 'screenshare-ended',
  // Speaker
  ACTIVE_SPEAKER: 'active-speaker',
  // Chat
  MESSAGE: 'message',
  // AI: voice
  TRANSCRIPTION: 'transcription',
  TRANSLATION: 'translation',
  TRANSLATED_AUDIO: 'translated-audio',
  // AI: assistant + corrections
  HEBBS_MESSAGE: 'hebbs-message',
  HEBBS_RESPONSE: 'hebbs-response',
  CORRECTION_SUGGESTION: 'correction-suggestion',
  FACT_CHECK: 'fact-check',
  // AI: whiteboard
  WHITEBOARD_UPDATE: 'whiteboard-update',
  WHITEBOARD_ANNOTATIONS: 'whiteboard-annotations',
  // AI: backgrounds + avatar
  BACKGROUND_READY: 'background-ready',
  BACKGROUND_ERROR: 'background-error',
  BACKGROUND_CLEARED: 'background-cleared',
  AVATAR_READY: 'avatar-ready',
  AVATAR_CLEARED: 'avatar-cleared',
  AUTO_FRAME_ENABLED: 'auto-frame-enabled',
  // AI participant
  AI_PARTICIPANT_JOINED: 'ai-participant-joined',
  AI_PARTICIPANT_UPDATED: 'ai-participant-updated',
  AI_PARTICIPANT_LEFT: 'ai-participant-left',
  AI_VOICE: 'ai-voice',
  // Remote desktop control
  CONTROL_REQUEST_INCOMING: 'control-request-incoming',
  CONTROL_GRANTED: 'control-granted',
  CONTROL_DENIED: 'control-denied',
  CONTROL_REVOKED: 'control-revoked',
  CONTROL_ACTIVE: 'control-active',
  CONTROL_INACTIVE: 'control-inactive',
  REMOTE_INPUT: 'remote-input',
});
