// Phase 4F — Whiteboard editor (drop-in UI).
//
// Renders a full collaborative editor on top of a Whiteboard data layer:
// toolbar (8 drawing tools, color picker, stroke width), zoomable / pannable
// SVG canvas, fullscreen toggle, click-to-select / drag-to-move / Delete-to-
// remove, double-click `<text>` to edit. Drawn shapes are persisted via the
// Whiteboard data layer, which broadcasts to other peers in the room.
//
// Usage:
//   import { WhiteboardEditor } from '@hebbs/sdk';
//   const editor = new WhiteboardEditor({
//     whiteboard: room.whiteboard,
//     container: document.getElementById('my-whiteboard'),
//   });
//   // optional public methods
//   editor.setTool('pen');
//   editor.setColor('#ef4444');
//   editor.fullscreen();
//   editor.destroy();
//
// The editor is fully self-contained — it injects its own scoped CSS the
// first time you instantiate it, builds its DOM into `container`, and tears
// it all down on destroy().

const VB_W = 1200;
const VB_H = 700;
const PALETTE = ['#1f2937', '#ef4444', '#f59e0b', '#10b981', '#6366f1', '#a855f7'];
const WIDTHS = [2, 4, 8];

// Inject styles once per page. Scoped to `.hebbs-wb-editor` so consumer
// styles stay clean.
const STYLES = `
.hebbs-wb-editor { display: flex; flex-direction: column; min-height: 320px; background: #fff;
  overflow: hidden; border-radius: 14px; position: relative; font-family: system-ui, -apple-system, sans-serif; color: #0f172a; }
.hebbs-wb-editor.hebbs-wb-fullscreen { position: fixed !important; inset: 0 !important;
  width: 100vw !important; height: 100vh !important; z-index: 1000; border-radius: 0; }
.hebbs-wb-editor .hebbs-wb-toolbar { display: flex; align-items: center; gap: .35rem; padding: .35rem .5rem;
  background: rgba(15,23,42,.92); color: #f1f5f9; border-bottom: 1px solid rgba(255,255,255,.08);
  flex-wrap: wrap; position: relative; z-index: 5; }
.hebbs-wb-editor .hebbs-wb-tools { display: inline-flex; gap: .15rem; padding: .15rem;
  background: rgba(255,255,255,.04); border-radius: 8px; }
.hebbs-wb-editor .hebbs-wb-tool { width: 32px; height: 32px; border: 0; border-radius: 6px;
  background: transparent; color: #cbd5e1; display: inline-flex; align-items: center; justify-content: center;
  cursor: pointer; transition: background .12s, color .12s; }
.hebbs-wb-editor .hebbs-wb-tool:hover { background: rgba(255,255,255,.08); color: #fff; }
.hebbs-wb-editor .hebbs-wb-tool.active { background: #6366f1; color: #fff; }
.hebbs-wb-editor .hebbs-wb-divider { width: 1px; height: 22px; background: rgba(255,255,255,.1); margin: 0 .15rem; }
.hebbs-wb-editor .hebbs-wb-color { width: 26px; height: 26px; border: 2px solid rgba(255,255,255,.15);
  border-radius: 50%; cursor: pointer; padding: 0; }
.hebbs-wb-editor .hebbs-wb-color.active { border-color: #fff; transform: scale(1.1); }
.hebbs-wb-editor .hebbs-wb-width { background: transparent; border: 0; color: #cbd5e1;
  width: 28px; height: 28px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
  border-radius: 4px; }
.hebbs-wb-editor .hebbs-wb-width.active { background: #6366f1; color: #fff; }
.hebbs-wb-editor .hebbs-wb-prompt { flex: 1 1 auto; min-width: 0; padding: .25rem .55rem; border-radius: 6px;
  background: rgba(255,255,255,.06); color: #cbd5e1; font-size: .78rem;
  max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hebbs-wb-editor .hebbs-wb-prompt.drawing::after { content: '…'; animation: hebbs-wb-pulse 1.4s ease-in-out infinite; }
@keyframes hebbs-wb-pulse { 0%,100% { opacity: 1 } 50% { opacity: .3 } }
.hebbs-wb-editor .hebbs-wb-iconbtn { width: 28px; height: 28px; border-radius: 6px;
  background: rgba(255,255,255,.06); color: #cbd5e1; border: 0;
  display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
.hebbs-wb-editor .hebbs-wb-iconbtn:hover { background: rgba(255,255,255,.12); color: #fff; }
.hebbs-wb-editor .hebbs-wb-zoom { display: inline-flex; align-items: center; gap: .25rem; }
.hebbs-wb-editor .hebbs-wb-zoom-label { font-size: .72rem; color: #94a3b8; min-width: 38px; text-align: center; }
.hebbs-wb-editor .hebbs-wb-stage { position: relative; flex: 1 1 auto; min-height: 0;
  background: radial-gradient(circle at 1px 1px, rgba(15,23,42,.07) 1px, transparent 0) 0 0 / 24px 24px, #fff;
  overflow: hidden; cursor: crosshair; touch-action: none; }
.hebbs-wb-editor .hebbs-wb-stage[data-tool="select"] { cursor: default; }
.hebbs-wb-editor .hebbs-wb-stage[data-tool="text"]   { cursor: text; }
.hebbs-wb-editor .hebbs-wb-stage[data-tool="eraser"] { cursor: cell; }
.hebbs-wb-editor .hebbs-wb-stage[data-panning="1"]   { cursor: grabbing !important; }
.hebbs-wb-editor .hebbs-wb-svg { position: absolute; inset: 0; width: 100%; height: 100%; user-select: none; }
.hebbs-wb-editor .hebbs-wb-svg .hebbs-wb-ai-elem {
  animation: hebbs-wb-appear .35s cubic-bezier(.4,0,.2,1) backwards; }
@keyframes hebbs-wb-appear {
  from { opacity: 0; transform: translateY(8px) scale(.96); }
  to   { opacity: 1; transform: none; } }
.hebbs-wb-editor .hebbs-wb-selectable { pointer-events: all; }
.hebbs-wb-editor .hebbs-wb-selected { outline: 2px dashed #6366f1; outline-offset: 2px; }
.hebbs-wb-editor .hebbs-wb-text-input { position: absolute; background: transparent;
  border: 1px dashed #6366f1; color: #1f2937; font-family: system-ui; outline: none;
  padding: 2px 4px; min-width: 40px; box-shadow: 0 0 0 1000px rgba(255,255,255,.5); }
.hebbs-wb-editor .hebbs-wb-empty { position: absolute; inset: 0; display: flex;
  align-items: center; justify-content: center; flex-direction: column; gap: .35rem;
  color: #94a3b8; font-size: .85rem; pointer-events: none; }
.hebbs-wb-editor .hebbs-wb-empty.hide { display: none; }
`;

