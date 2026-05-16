// Phase 4F — Whiteboard SDK (headless data + event layer).
//
// Wraps the socket events that drive the AI-generated SVG whiteboard plus
// per-shape user annotations. Pure data — no DOM, no rendering. Pair this
// with WhiteboardEditor for a drop-in UI, or render your own.
//
//   import { HebbsClient, WhiteboardEditor } from '@hebbs/sdk';
//   const room = await hebbs.connect(token);
//
//   // Headless usage
//   const wb = room.whiteboard;
//   wb.on('update', ({ svg, version, prompt }) => render(svg));
//   wb.on('shape-added', (shape) => addToCanvas(shape));
//   await wb.generate('flowchart of CPU cache');
//   wb.addShape({ type: 'rect', x: 100, y: 100, width: 200, height: 100,
//                 color: '#6366f1', width: 2 });
//
//   // Or drop in the editor
//   const editor = new WhiteboardEditor({ whiteboard: wb, container });
//
// Server-side socket events used:
//   emit  whiteboard-command  { text }                     → ack { svg, version, prompt }
//   emit  whiteboard-annotate { strokes: [shape] }         → ack { id }
//   emit  get-whiteboard      {}                           → ack { svg, version, annotations }
//   recv  whiteboard-update         { svg, version, prompt, generatedAt, author, displayName }
//   recv  whiteboard-annotations    { id, author, strokes, addedAt }

class Emitter {
  constructor() { this._listeners = new Map(); }
  on(event, fn) { (this._listeners.get(event) || this._listeners.set(event, new Set()).get(event)).add(fn); return this; }
  off(event, fn) { this._listeners.get(event)?.delete(fn); }
  emit(event, ...args) { this._listeners.get(event)?.forEach((fn) => { try { fn(...args); } catch (_) {} }); }
}

