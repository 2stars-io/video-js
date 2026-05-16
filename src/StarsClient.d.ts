// TypeScript declarations for @2stars/sdk public surface.
// Hand-maintained alongside the JS source — keep in sync when adding
// new public methods/events. The JS files themselves remain untyped
// (they ship as plain ES modules), so consumers' TS / ESM bundlers
// pick up types from this file via the `"types"` field in package.json.

/* eslint-disable @typescript-eslint/no-explicit-any */

// ---------------------------------------------------------------------
// Top-level entry point
// ---------------------------------------------------------------------

export interface StarsClientOptions {
  /**
   * Base URL of the 2Stars API. Defaults to `window.location.origin`,
   * which is correct when the SDK is served from the same host as the
   * API (e.g. demo.html). For npm consumers, pass an explicit URL like
   * `https://api.2stars.io`. The SDK constructs its REST calls under
   * `/video/v3/*` against this base.
   */
  url?: string;
  /**
   * Peer-injected `io` factory from `socket.io-client`. Required.
   */
  io: unknown;
  /**
   * Peer-injected `mediasoup-client` module — required for SFU mode
   * (rooms with > 4 participants). Pass the namespace import:
   * `import * as mediasoupClient from 'mediasoup-client';`
   */
  mediasoupClient?: unknown;
  /**
   * Peer-injected MediaPipe runtime — required for `setBackground()`
   * + `setAvatar()`. Shape: `{ SelfieSegmentation, FaceMesh, locateFile? }`.
   * Typically loaded via CDN script tags on the host page; pass the
   * resulting global. Optional — features that need it surface clear
   * errors when missing.
   */
  mediapipe?: unknown;
}

export class StarsClient {
  constructor(options: StarsClientOptions);
  /**
   * Open a Socket.IO connection authenticated with `participantToken`,
   * auto-join the room baked into the token, and resolve to a `Room`
   * handle. Rejects on auth / connect failure.
   */
  connect(participantToken: string): Promise<Room>;
}

/** Backward-compatibility alias. Use `StarsClient` for new code. */
export const HebbsClient: typeof StarsClient;

// ---------------------------------------------------------------------
// Room
// ---------------------------------------------------------------------

export type RoomMode = 'p2p' | 'sfu';

export interface RoomJoinAck {
  ok: true;
  mode: RoomMode;
  peers: Array<{ participantId: string; displayName: string | null }>;
  features: Record<string, boolean>;
  rtpCapabilities?: unknown;
}

export interface PublishOptions {
  constraints?: MediaStreamConstraints;
  /** When a track ends mid-call, re-acquire from the same constraints. */
  autoRecover?: boolean;
  /** Force-enable face-tracking auto-frame regardless of feature flag. */
  autoFrame?: boolean;
}

/** Typed event-name constants — `room.on(Room.Events.PEER_JOINED, ...)`. */
export const RoomEventNames: {
  readonly CONNECTION_STATE: 'connection-state';
  readonly DISCONNECTED: 'disconnected';
  readonly ROOM_KEY_READY: 'room-key-ready';
  readonly ROOM_READY: 'room-ready';
  readonly PEER_JOINED: 'peer-joined';
  readonly PEER_LEFT: 'peer-left';
  readonly PEER_TRACK: 'peer-track';
  readonly PEER_STATE_CHANGED: 'peer-state-changed';
  readonly PEER_SCREEN_STREAM_CHANGED: 'peer-screen-stream-changed';
  readonly ROOM_MODE_CHANGED: 'room-mode-changed';
  readonly LOCAL_STREAM_UPDATED: 'local-stream-updated';
  readonly SCREENSHARE_ENDED: 'screenshare-ended';
  readonly ACTIVE_SPEAKER: 'active-speaker';
  readonly MESSAGE: 'message';
  readonly TRANSCRIPTION: 'transcription';
  readonly TRANSLATION: 'translation';
  readonly TRANSLATED_AUDIO: 'translated-audio';
  readonly HEBBS_MESSAGE: 'hebbs-message';
  readonly HEBBS_RESPONSE: 'hebbs-response';
  readonly CORRECTION_SUGGESTION: 'correction-suggestion';
  readonly FACT_CHECK: 'fact-check';
  readonly WHITEBOARD_UPDATE: 'whiteboard-update';
  readonly WHITEBOARD_ANNOTATIONS: 'whiteboard-annotations';
  readonly BACKGROUND_READY: 'background-ready';
  readonly BACKGROUND_ERROR: 'background-error';
  readonly BACKGROUND_CLEARED: 'background-cleared';
  readonly AVATAR_READY: 'avatar-ready';
  readonly AVATAR_CLEARED: 'avatar-cleared';
  readonly AUTO_FRAME_ENABLED: 'auto-frame-enabled';
  readonly AI_PARTICIPANT_JOINED: 'ai-participant-joined';
  readonly AI_PARTICIPANT_UPDATED: 'ai-participant-updated';
  readonly AI_PARTICIPANT_LEFT: 'ai-participant-left';
  readonly AI_VOICE: 'ai-voice';
  readonly CONTROL_REQUEST_INCOMING: 'control-request-incoming';
  readonly CONTROL_GRANTED: 'control-granted';
  readonly CONTROL_DENIED: 'control-denied';
  readonly CONTROL_REVOKED: 'control-revoked';
  readonly CONTROL_ACTIVE: 'control-active';
  readonly CONTROL_INACTIVE: 'control-inactive';
  readonly REMOTE_INPUT: 'remote-input';
  // E6.1 — moderation
  readonly KICKED: 'kicked';
  readonly FORCE_MUTED: 'force-muted';
  readonly BANNED: 'banned';
  readonly ROOM_LOCKED: 'room-locked';
  readonly MODERATION_EVENT: 'moderation-event';
  // E7 — visibility
  readonly VISIBILITY_CHANGED: 'visibility-changed';
};