let _stylesInjected = false;
function _injectStyles() {
  if (_stylesInjected) return;
  _stylesInjected = true;
  const el = document.createElement('style');
  el.setAttribute('data-hebbs-wb-styles', '1');
  el.textContent = STYLES;
  document.head.appendChild(el);
}

// Strip dangerous bits out of an SVG fragment before injecting. The server-
// side prompt forbids scripts/foreign objects, but Gemini can ignore that.
function _sanitizeSvgFragment(html) {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg">${html}</svg>`;
  const root = wrapper.querySelector('svg');
  if (!root) return '';
  root.querySelectorAll('script, foreignObject, iframe, object, embed, link, style')
    .forEach((n) => n.remove());
  root.querySelectorAll('*').forEach((n) => {
    for (const attr of [...n.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) n.removeAttribute(attr.name);
      if ((name === 'href' || name === 'xlink:href')
          && /^\s*javascript:/i.test(attr.value)) {
        n.removeAttribute(attr.name);
      }
    }
  });
  return root.innerHTML;
}

function _attr(el, attrs) { for (const k in attrs) el.setAttribute(k, attrs[k]); }

function _penPath(points) {
  if (!points.length) return '';
  let d = `M ${points[0][0]} ${points[0][1]}`;
  for (let i = 1; i < points.length; i += 1) d += ` L ${points[i][0]} ${points[i][1]}`;
  return d;
}

