// Phase 4D — AI participant wrapper.
//
// Tracks the lifecycle of a server-side AI participant ("Hebbs") in a room
// and gives consumers a clean API instead of subscribing to half a dozen
// `ai-participant-*` events directly.
//
//   const ai = room.aiParticipant;
//   ai.on('joined',  () => attachAiTile(ai));
//   ai.on('updated', () => updateAiAvatar(ai));
//   ai.on('left',    () => removeAiTile());
//   ai.on('voice',   ({ audio, mimeType, text }) => playClip(audio, mimeType));
//
//   await ai.invite({ displayName: 'Hebbs', voice: 'en-US-Wavenet-D' });
//   await ai.regenerateAvatar('low-poly fox');
//   await ai.dismiss();
//
// The class also caches the last-known fields so consumers can render the
// AI tile directly off `ai.id`, `ai.displayName`, `ai.avatar`, `ai.voice`,
// `ai.capabilities` without juggling event payloads.

class Emitter {
  constructor() { this._listeners = new Map(); }
  on(event, fn) { (this._listeners.get(event) || this._listeners.set(event, new Set()).get(event)).add(fn); return this; }
  off(event, fn) { this._listeners.get(event)?.delete(fn); }
  emit(event, ...args) { this._listeners.get(event)?.forEach((fn) => { try { fn(...args); } catch (_) {} }); }
}

export class AIParticipant extends Emitter {
  /**
   * @param {object} opts
   * @param {object} opts.socket - room's socket.io client
   * @param {Room}   opts.room   - parent Room (used for enableAssistant / regenerateAssistantAvatar)
   */
  constructor({ socket, room }) {
    super();
    this._socket = socket;
    this._room = room;

    /** @type {string|null} Server-assigned id; null when no AI is in the room. */
    this.id = null;
    this.displayName = null;
    this.avatar = null;            // data: URL or http(s): URL once available
    this.voice = null;
    /** @type {string[]} */
    this.capabilities = [];

    // Wire socket events to typed events on this object.
    this._onJoined  = (msg) => this._handleJoined(msg);
    this._onUpdated = (msg) => this._handleUpdated(msg);
    this._onLeft    = (msg) => this._handleLeft(msg);
    this._onVoice   = (msg) => this.emit('voice', msg);
    this._socket.on('ai-participant-joined',  this._onJoined);
    this._socket.on('ai-participant-updated', this._onUpdated);
    this._socket.on('ai-participant-left',    this._onLeft);
    this._socket.on('ai-voice',               this._onVoice);
  }

  /** True when an AI is currently in the room. */
  get isInRoom() { return this.id !== null; }

  /**
   * Spawn (or, if already present, sync) the AI participant in this room.
   * @param {object} [opts]
   * @param {string} [opts.displayName]
   * @param {string} [opts.systemPrompt]
   * @param {string} [opts.voice]
   * @param {string|'random'|'auto'} [opts.avatar] - data: / http(s): URL,
   *   or a description / 'random' / 'auto' to have the server generate one
   * @param {string[]} [opts.capabilities] - subset of ['voice','chat','screen-reading']
   * @param {string} [opts.language] - language hint that also flips on
   *   transcription for the inviter so wake words can be heard
   * @returns {Promise<object>} ack payload from the server
   */
  invite(opts = {}) { return this._room.enableAssistant(true, opts); }

  /** Remove the AI from the room. */
  dismiss() { return this._room.enableAssistant(false); }

  /**
   * Re-roll the avatar. Pass a description (e.g. "duck pirate") for a
   * specific look, or omit / pass null for a fresh random one.
   */
  regenerateAvatar(description) { return this._room.regenerateAssistantAvatar(description); }

  /** One-off Q&A — shorthand for room.askHebbs(text). */
  ask(text) { return this._room.askHebbs(text); }
  /** Ask in chat — shorthand for room.askHebbsInChat(text, opts). */
  askInChat(text, opts) { return this._room.askHebbsInChat(text, opts); }

  /** Snapshot of current state. */
  toJSON() {
    return {
      id: this.id, displayName: this.displayName, avatar: this.avatar,
      voice: this.voice, capabilities: this.capabilities, isInRoom: this.isInRoom,
    };
  }

  destroy() {
    try { this._socket.off('ai-participant-joined',  this._onJoined); } catch (_) {}
    try { this._socket.off('ai-participant-updated', this._onUpdated); } catch (_) {}
    try { this._socket.off('ai-participant-left',    this._onLeft); } catch (_) {}
    try { this._socket.off('ai-voice',               this._onVoice); } catch (_) {}
    this._listeners.clear();
  }

  // ---- internal ---------------------------------------------------------

  _handleJoined(ai) {
    const wasAlreadyKnown = this.id === ai.id;
    this.id = ai.id;
    this.displayName = ai.displayName || this.displayName;
    this.avatar = ai.avatar || this.avatar;
    this.voice = ai.voice || this.voice;
    this.capabilities = Array.isArray(ai.capabilities) ? ai.capabilities : this.capabilities;
    if (!wasAlreadyKnown) this.emit('joined', this);
    else this.emit('updated', this);
  }

  _handleUpdated(ai) {
    if (this.id !== ai.id) return;
    if (ai.displayName  !== undefined) this.displayName = ai.displayName;
    if (ai.avatar       !== undefined) this.avatar = ai.avatar;
    if (ai.voice        !== undefined) this.voice = ai.voice;
    if (Array.isArray(ai.capabilities)) this.capabilities = ai.capabilities;
    this.emit('updated', this);
  }

  _handleLeft(info) {
    if (info?.id && this.id && info.id !== this.id) return;
    const wasInRoom = this.isInRoom;
    this.id = null;
    this.displayName = null;
    this.avatar = null;
    this.voice = null;
    this.capabilities = [];
    if (wasInRoom) this.emit('left', info);
  }
}