// E6.1 — moderation event payloads.
export type RoomRole = 'moderator' | 'participant';
export interface ModerationKickedEvent {
  reason: string | null;
  by: string | null;          // moderator participantId
}
export interface ModerationForceMutedEvent {
  kind: 'audio' | 'video';
  by: string | null;
}
export interface ModerationBannedEvent {
  reason: string | null;
  /** ISO timestamp until which the ban applies; null = permanent. */
  bannedUntil: string | null;
  by: string | null;
}
export interface ModerationRoomLockedEvent {
  locked: boolean;
  by: string | null;
}
/**
 * Generic audit-feed message — fires alongside the specific event
 * (kicked / banned / etc.) AND on actions that don't have a per-target
 * event (e.g. unban). Useful for "X did Y to Z" toasts.
 */
export interface ModerationAuditEvent {
  action: 'kick' | 'mute' | 'ban' | 'unban' | 'lock' | 'unlock' | string;
  target?: string;            // affected participantId
  by?: string;                // moderator participantId
  [k: string]: unknown;
}

// E7 — visibility.
export interface VisibilityChangedEvent {
  visible: boolean;
}
export interface ConfigurePresenceOptions {
  /**
   * When true, auto-pause the local video track when the host app
   * goes background; resume on foreground. Audio is never auto-muted.
   * Tracks the user explicitly disabled stay disabled — only tracks
   * WE paused get re-enabled. Default false.
   */
  pauseVideoOnBackground?: boolean;
}

export interface BanPeerOptions {
  /** Ban TTL in ms; null/omitted = permanent. */
  durationMs?: number | null;
  reason?: string | null;
}

export class Room {
  /** Same const as the namespace export, exposed as a static for
   *  `room.on(Room.Events.PEER_JOINED, ...)` style usage. */
  static readonly Events: typeof RoomEventNames;

  // ----- presence ----------------------------------------------------
  readonly roomCode: string | null;
  readonly participantId: string | null;
  readonly displayName: string | null;
  readonly mode: RoomMode | null;
  /** ICE servers received from the server during auth. */
  readonly iceServers: ReadonlyArray<RTCIceServer>;
  /** Effective per-room feature flags (admin-resolved). */
  readonly features: Record<string, boolean>;
  /** Live map keyed by participantId. */
  readonly peers: Map<string, Peer>;
  /** Snapshot of peers currently sharing a screen. */
  readonly screenSharers: ReadonlyArray<Peer>;

  // ----- readiness ---------------------------------------------------
  /**
   * Resolves once the SDK is fully usable: socket connected + room
   * joined + E2E room key established. Stable reference across
   * accesses — `await room.ready` then call `room.sendMessage()`
   * etc. without worrying about "key not yet established" rejections.
   */
  readonly ready: Promise<void>;
  readonly isReady: boolean;
  /** True once the E2E room key has been established. */
  readonly isRoomKeyReady: boolean;