function _renderShape(sh) {
  const ns = 'http://www.w3.org/2000/svg';
  let el;
  const w = sh.strokeWidth || sh.width || 2;
  if (sh.type === 'pen') {
    el = document.createElementNS(ns, 'path');
    _attr(el, { d: _penPath(sh.points || []), stroke: sh.color, 'stroke-width': w,
      fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  } else if (sh.type === 'rect') {
    el = document.createElementNS(ns, 'rect');
    _attr(el, { x: sh.x, y: sh.y, width: sh.width || 0, height: sh.height || 0, rx: 4,
      stroke: sh.color, 'stroke-width': w, fill: 'none' });
  } else if (sh.type === 'ellipse') {
    const ww = sh.width || 0, hh = sh.height || 0;
    el = document.createElementNS(ns, 'ellipse');
    _attr(el, { cx: sh.x + ww / 2, cy: sh.y + hh / 2, rx: ww / 2, ry: hh / 2,
      stroke: sh.color, 'stroke-width': w, fill: 'none' });
  } else if (sh.type === 'line') {
    el = document.createElementNS(ns, 'line');
    _attr(el, { x1: sh.x1, y1: sh.y1, x2: sh.x2, y2: sh.y2,
      stroke: sh.color, 'stroke-width': w, 'stroke-linecap': 'round' });
  } else if (sh.type === 'arrow') {
    el = document.createElementNS(ns, 'line');
    _attr(el, { x1: sh.x1, y1: sh.y1, x2: sh.x2, y2: sh.y2,
      stroke: sh.color, 'stroke-width': w, 'stroke-linecap': 'round',
      'marker-end': 'url(#hebbs-wb-arrow)' });
  } else if (sh.type === 'text') {
    el = document.createElementNS(ns, 'text');
    _attr(el, { x: sh.x, y: sh.y, fill: sh.color, 'font-size': sh.fontSize || 18,
      'font-family': 'system-ui, sans-serif' });
    el.textContent = sh.text || '';
  }
  if (el) {
    el.setAttribute('data-shape-id', sh.id);
    el.classList.add('hebbs-wb-selectable');
  }
  return el;
}

const TOOL_ICONS = {
  select:  '<path d="M5 3l14 8-6 1-3 7L5 3z"/>',
  pen:     '<path d="M3 21l4-1L20 7l-3-3L4 17l-1 4z"/>',
  rect:    '<rect x="4" y="6" width="16" height="12" rx="1"/>',
  ellipse: '<ellipse cx="12" cy="12" rx="8" ry="6"/>',
  line:    '<path d="M5 19L19 5"/>',
  arrow:   '<path d="M5 19L19 5M19 5l-7 0M19 5l0 7"/>',
  text:    '<path d="M5 5h14M12 5v14M9 19h6"/>',
  eraser:  '<path d="M3 17l8-8 7 7-7 7H7l-4-4zM7 17h11"/>',
};
const TOOL_TITLES = {
  select: 'Select / Move (V)', pen: 'Pen (P)', rect: 'Rectangle (R)',
  ellipse: 'Ellipse (E)', line: 'Line (L)', arrow: 'Arrow (A)',
  text: 'Text (T)', eraser: 'Eraser (X)',
};

export class WhiteboardEditor {
  /**
   * @param {object} opts
   * @param {Whiteboard} opts.whiteboard - the headless data layer
   * @param {HTMLElement} opts.container - element to mount the editor into
   * @param {object} [opts.options]      - { showFullscreen: true, showClose: true, onClose: fn }
   */
  constructor({ whiteboard, container, options = {} } = {}) {
    if (!whiteboard) throw new Error('WhiteboardEditor requires a whiteboard');
    if (!container) throw new Error('WhiteboardEditor requires a container');
    _injectStyles();
    this.whiteboard = whiteboard;
    this.container = container;
    this.options = { showFullscreen: true, showClose: true, ...options };

    this.state = {
      tool: 'select', color: PALETTE[0], width: WIDTHS[1],
      viewport: { x: 0, y: 0, w: VB_W, h: VB_H },
      selectedEl: null, drawing: null, dragging: null, panning: null,
      activeTextInput: null,
    };
    this._shapeNodes = new Map();   // id → DOM node (user shapes)

    this._buildDom();
    this._wireToolbar();
    this._wireStage();
    this._subscribeWhiteboard();
    this._setTool('select');
    this._setColor(PALETTE[0]);
    this._setWidth(WIDTHS[1]);

    document.addEventListener('keydown', this._hotkey = this._hotkey.bind(this));

    // Re-render any existing whiteboard state into the editor.
    const st = this.whiteboard.getState();
    if (st.svg) this._renderAi({ svg: st.svg, version: st.version, prompt: st.prompt });
    for (const sh of st.shapes) this._renderUserShape(sh);
  }

  // ---- public API --------------------------------------------------------

  setTool(t)   { this._setTool(t); }
  setColor(c)  { this._setColor(c); }
  setWidth(w)  { this._setWidth(w); }
  zoom(action) { this._zoom(action); }
  fullscreen() { this._toggleFullscreen(); }
  close()      { this.destroy(); }

  /** Detach from DOM and from the whiteboard. */
  destroy() {
    document.removeEventListener('keydown', this._hotkey);
    this._unsubscribeWhiteboard();
    if (this.tile?.parentNode) this.tile.parentNode.removeChild(this.tile);
    this.tile = null;
  }

  // ---- DOM construction --------------------------------------------------

  _buildDom() {
    const tile = document.createElement('div');
    tile.className = 'hebbs-wb-editor';
    tile.innerHTML = `
      <div class="hebbs-wb-toolbar">
        <div class="hebbs-wb-tools" role="toolbar">
          ${Object.keys(TOOL_ICONS).map((t) => `
            <button class="hebbs-wb-tool" data-tool="${t}" title="${TOOL_TITLES[t]}">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${TOOL_ICONS[t]}</svg>
            </button>`).join('')}
        </div>
        <div class="hebbs-wb-divider"></div>
        <div class="hebbs-wb-tools" role="toolbar">
          ${PALETTE.map((c) => `<button class="hebbs-wb-color" data-color="${c}" style="background:${c}" title="Color"></button>`).join('')}
        </div>
        <div class="hebbs-wb-divider"></div>
        <div class="hebbs-wb-tools" role="toolbar">
          ${WIDTHS.map((w) => `<button class="hebbs-wb-width" data-width="${w}" title="Width ${w}">
            <svg width="22" height="22" viewBox="0 0 22 22"><circle cx="11" cy="11" r="${w + 1}" fill="currentColor"/></svg>
          </button>`).join('')}
        </div>
        <div class="hebbs-wb-prompt" data-prompt-badge>🎨 Whiteboard</div>
        <div class="hebbs-wb-zoom" role="toolbar">
          <button class="hebbs-wb-iconbtn" data-zoom="out" title="Zoom out"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M5 12h14"/></svg></button>
          <span class="hebbs-wb-zoom-label" data-zoom-label>100%</span>
          <button class="hebbs-wb-iconbtn" data-zoom="in" title="Zoom in"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg></button>
          <button class="hebbs-wb-iconbtn" data-zoom="fit" title="Fit / 100%"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 9V5h4M16 5h4v4M20 15v4h-4M8 19H4v-4"/></svg></button>
        </div>
        ${this.options.showFullscreen ? `<button class="hebbs-wb-iconbtn" data-action="fullscreen" title="Toggle fullscreen (F)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg></button>` : ''}
        ${this.options.showClose ? `<button class="hebbs-wb-iconbtn" data-action="close" title="Close whiteboard"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M6 6l12 12M6 18L18 6"/></svg></button>` : ''}
      </div>
      <div class="hebbs-wb-stage" data-tool="select">
        <svg class="hebbs-wb-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${VB_W} ${VB_H}" preserveAspectRatio="xMidYMid meet">
          <defs>
            <marker id="hebbs-wb-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/>
            </marker>
          </defs>
          <g data-layer="ai"></g>
          <g data-layer="user"></g>
          <g data-layer="overlay"></g>
        </svg>
        <div class="hebbs-wb-empty" data-empty>
          <div style="font-size: 2rem;">🎨</div>
          <div>Ask Hebbs to draw something, or pick a tool to start drawing.</div>
        </div>
      </div>`;
    this.container.appendChild(tile);
    this.tile = tile;
    this.toolbar = tile.querySelector('.hebbs-wb-toolbar');
    this.stage = tile.querySelector('.hebbs-wb-stage');
    this.svg = tile.querySelector('.hebbs-wb-svg');
    this.aiLayer = tile.querySelector('[data-layer="ai"]');
    this.userLayer = tile.querySelector('[data-layer="user"]');
    this.empty = tile.querySelector('[data-empty]');
    this.promptBadge = tile.querySelector('[data-prompt-badge]');
    this.zoomLabel = tile.querySelector('[data-zoom-label]');
  }

  // ---- toolbar & hotkeys -------------------------------------------------

  _wireToolbar() {
    this.toolbar.querySelectorAll('.hebbs-wb-tool[data-tool]').forEach((b) =>
      b.addEventListener('click', () => this._setTool(b.dataset.tool)));
    this.toolbar.querySelectorAll('.hebbs-wb-color[data-color]').forEach((b) =>
      b.addEventListener('click', () => this._setColor(b.dataset.color)));
    this.toolbar.querySelectorAll('.hebbs-wb-width[data-width]').forEach((b) =>
      b.addEventListener('click', () => this._setWidth(parseInt(b.dataset.width, 10))));
    this.toolbar.querySelectorAll('[data-zoom]').forEach((b) =>
      b.addEventListener('click', () => this._zoom(b.dataset.zoom)));
    const fs = this.toolbar.querySelector('[data-action="fullscreen"]');
    if (fs) fs.addEventListener('click', () => this._toggleFullscreen());
    const cl = this.toolbar.querySelector('[data-action="close"]');
    if (cl) cl.addEventListener('click', () => {
      if (this.options.onClose) this.options.onClose();
      else this.destroy();
    });
  }
  _hotkey(e) {
    if (/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '')) return;
    if (!this.tile?.isConnected) return;
    if (e.key === 'Escape') {
      this._deselect();
      if (this.tile.classList.contains('hebbs-wb-fullscreen')) this._toggleFullscreen();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (this.state.selectedEl) { this._deleteSelected(); e.preventDefault(); return; }
    }
    const map = { v: 'select', p: 'pen', r: 'rect', e: 'ellipse', l: 'line', a: 'arrow', t: 'text', x: 'eraser' };
    if (map[e.key]) this._setTool(map[e.key]);
    if (e.key === 'f') this._toggleFullscreen();
  }
  _setTool(tool) {
    this.state.tool = tool;
    this.stage.dataset.tool = tool;
    this.tile.querySelectorAll('.hebbs-wb-tool').forEach((b) =>
      b.classList.toggle('active', b.dataset.tool === tool));
    if (tool !== 'select') this._deselect();
  }
  _setColor(c) {
    this.state.color = c;
    this.tile.querySelectorAll('.hebbs-wb-color').forEach((b) =>
      b.classList.toggle('active', b.dataset.color === c));
  }
  _setWidth(w) {
    this.state.width = w;
    this.tile.querySelectorAll('.hebbs-wb-width').forEach((b) =>
      b.classList.toggle('active', parseInt(b.dataset.width, 10) === w));
  }
  _toggleFullscreen() { this.tile.classList.toggle('hebbs-wb-fullscreen'); }

  // ---- viewport (zoom / pan) --------------------------------------------

  _applyViewport() {
    const v = this.state.viewport;
    this.svg.setAttribute('viewBox', `${v.x} ${v.y} ${v.w} ${v.h}`);
    this.zoomLabel.textContent = Math.round((VB_W / v.w) * 100) + '%';
  }
  _zoom(action) {
    const v = this.state.viewport;
    if (action === 'fit') {
      this.state.viewport = { x: 0, y: 0, w: VB_W, h: VB_H };
    } else {
      const factor = action === 'in' ? 0.8 : 1.25;
      const cx = v.x + v.w / 2, cy = v.y + v.h / 2;
      const nw = Math.min(VB_W * 4, Math.max(VB_W * 0.1, v.w * factor));
      const nh = nw * (VB_H / VB_W);
      this.state.viewport = { x: cx - nw / 2, y: cy - nh / 2, w: nw, h: nh };
    }
    this._applyViewport();
  }
  _toSvgPoint(evt) {
    const r = this.svg.getBoundingClientRect();
    const v = this.state.viewport;
    return {
      x: v.x + ((evt.clientX - r.left) / r.width) * v.w,
      y: v.y + ((evt.clientY - r.top)  / r.height) * v.h,
    };
  }

  // ---- stage events ------------------------------------------------------

  _wireStage() {
    this.stage.addEventListener('wheel', (e) => {
      e.preventDefault();
      const v = this.state.viewport;
      const p = this._toSvgPoint(e);
      const factor = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      const nw = Math.min(VB_W * 4, Math.max(VB_W * 0.1, v.w * factor));
      const nh = nw * (VB_H / VB_W);
      this.state.viewport = {
        x: p.x - (p.x - v.x) * (nw / v.w),
        y: p.y - (p.y - v.y) * (nh / v.h),
        w: nw, h: nh,
      };
      this._applyViewport();
    }, { passive: false });

    // Two-finger pinch zoom on touch. We track active pointers in a Map and
    // switch into pinch mode whenever a 2nd finger lands — that overrides
    // any in-progress draw/drag. On pointerup we drop the finger; if one is
    // still down, the user lands back into single-touch mode without losing
    // their place.
    this._pointers = new Map(); // pointerId → {clientX, clientY}
    this._pinch = null;         // { startDist, startCenter, startViewport }

    this.stage.addEventListener('pointerdown', (e) => {
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this._pointers.size === 2) {
        // Cancel any in-progress draw/drag and capture pinch baseline.
        this._cancelInProgressInteraction();
        this._beginPinch();
        return;
      }
      if (e.button === 1 || e.button === 2) { e.preventDefault(); this._startPan(e); return; }
      const p = this._toSvgPoint(e);
      const tool = this.state.tool;
      if (tool === 'eraser') { this._erase(e); return; }
      if (tool === 'select') { this._selectAt(e); return; }
      if (tool === 'text')   { this._startTextInput(p); return; }
      this._startShape(tool, p, e);
    });
    this.stage.addEventListener('pointermove', (e) => {
      if (this._pointers.has(e.pointerId)) this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this._pinch && this._pointers.size >= 2) { this._updatePinch(); return; }
      if (this.state.panning)  { this._doPan(e); return; }
      if (this.state.drawing)  { this._continueShape(e); return; }
      if (this.state.dragging) { this._continueDrag(e); return; }
    });
    const finishPointer = (e) => {
      this._pointers.delete(e.pointerId);
      if (this._pinch && this._pointers.size < 2) {
        this._pinch = null;
        return;
      }
      if (this.state.panning)  { this._endPan(e); return; }
      if (this.state.drawing)  { this._endShape(e); return; }
      if (this.state.dragging) { this._endDrag(e); return; }
    };
    this.stage.addEventListener('pointerup', finishPointer);
    this.stage.addEventListener('pointercancel', (e) => {
      this._pointers.delete(e.pointerId);
      this._pinch = null;
      this.state.panning = this.state.drawing = this.state.dragging = null;
      this.stage.dataset.panning = '';
    });
    this.stage.addEventListener('contextmenu', (e) => e.preventDefault());
    this.stage.addEventListener('dblclick', (e) => {
      if (e.target?.tagName?.toLowerCase() === 'text') this._editTextElement(e.target);
    });
  }

  _cancelInProgressInteraction() {
    // The 2nd finger landed mid-stroke / mid-drag. Drop the in-progress
    // shape (don't broadcast it) so the user's pinch doesn't leave a stray
    // micro-stroke on the canvas.
    if (this.state.drawing) {
      try { this.state.drawing._node?.remove(); } catch (_) {}
      this.state.drawing = null;
    }
    this.state.dragging = null;
    this.state.panning = null;
    this.stage.dataset.panning = '';
  }
  _pinchPoints() {
    const pts = [...this._pointers.values()];
    return pts.slice(0, 2);
  }
  _beginPinch() {
    const [a, b] = this._pinchPoints();
    if (!a || !b) return;
    const dx = b.x - a.x, dy = b.y - a.y;
    this._pinch = {
      startDist: Math.hypot(dx, dy) || 1,
      // Centre point in client coordinates → svg coordinates baseline.
      startCenterClient: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      startCenterSvg: this._toSvgPoint({ clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 }),
      startViewport: { ...this.state.viewport },
    };
  }
  _updatePinch() {
    if (!this._pinch) return;
    const [a, b] = this._pinchPoints();
    if (!a || !b) return;
    const dx = b.x - a.x, dy = b.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;
    const ratio = dist / this._pinch.startDist;
    const sv = this._pinch.startViewport;
    const center = this._pinch.startCenterSvg;
    // Zoom the same way the wheel handler does, anchored at the pinch
    // centre so content under the user's fingers stays put. Also pan the
    // viewport by the centre's drift so two-finger swipes scroll the canvas.
    const nw = Math.min(VB_W * 4, Math.max(VB_W * 0.1, sv.w / ratio));
    const nh = nw * (VB_H / VB_W);
    const newCenterClient = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const r = this.svg.getBoundingClientRect();
    const driftX = (newCenterClient.x - this._pinch.startCenterClient.x) * (nw / r.width);
    const driftY = (newCenterClient.y - this._pinch.startCenterClient.y) * (nh / r.height);
    this.state.viewport = {
      x: center.x - (center.x - sv.x) * (nw / sv.w) - driftX,
      y: center.y - (center.y - sv.y) * (nh / sv.h) - driftY,
      w: nw, h: nh,
    };
    this._applyViewport();
  }

  _startPan(e) {
    this.state.panning = { sx: e.clientX, sy: e.clientY,
      vx: this.state.viewport.x, vy: this.state.viewport.y };
    this.stage.dataset.panning = '1';
    this.stage.setPointerCapture(e.pointerId);
  }
  _doPan(e) {
    const r = this.svg.getBoundingClientRect();
    const v = this.state.viewport;
    const dx = (e.clientX - this.state.panning.sx) * (v.w / r.width);
    const dy = (e.clientY - this.state.panning.sy) * (v.h / r.height);
    this.state.viewport.x = this.state.panning.vx - dx;
    this.state.viewport.y = this.state.panning.vy - dy;
    this._applyViewport();
  }
  _endPan(e) {
    this.state.panning = null;
    this.stage.dataset.panning = '';
    try { this.stage.releasePointerCapture(e.pointerId); } catch (_) {}
  }

  // ---- shape draw lifecycle ---------------------------------------------

  _startShape(tool, p, evt) {
    const id = 'usr-' + Math.random().toString(36).slice(2, 10);
    const base = { id, type: tool, color: this.state.color, strokeWidth: this.state.width };
    if (tool === 'pen')        Object.assign(base, { points: [[p.x, p.y]] });
    else if (tool === 'rect')  Object.assign(base, { x: p.x, y: p.y, width: 0, height: 0, _ox: p.x, _oy: p.y });
    else if (tool === 'ellipse') Object.assign(base, { x: p.x, y: p.y, width: 0, height: 0, _ox: p.x, _oy: p.y });
    else if (tool === 'line' || tool === 'arrow') Object.assign(base, { x1: p.x, y1: p.y, x2: p.x, y2: p.y });
    this.state.drawing = base;
    const node = _renderShape(base);
    this.userLayer.appendChild(node);
    base._node = node;
    this.empty.classList.add('hide');
    this.stage.setPointerCapture(evt.pointerId);
  }
  _continueShape(evt) {
    const p = this._toSvgPoint(evt);
    const sh = this.state.drawing;
    if (sh.type === 'pen') {
      sh.points.push([p.x, p.y]);
    } else if (sh.type === 'rect' || sh.type === 'ellipse') {
      sh.x = Math.min(sh._ox, p.x); sh.y = Math.min(sh._oy, p.y);
      sh.width = Math.abs(p.x - sh._ox); sh.height = Math.abs(p.y - sh._oy);
    } else if (sh.type === 'line' || sh.type === 'arrow') {
      sh.x2 = p.x; sh.y2 = p.y;
    }
    this._updateShapeNode(sh);
    // Live broadcast — peers see the stroke grow as we draw, instead of
    // popping in only on pointerup. Throttled so we don't flood the socket;
    // 80ms ≈ 12 emits/s, comfortable for a single drawing user.
    const now = Date.now();
    if (!sh._lastBroadcast || now - sh._lastBroadcast >= 80) {
      sh._lastBroadcast = now;
      try {
        // Use the data layer's broadcast path so peers' editors re-render
        // via the existing 'shape-added'/'shape-updated' subscription.
        if (this.whiteboard.shapes.has(sh.id)) {
          this.whiteboard.updateShape({ ...sh, _node: undefined });
        } else {
          this.whiteboard.addShape({ ...sh, _node: undefined });
        }
      } catch (_) { /* best-effort */ }
    }
  }
  _endShape(evt) {
    const sh = this.state.drawing;
    this.state.drawing = null;
    try { this.stage.releasePointerCapture(evt.pointerId); } catch (_) {}
    if (sh.type === 'rect' || sh.type === 'ellipse') {
      if (sh.width < 4 && sh.height < 4) { sh._node.remove(); return; }
    } else if (sh.type === 'pen') {
      if (sh.points.length < 2) { sh._node.remove(); return; }
    }
    delete sh._ox; delete sh._oy;
    this._shapeNodes.set(sh.id, sh._node);
    this.whiteboard.addShape({ ...sh, _node: undefined });
  }
  _updateShapeNode(sh) {
    if (!sh._node) return;
    const fresh = _renderShape(sh);
    sh._node.replaceWith(fresh);
    sh._node = fresh;
    if (sh.id) this._shapeNodes.set(sh.id, fresh);
  }

  // ---- text input --------------------------------------------------------

  _startTextInput(p) {
    if (this.state.activeTextInput) return;
    const r = this.svg.getBoundingClientRect();
    const v = this.state.viewport;
    const screenX = r.left + ((p.x - v.x) / v.w) * r.width;
    const screenY = r.top  + ((p.y - v.y) / v.h) * r.height;
    const stageRect = this.stage.getBoundingClientRect();
    const input = document.createElement('input');
    input.className = 'hebbs-wb-text-input';
    input.style.left = (screenX - stageRect.left) + 'px';
    input.style.top  = (screenY - stageRect.top - 12) + 'px';
    input.style.fontSize = Math.max(14, this.state.width * 6) + 'px';
    input.style.color = this.state.color;
    input.placeholder = 'Type…';
    this.stage.appendChild(input);
    this.state.activeTextInput = input;
    setTimeout(() => input.focus(), 0);
    const finalize = () => {
      const txt = input.value.trim();
      input.remove();
      this.state.activeTextInput = null;
      if (!txt) return;
      const sh = this.whiteboard.addShape({
        type: 'text', x: p.x, y: p.y, text: txt,
        fontSize: Math.max(14, this.state.width * 6),
        color: this.state.color, strokeWidth: 1,
      });
      this._renderUserShape(sh);
      this._setTool('select');
    };
    input.addEventListener('blur', finalize);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter')  { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { input.value = ''; input.blur(); }
    });
  }
  _editTextElement(textEl) {
    const r = textEl.getBoundingClientRect();
    const stageRect = this.stage.getBoundingClientRect();
    const input = document.createElement('input');
    input.className = 'hebbs-wb-text-input';
    input.style.left = (r.left - stageRect.left) + 'px';
    input.style.top  = (r.top  - stageRect.top - 4) + 'px';
    input.style.fontSize = (textEl.getAttribute('font-size') || 18) + 'px';
    input.style.color = textEl.getAttribute('fill') || '#1f2937';
    input.value = textEl.textContent || '';
    this.stage.appendChild(input);
    this.state.activeTextInput = input;
    setTimeout(() => { input.focus(); input.select(); }, 0);
    const finalize = () => {
      const txt = input.value;
      input.remove();
      this.state.activeTextInput = null;
      textEl.textContent = txt;
      const id = textEl.getAttribute('data-shape-id');
      const existing = id && this.whiteboard.shapes.get(id);
      if (existing) this.whiteboard.updateShape({ ...existing, text: txt });
    };
    input.addEventListener('blur', finalize);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter')  input.blur();
      if (e.key === 'Escape') { input.value = textEl.textContent || ''; input.blur(); }
    });
  }

  // ---- selection / drag / delete ----------------------------------------

  _selectAt(evt) {
    const target = evt.target;
    let el = target;
    while (el && el !== this.svg) {
      if (el.parentElement === this.aiLayer || el.parentElement === this.userLayer) break;
      el = el.parentElement;
    }
    if (!el || el === this.svg) { this._deselect(); return; }
    this._select(el);
    const start = this._toSvgPoint(evt);
    this.state.dragging = { el, sx: start.x, sy: start.y, ox: 0, oy: 0 };
    this.stage.setPointerCapture(evt.pointerId);
  }
  _continueDrag(evt) {
    const p = this._toSvgPoint(evt);
    const d = this.state.dragging;
    const dx = p.x - d.sx, dy = p.y - d.sy;
    d.el.setAttribute('transform', `translate(${dx} ${dy})`);
    d.ox = dx; d.oy = dy;
  }
  _endDrag(evt) {
    const d = this.state.dragging;
    this.state.dragging = null;
    try { this.stage.releasePointerCapture(evt.pointerId); } catch (_) {}
    if (!d) return;
    const id = d.el.getAttribute('data-shape-id') || '';
    const shape = id && this.whiteboard.shapes.get(id);
    if (shape && (d.ox || d.oy)) {
      const updated = this._applyTranslate(shape, d.ox, d.oy);
      this.whiteboard.updateShape(updated);
      // Replace the DOM node with a freshly-rendered, untransformed version.
      const fresh = _renderShape(updated);
      d.el.replaceWith(fresh);
      this._shapeNodes.set(updated.id, fresh);
      this._select(fresh);
    }
  }
  _applyTranslate(sh, dx, dy) {
    const next = { ...sh };
    if (sh.type === 'pen')        next.points = sh.points.map(([x, y]) => [x + dx, y + dy]);
    else if (sh.type === 'rect' || sh.type === 'ellipse') { next.x = sh.x + dx; next.y = sh.y + dy; }
    else if (sh.type === 'line' || sh.type === 'arrow')   { next.x1 = sh.x1 + dx; next.y1 = sh.y1 + dy; next.x2 = sh.x2 + dx; next.y2 = sh.y2 + dy; }
    else if (sh.type === 'text') { next.x = sh.x + dx; next.y = sh.y + dy; }
    return next;
  }
  _select(el) {
    this._deselect();
    this.state.selectedEl = el;
    el.classList?.add('hebbs-wb-selected');
  }
  _deselect() {
    if (this.state.selectedEl) this.state.selectedEl.classList?.remove('hebbs-wb-selected');
    this.state.selectedEl = null;
  }
  _deleteSelected() {
    const el = this.state.selectedEl;
    if (!el) return;
    const id = el.getAttribute('data-shape-id') || '';
    if (id && this.whiteboard.shapes.has(id)) {
      this.whiteboard.removeShape(id);
    } else {
      // AI element: just remove from DOM (no data layer state to update).
      el.remove();
    }
    this.state.selectedEl = null;
  }
  _erase(evt) {
    const t = evt.target;
    if (t === this.svg || t === this.stage) return;
    let el = t;
    while (el && el.parentElement !== this.aiLayer && el.parentElement !== this.userLayer) {
      el = el.parentElement;
    }
    if (!el) return;
    this._select(el);
    this._deleteSelected();
  }

  // ---- whiteboard event subscriptions ------------------------------------

  _subscribeWhiteboard() {
    this._handlers = {
      update:        (m) => this._renderAi(m),
      'shape-added':   (sh) => this._renderUserShape(sh),
      'shape-updated': (sh) => this._renderUserShape(sh),
      'shape-removed': (id) => this._removeUserShape(id),
    };
    for (const [ev, fn] of Object.entries(this._handlers)) this.whiteboard.on(ev, fn);
  }
  _unsubscribeWhiteboard() {
    if (!this._handlers) return;
    for (const [ev, fn] of Object.entries(this._handlers)) this.whiteboard.off(ev, fn);
  }

  _renderAi({ svg, prompt, version }) {
    let aiHtml = '';
    if (typeof svg === 'string' && svg.includes('<svg')) {
      const m = svg.match(/<svg[^>]*>([\s\S]*?)<\/svg>/i);
      aiHtml = m ? m[1] : svg;
    } else {
      aiHtml = `<text x="60" y="60" fill="#1f2937" font-size="20">${
        String(svg || '').slice(0, 200).replace(/[<>&]/g, '')
      }</text>`;
    }
    this.aiLayer.innerHTML = _sanitizeSvgFragment(aiHtml);
    let i = 0;
    Array.from(this.aiLayer.children).forEach((child) => {
      child.classList.add('hebbs-wb-ai-elem', 'hebbs-wb-selectable');
      child.style.animationDelay = (i * 60) + 'ms';
      i += 1;
    });
    this.empty.classList.add('hide');
    this.promptBadge.textContent = `🎨 ${prompt || 'Whiteboard'} · v${version || 1}`;
    this.promptBadge.classList.remove('drawing');
  }

  /** Show a "drawing…" indicator while `whiteboard.generate(...)` is in flight. */
  showDrawingIndicator(prompt) {
    this.promptBadge.textContent = `🎨 Hebbs is drawing: ${prompt || ''}`;
    this.promptBadge.classList.add('drawing');
  }

  _renderUserShape(sh) {
    if (!sh || !sh.id) return;
    // While the local user is actively drawing this shape, our own
    // _continueShape is keeping the node up to date. Skip re-rendering
    // here — the data-layer broadcast we issued is meant for peers, not
    // for our own canvas.
    if (this.state.drawing && this.state.drawing.id === sh.id) return;
    const existing = this._shapeNodes.get(sh.id);
    if (existing) existing.remove();
    const node = _renderShape(sh);
    if (!node) return;
    this.userLayer.appendChild(node);
    this._shapeNodes.set(sh.id, node);
    this.empty.classList.add('hide');
  }
  _removeUserShape(id) {
    const node = this._shapeNodes.get(id);
    if (node) node.remove();
    this._shapeNodes.delete(id);
  }
}