// Decode Gemini's occasionally-double-escaped JSON output. If the SVG
// arrived with literal \" instead of ", attribute parsing fails server-
// side and every shape lands at (0,0). We catch that here defensively.
function _unescapeSvgIfNeeded(svgStr) {
  if (typeof svgStr !== 'string') return svgStr;
  if (!svgStr.includes('\\"')) return svgStr;
  if (svgStr.includes('"<')) return svgStr;
  try { return JSON.parse('"' + svgStr.replace(/(^|[^\\])"/g, '$1\\"') + '"'); }
  catch (_) { return svgStr; }
}

export class Whiteboard extends Emitter {
  /**
   * @param {object} opts
   * @param {object} opts.socket  - the room's socket.io client
   * @param {string} opts.participantId - local participant id (used to
   *   distinguish our own annotations from echoed ones)
   */
  constructor({ socket, participantId }) {
    super();
    if (!socket) throw new Error('Whiteboard requires a socket');
    this._socket = socket;
    this._me = participantId || null;

    // State.
    this.svg = null;
    this.version = 0;
    this.prompt = null;
    this.generatedAt = null;
    /** @type {Map<string, object>} - shape id → shape */
    this.shapes = new Map();

    // Wire socket events. The Whiteboard owns these subscriptions for its
    // lifetime; consumers can always call off() / destroy() to detach.
    this._onUpdate = (msg) => this._handleUpdate(msg);
    this._onAnnotation = (ann) => this._handleAnnotation(ann);
    this._onOpened = (msg) => this._handleOpened(msg);
    this._socket.on('whiteboard-update', this._onUpdate);
    this._socket.on('whiteboard-annotations', this._onAnnotation);
    this._socket.on('whiteboard-opened', this._onOpened);
  }

  /**
   * Ask the server to generate (or refine) the AI layer of the whiteboard.
   * Resolves with { svg, version, prompt } on success.
   */
  async generate(prompt) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('whiteboard generate timeout')), 60_000);
      this._socket.emit('whiteboard-command', { text: prompt }, (ack) => {
        clearTimeout(t);
        if (!ack?.ok) return reject(new Error(ack?.error || 'whiteboard_failed'));
        resolve(ack);
      });
    });
  }

  /**
   * Add a user shape. The server stamps an id and broadcasts to peers.
   * Pass a shape JSON like:
   *   { type: 'pen' | 'rect' | 'ellipse' | 'line' | 'arrow' | 'text',
   *     x, y, width, height, x1, y1, x2, y2, points, text, fontSize,
   *     color, strokeWidth }
   * Returns the shape (with assigned id) once the server acks.
   */
  addShape(shape) {
    if (!shape || !shape.type) throw new Error('shape.type required');
    const id = shape.id || ('usr-' + Math.random().toString(36).slice(2, 10));
    const enriched = { ...shape, id, author: this._me };
    this.shapes.set(id, enriched);
    this.emit('shape-added', enriched);
    this._broadcast(enriched);
    return enriched;
  }

  /**
   * Update an existing shape (move, resize, edit text, recolor). Pass the
   * full shape with the same `id` and updated fields.
   */
  updateShape(shape) {
    if (!shape?.id) throw new Error('shape.id required');
    const existing = this.shapes.get(shape.id);
    const merged = { ...existing, ...shape, author: existing?.author || this._me };
    this.shapes.set(shape.id, merged);
    this.emit('shape-updated', merged);
    this._broadcast(merged);
    return merged;
  }

  /**
   * Remove a shape by id. Broadcasts a tombstone so peers also remove it.
   */
  removeShape(id) {
    const shape = this.shapes.get(id);
    if (!shape) return false;
    this.shapes.delete(id);
    this.emit('shape-removed', id);
    this._broadcast({ ...shape, _deleted: true });
    return true;
  }

  /**
   * Snapshot of current state (useful for serialization / late-joining peers).
   */
  getState() {
    return {
      svg: this.svg,
      version: this.version,
      prompt: this.prompt,
      generatedAt: this.generatedAt,
      shapes: [...this.shapes.values()],
    };
  }

  /**
   * Hydrate from a server snapshot (typically `await room._socket.emit(
   * 'get-whiteboard', {}, ack => ...)`).
   */
  hydrate({ svg, version, prompt, generatedAt, annotations } = {}) {
    if (svg) {
      this.svg = _unescapeSvgIfNeeded(svg);
      this.version = version || this.version;
      this.prompt = prompt || this.prompt;
      this.generatedAt = generatedAt || this.generatedAt;
      this.emit('update', { svg: this.svg, version: this.version, prompt: this.prompt });
    }
    if (Array.isArray(annotations)) {
      for (const a of annotations) this._mergeAnnotation(a);
    }
  }

  /**
   * Tell the room "I opened the whiteboard panel" so other peers can
   * mount their editor on the same screen real estate. Server broadcasts
   * the event back to everyone in the room (including us, harmlessly —
   * _handleOpened ignores echoes from our own participantId).
   */
  notifyOpened() {
    if (!this._socket) return;
    this._socket.emit('whiteboard-opened', {}, () => {});
  }

  /**
   * Detach socket listeners. Call this if you're swapping in a new
   * Whiteboard instance or tearing down the room.
   */
  destroy() {
    try { this._socket.off('whiteboard-update', this._onUpdate); } catch (_) {}
    try { this._socket.off('whiteboard-annotations', this._onAnnotation); } catch (_) {}
    try { this._socket.off('whiteboard-opened', this._onOpened); } catch (_) {}
    this._listeners.clear();
  }

  // ---- internal ----------------------------------------------------------

  _handleUpdate({ svg, version, prompt, generatedAt, author, displayName } = {}) {
    this.svg = _unescapeSvgIfNeeded(svg);
    this.version = version || this.version + 1;
    this.prompt = prompt;
    this.generatedAt = generatedAt;
    this.emit('update', {
      svg: this.svg, version: this.version, prompt, generatedAt, author, displayName,
    });
  }

  _handleAnnotation(ann) {
    if (!ann || !Array.isArray(ann.strokes)) return;
    for (const sh of ann.strokes) this._mergeAnnotation({ shape: sh });
  }

  _mergeAnnotation({ shape }) {
    if (!shape || !shape.id) return;
    // Echo of our own outbound? The server doesn't filter — we do, by
    // comparing author. The room id is set when the shape was constructed
    // locally, so suppressing self-echo here avoids double-rendering.
    if (shape.author === this._me && this.shapes.has(shape.id)) return;
    if (shape._deleted) {
      if (this.shapes.has(shape.id)) {
        this.shapes.delete(shape.id);
        this.emit('shape-removed', shape.id);
      }
      return;
    }
    const existed = this.shapes.has(shape.id);
    this.shapes.set(shape.id, shape);
    this.emit(existed ? 'shape-updated' : 'shape-added', shape);
  }

  _broadcast(shape) {
    if (!this._socket) return;
    // Strip private fields that may be attached by the editor
    // (DOM node refs, transient drag offsets).
    const { _node, _ox, _oy, ...payload } = shape;
    this._socket.emit('whiteboard-annotate', { strokes: [payload] }, () => {});
  }

  _handleOpened({ author } = {}) {
    // Don't re-fire on our own emissions — the server echoes to everyone.
    if (author && author === this._me) return;
    this.emit('open', { author });
  }
}