  // ----- membership lifecycle ---------------------------------------
  /**
   * Join the room. Idempotent — no-op if already joined to the same
   * roomCode. Most apps don't need to call this directly because
   * `StarsClient.connect()` auto-joins via the JWT's roomCode claim;
   * exists for React-style explicit mount/unmount lifecycles.
   */
  join(roomCode?: string): Promise<RoomJoinAck>;
  /** Tear down the connection. Idempotent. Alias for `disconnect()`. */
  leave(): Promise<void>;
  /** Same as `leave()`. */
  disconnect(): void;

  // ----- media plane -------------------------------------------------
  /** Publish a local MediaStream (camera + mic). */
  publish(stream: MediaStream, options?: PublishOptions): Promise<void>;
  /** Stop publishing local tracks; keep signaling alive. */
  unpublish(): Promise<void>;
  /** Re-acquire a track that ended mid-call. */
  retryLocalTrack(kind?: 'video' | 'audio'): Promise<void>;

  /** Publish a getDisplayMedia stream as a screen-share producer. */
  shareScreen(stream: MediaStream): Promise<void>;
  /** Stop the local screen-share. Idempotent. */
  stopShareScreen(): Promise<void>;
  isSharingScreen(): boolean;

  /** Bind a `<video>` element to the local stream (legacy DOM helper). */
  attachLocalVideo(el: HTMLVideoElement): () => void;

  /**
   * Toggle the local camera and broadcast the change to peers. Owns
   * both the `track.enabled` flip on local video tracks AND the
   * `participant-state` socket emit, so peers can render an avatar
   * placeholder instead of black frames. Idempotent — safe to call
   * before `publish()`. The current value is mirrored on every
   * remote {@link Peer.videoEnabled}.
   */
  setCameraEnabled(enabled: boolean): void;
  /** As {@link setCameraEnabled}, but for the microphone. */
  setMicEnabled(enabled: boolean): void;
  /** Last value passed to {@link setCameraEnabled} (default: true). */
  isCameraEnabled(): boolean;
  /** Last value passed to {@link setMicEnabled} (default: true). */
  isMicEnabled(): boolean;

  // ----- AI features -------------------------------------------------
  setBackground(prompt: string): Promise<unknown>;
  clearBackground(): Promise<void>;
  setAvatar(opts?: { description?: string; voice?: string }): Promise<unknown>;
  clearAvatar(): Promise<void>;
  askHebbs(text: string): Promise<unknown>;
  askHebbsInChat(text: string, opts?: { private?: boolean }): Promise<unknown>;
  requestCorrection(text: string, opts?: { language?: string; tone?: string }): Promise<unknown>;
  enableAssistant(enabled: boolean, options?: Record<string, unknown>): Promise<unknown>;
  regenerateAssistantAvatar(description: string): Promise<unknown>;

  // ----- remote desktop control -------------------------------------
  requestControl(targetParticipantId: string): Promise<unknown>;
  grantControl(requestId: string): Promise<unknown>;
  denyControl(requestId: string, reason?: string): Promise<unknown>;
  revokeControl(reason?: string): Promise<unknown>;
  sendRemoteInput(event: RemoteInputEvent): void;

  // ----- moderation (E6.1) ------------------------------------------
  /**
   * The role assigned to this participant by the join-room ack.
   * `'moderator'` for participants whose JWT carries a moderator
   * claim; `'participant'` for everyone else. Methods below all
   * require role === 'moderator' or they throw locally before
   * hitting the wire.
   */
  readonly role: RoomRole;
  readonly isModerator: boolean;
  /** Kick a peer from the room. Moderator only. */
  kickPeer(participantId: string, reason?: string | null): Promise<unknown>;
  /** Force-mute someone else's mic or camera. Moderator only. */
  mutePeer(participantId: string, kind: 'audio' | 'video'): Promise<unknown>;
  /** Ban a peer (TTL via opts.durationMs; permanent when null). Moderator only. */
  banPeer(participantId: string, opts?: BanPeerOptions): Promise<unknown>;
  /** Lift a previous ban. Moderator only. */
  unbanPeer(participantId: string): Promise<unknown>;
  /** Lock the room — refuse new joiners. Pass `false` to unlock. Moderator only. */
  lockRoom(locked?: boolean): Promise<unknown>;

  // ----- visibility / background-tab resilience (E7) ----------------
  /**
   * Configure how the room reacts when the host page/app is
   * backgrounded. The `visibility-changed` event always fires on
   * transitions; auto-pause is opt-in.
   */
  configurePresence(opts?: ConfigurePresenceOptions): void;

  // ----- chat --------------------------------------------------------
  sendMessage(text: string): Promise<Message>;
  /**
   * Fetch past messages for this room, oldest first. Each row is
   * decrypted in place; `text` is null if decryption fails.
   */
  fetchHistory(opts?: { limit?: number; before?: string | null }): Promise<Message[]>;

  // ----- lazy AI submodules -----------------------------------------
  readonly whiteboard: Whiteboard;
  readonly transcription: Transcription;
  readonly aiParticipant: AIParticipant;

  // ----- event surface ----------------------------------------------
  on(event: 'peer-joined', handler: (peer: Peer) => void): this;
  on(event: 'peer-left', handler: (info: { participantId: string }) => void): this;
  on(event: 'peer-track', handler: (
    peer: Peer,
    track: MediaStreamTrack | null,
    meta?: { mediaType?: 'camera' | 'screen'; removed?: boolean },
  ) => void): this;
  on(event: 'peer-screen-stream-changed', handler: (peer: Peer) => void): this;
  /** A peer's camera or microphone enabled flag changed. Read the
   *  current values on `peer.videoEnabled` / `peer.audioEnabled`. */
  on(event: 'peer-state-changed', handler: (peer: Peer) => void): this;
  /** Dominant speaker changed. Server-side mediasoup ActiveSpeakerObserver
   *  emits this at ≤300ms cadence; payload is the speaker's participantId. */
  on(event: 'active-speaker', handler: (participantId: string) => void): this;
  /** Per-peer screen-share transition events — fire when the peer's
   *  screen-share track count crosses zero in either direction. */
  on(event: 'screen-share-started' | 'screen-share-stopped',
     handler: (peer: Peer) => void): this;
  on(event: 'room-mode-changed', handler: (info: { mode: RoomMode }) => void): this;
  on(event: 'local-stream-updated', handler: (info: { stream: MediaStream }) => void): this;
  on(event: 'screenshare-ended', handler: () => void): this;
  on(event: 'message', handler: (msg: Message) => void): this;
  on(event: 'connection-state', handler: (info: { connected: boolean; reason?: string }) => void): this;
  on(event: 'room-key-ready', handler: () => void): this;
  on(event: 'room-ready', handler: () => void): this;
  on(event: 'background-cleared' | 'avatar-cleared' | 'auto-frame-enabled', handler: () => void): this;
  // AI feature events
  on(event: 'transcription', handler: (entry: TranscriptionEntry) => void): this;
  on(event: 'translation',   handler: (entry: TranslationEntry) => void): this;
  on(event: 'fact-check',    handler: (claim: FactCheckClaim) => void): this;
  on(event: 'hebbs-message' | 'hebbs-response', handler: (msg: AssistantMessage) => void): this;
  on(event: 'correction-suggestion', handler: (msg: CorrectionSuggestion) => void): this;
  on(event: 'translated-audio', handler: (msg: TranslatedAudio) => void): this;
  on(event: 'whiteboard-update', handler: (msg: WhiteboardUpdate) => void): this;
  on(event: 'whiteboard-annotations', handler: (msg: WhiteboardAnnotations) => void): this;
  on(event: 'background-ready', handler: (msg: BackgroundReady) => void): this;
  on(event: 'background-error', handler: (msg: BackgroundError) => void): this;
  on(event: 'avatar-ready', handler: (msg: AvatarReady) => void): this;
  on(event: 'ai-participant-joined' | 'ai-participant-updated' | 'ai-participant-left', handler: (info: AIParticipantInfo) => void): this;
  on(event: 'ai-voice', handler: (msg: AIVoice) => void): this;
  // Remote desktop control events
  on(event: 'control-request-incoming', handler: (msg: ControlRequest) => void): this;
  on(event: 'control-granted' | 'control-denied' | 'control-revoked' | 'control-active' | 'control-inactive', handler: (msg: ControlEvent) => void): this;
  on(event: 'remote-input', handler: (msg: RemoteInputEvent) => void): this;
  // Catch-all for events we haven't enumerated yet.
  on(event: string, handler: (...args: any[]) => void): this;

  off(event: string, handler: (...args: any[]) => void): void;
}

// ---------------------------------------------------------------------
// Peer
// ---------------------------------------------------------------------

export class Peer {
  readonly participantId: string;
  readonly displayName: string | null;
  /** Stable reference — tracks come and go but the MediaStream is the same object. */
  readonly stream: MediaStream;
  /** Stable reference. Empty until the peer publishes a screen track; never null. */
  readonly screenStream: MediaStream;

  /** Whether this peer currently has their camera enabled. Defaults
   *  to true; updates land via the `peer-state-changed` event. */
  readonly videoEnabled: boolean;
  /** Whether this peer currently has their microphone enabled. */
  readonly audioEnabled: boolean;

  isSharingScreen(): boolean;
  addTrack(track: MediaStreamTrack, mediaType?: 'camera' | 'screen'): void;
  removeTracks(mediaType?: 'all' | 'camera' | 'screen'): void;
}

// ---------------------------------------------------------------------
// Message
// ---------------------------------------------------------------------

export class Message {
  readonly id: string;
  readonly senderId: string;
  /** Snapshot of the sender's displayName at write time (J4 #10).
   *  Null on rows written before the schema migration. */
  readonly senderDisplayName: string | null;
  readonly timestamp: string | number;
  /** Plaintext after E2E decryption; null if decryption failed. */
  readonly text: string | null;
  readonly encrypted?: string;
  readonly iv?: string;
}

// ---------------------------------------------------------------------
// Whiteboard
// ---------------------------------------------------------------------

export interface WhiteboardShape {
  id: string;
  type: 'pen' | 'rect' | 'ellipse' | 'arrow' | 'text' | string;
  [key: string]: unknown;
}

export class Whiteboard {
  /** Generate an AI-rendered SVG whiteboard from a prompt. */
  generate(prompt: string): Promise<unknown>;
  /** Add a hand-drawn shape and broadcast it to peers. */
  addShape(shape: WhiteboardShape): void;
  updateShape(shape: WhiteboardShape): void;
  removeShape(id: string): void;
  /** Snapshot of the current state — { svg, version, prompt, generatedAt, annotations }. */
  getState(): {
    svg: string | null;
    version: number;
    prompt: string | null;
    generatedAt: string | null;
    annotations: ReadonlyArray<unknown>;
  };
  /** Hydrate from a server snapshot (used during reconnect). */
  hydrate(state: Partial<ReturnType<Whiteboard['getState']>>): void;
  /** Notify peers we opened the whiteboard pane. */
  notifyOpened(): void;
  destroy(): void;

  on(event: 'update', handler: (msg: WhiteboardUpdate) => void): this;
  on(event: 'annotation', handler: (ann: { shape: WhiteboardShape }) => void): this;
  on(event: 'opened', handler: (info: { author?: string }) => void): this;
  on(event: string, handler: (...args: any[]) => void): this;
  off(event: string, handler: (...args: any[]) => void): void;
}

export interface WhiteboardEditorOptions {
  whiteboard: Whiteboard;
  container: HTMLElement;
  options?: Record<string, unknown>;
}

export class WhiteboardEditor {
  constructor(opts: WhiteboardEditorOptions);
  setTool(tool: 'pen' | 'rect' | 'ellipse' | 'arrow' | 'text' | 'select'): void;
  setColor(color: string): void;
  setWidth(width: number): void;
  zoom(action: 'in' | 'out' | 'reset'): void;
  fullscreen(): void;
  close(): void;
  destroy(): void;
}

// ---------------------------------------------------------------------
// Transcription
// ---------------------------------------------------------------------

export class Transcription {
  /** Begin live STT on the local mic and stream chunks to the server. */
  start(opts?: { language?: string }): Promise<void>;
  /** Stop the STT pipeline. Idempotent. */
  stop(): void;
  destroy(): void;

  on(event: 'transcript', handler: (entry: TranscriptionEntry) => void): this;
  on(event: 'translation', handler: (entry: TranslationEntry) => void): this;
  on(event: string, handler: (...args: any[]) => void): this;
  off(event: string, handler: (...args: any[]) => void): void;
}

// ---------------------------------------------------------------------
// AIParticipant
// ---------------------------------------------------------------------

export class AIParticipant {
  /** True if the AI participant is currently in the room. */
  readonly isPresent: boolean;
  /** Metadata once joined (displayName / voice / capabilities). */
  readonly info: AIParticipantInfo | null;

  invite(opts?: Record<string, unknown>): Promise<unknown>;
  dismiss(): Promise<unknown>;
  regenerateAvatar(description: string): Promise<unknown>;
  ask(text: string): Promise<unknown>;
  askInChat(text: string, opts?: { private?: boolean }): Promise<unknown>;

  toJSON(): { displayName?: string; voice?: string; isPresent: boolean };
  destroy(): void;

  on(event: 'joined' | 'updated' | 'left', handler: (info: AIParticipantInfo) => void): this;
  on(event: 'message' | 'response', handler: (msg: AssistantMessage) => void): this;
  on(event: 'voice', handler: (msg: AIVoice) => void): this;
  on(event: 'correction', handler: (msg: CorrectionSuggestion) => void): this;
  on(event: string, handler: (...args: any[]) => void): this;
  off(event: string, handler: (...args: any[]) => void): void;
}

// ---------------------------------------------------------------------
// Wake-word detector
// ---------------------------------------------------------------------

export interface WakeWordOptions {
  onWake: () => void;
  /** 'manual' (default) requires button-press triggers; 'auto' would
   *  plug in a streaming engine (TODO in the SDK). */
  mode?: 'manual' | 'auto';
}

export class WakeWord {
  constructor(opts?: WakeWordOptions);
  start(): void;
  stop(): void;
  /** Pretend the wake word just fired. Useful for buttons + tests. */
  trigger(): void;
}

// ---------------------------------------------------------------------
// Wake-word matcher utilities
// ---------------------------------------------------------------------

/** Levenshtein edit distance — used by the matcher; exposed for custom UX. */
export function editDistance(a: string, b: string): number;
/** Fuzzy "did the user say 'hebbs'?" — tolerant of common mishearings. */
export function isHebbsLike(token: string): boolean;
/** Returns the trimmed wake-command if present, else null. */
export function findWakeCommand(text: string): string | null;
/** Bare "hey hebbs" with no following intent — used for greeting. */
export function isBareWakeUtterance(text: string): boolean;

// ---------------------------------------------------------------------
// Event payload shapes
// ---------------------------------------------------------------------

export interface TranscriptionEntry {
  speaker: string;
  displayName?: string | null;
  text: string;
  language?: string;
  timestamp?: string;
  isFinal?: boolean;
}
export interface TranslationEntry {
  speaker: string;
  translatedText: string;
  targetLang: string;
  timestamp?: string;
}
export interface FactCheckClaim {
  speaker: string;
  claim: string;
  correction: string;
  source?: string;
  confidence?: number;
  original?: string;
  at?: string;
}
export interface AssistantMessage {
  id?: string;
  text: string;
  mentioned?: string[];
  private?: boolean;
  at?: string;
}
export interface CorrectionSuggestion {
  original: string;
  suggestion: string;
  tone?: string;
  language?: string;
}
export interface TranslatedAudio {
  speaker: string;
  targetLang: string;
  /** Base64-encoded audio bytes. */
  audio: string;
}
export interface WhiteboardUpdate {
  svg: string;
  version?: number;
  prompt?: string;
  generatedAt?: string;
  author?: string;
  displayName?: string;
}
export interface WhiteboardAnnotations {
  annotations: ReadonlyArray<unknown>;
}
export interface BackgroundReady {
  url?: string;
  bytes?: number;
}
export interface BackgroundError {
  message: string;
}
export interface AvatarReady {
  description?: string;
  previewUrl?: string;
  voice?: string;
  metadata?: Record<string, unknown>;
}
export interface AIParticipantInfo {
  displayName?: string;
  voice?: string;
  capabilities?: ReadonlyArray<string>;
}
export interface AIVoice {
  audio: string;
  mimeType?: string;
}

// Remote desktop control
export interface ControlRequest {
  requestId: string;
  from: string;
  fromDisplayName?: string;
}
export interface ControlEvent {
  requestId?: string;
  reason?: string;
  participantId?: string;
}
export type RemoteInputEvent =
  | { type: 'pointermove' | 'pointerdown' | 'pointerup' | 'wheel'; nx: number; ny: number; button?: number; deltaX?: number; deltaY?: number }
  | { type: 'keydown' | 'keyup'; key: string; code?: string; modifiers?: string[] };
