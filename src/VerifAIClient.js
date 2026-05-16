// VerifAI Web SDK — zero-knowledge device trust for browsers.
//
// Mirrors the Android SDK's public API: init / register / verify /
// getTrustScore / listDevices / removeDevice. Calls the platform's
// per-product surface at https://api.2stars.io/verifai/v1/*. Same
// `hbs_live_…` API key that authenticates against /video/v1/* works here.
//
// The browser doesn't have Play Integrity, so we trade that signal for
// a slightly different mix:
//
//   HARD signals (must match):
//     - canvasHash       — 2D canvas rendering quirks (per-GPU/driver)
//     - webglHash        — WebGL renderer + GLSL output
//     - userAgentHash    — UA string + brand list
//     - screenHash       — resolution + colour depth + pixel ratio
//
//   SOFT signals (may drift):
//     - localeHash       — language + timezone
//     - audioHash        — AudioContext fingerprint
//     - hardwareHash     — CPU cores + memory
//     - fontsHash        — coarse list of detected fonts
//
//   IGNORE (forensics only):
//     - referrerHash, batteryHash, connectionHash
//
// All raw values are hashed with a per-device salt stored in
// localStorage (zero-knowledge). The server only ever sees opaque
// SHA-256 hashes, never actual canvas pixels or WebGL renderer strings.
//
// USAGE
// -----
//   import { VerifAIClient } from '@twostars/sdk/VerifAIClient';
//
//   const verifai = new VerifAIClient({
//     apiKey: 'hbs_live_xxx',
//     // or: token: '...'  if you mint a participant-style token from your backend
//   });
//   await verifai.register('user@example.com');     // first login
//
//   const result = await verifai.verify('user@example.com');
//   switch (result.status) {
//     case 'TRUSTED':          /* allow */ break;
//     case 'NEW_DEVICE':       /* show approval UI */ break;
//     case 'REJECTED':         /* block */ break;
//     case 'FEATURE_DISABLED': /* admin disabled VerifAI */ break;
//     default:                 /* network or unexpected */ break;
//   }

const SDK_VERSION = '3.0.0';
// Public base URL — matches the platform's per-product routing convention
// (https://api.2stars.io/<product>/v1/...). Override via Options.baseUrl
// for local dev (e.g. http://localhost:8080/api/v1/verifai while the
// 2stars docker stack still serves on /api/v1/*) or staging.
const DEFAULT_BASE_URL = 'https://api.2stars.io/verifai/v1';
const SALT_STORAGE_KEY = 'twostars-verifai-salt';
const DEVICE_ID_STORAGE_KEY = 'twostars-verifai-device-id';

export class VerifAIClient {
  /**
   * @param {object} options
   * @param {string} options.apiKey  — your `hbs_live_…` key
   * @param {string} [options.baseUrl] — override (e.g. for staging or self-hosted)
   * @param {number} [options.timeoutMs=15000]
   */
  constructor(options = {}) {
    if (!options.apiKey) throw new Error('VerifAIClient: apiKey required');
    if (
      !options.apiKey.startsWith('hbs_live_') &&
      !options.apiKey.startsWith('hbs_test_') &&
      !options.apiKey.startsWith('vf_live_') &&
      !options.apiKey.startsWith('vf_test_')
    ) {
      throw new Error('VerifAIClient: apiKey must start with hbs_live_, hbs_test_, vf_live_, or vf_test_');
    }
    this.apiKey    = options.apiKey;
    this.baseUrl   = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
    this.timeoutMs = options.timeoutMs || 15000;

    // Salt is generated once per browser profile and stored forever.
    // It scopes hashes so the same device looks different to two
    // different VerifAI deployments — preserves zero-knowledge across
    // tenants.
    this._salt = this._loadOrCreate(SALT_STORAGE_KEY, () => _randomHex(32));
  }

  // ─── Public API ─────────────────────────────────────────────────

  /** First login. Captures and uploads the device profile. */
  async register(userId) {
    if (!userId) throw new Error('register: userId required');
    const collected = await this._collect();
    const body = {
      userId,
      deviceIdHash: await this._deviceIdHash(),
      signalHashes: collected.hashes,
      deviceType:   'web',
      deviceModel:  collected.userAgent.brand || '',
      deviceBrand:  collected.userAgent.platform || '',
    };
    try {
      const resp = await this._post('/registerDevice', body);
      // Cache the deviceId locally so subsequent verify calls match by it.
      if (resp?.deviceId) {
        try { localStorage.setItem(DEVICE_ID_STORAGE_KEY, resp.deviceId); } catch (_) {}
      }
      return { success: true, deviceId: resp.deviceId, masterHash: resp.masterHash };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  /** Subsequent logins. Returns the trust verdict. */
  async verify(userId) {
    if (!userId) throw new Error('verify: userId required');
    const collected = await this._collect();
    const body = {
      userId,
      deviceIdHash: await this._deviceIdHash(),
      signalHashes: collected.hashes,
      deviceType:   'web',
      deviceModel:  collected.userAgent.brand || '',
      deviceBrand:  collected.userAgent.platform || '',
    };
    try {
      const resp = await this._post('/verifyDevice', body);
      return {
        status:     resp.status || 'ERROR',
        sessionId:  resp.sessionId || null,
        deviceId:   resp.deviceId,
        trustLevel: resp.trustLevel || 'BASELINE',
        trustScore: resp.trustScore || 0,
        loginCount: resp.loginCount,
        reason:     resp.reason,
        drift:      resp.drift,
      };
    } catch (err) {
      if (err.code === 'feature_disabled') {
        return { status: 'FEATURE_DISABLED', error: err.message };
      }
      return { status: 'ERROR', error: err.message };
    }
  }

  /** Trust score / login count / age in days for the current device. */
  async getTrustScore(userId) {
    const deviceId = await this._deviceIdHash();
    const url = `/getTrustScore?userId=${encodeURIComponent(userId)}&deviceId=${encodeURIComponent(deviceId)}&type=web`;
    try {
      const r = await this._get(url);
      return {
        level:      r.trustLevel || 'BASELINE',
        score:      r.score ?? r.trustScore ?? 0,
        loginCount: r.loginCount || 0,
        ageInDays:  r.ageInDays || 0,
      };
    } catch (err) {
      return { level: 'BASELINE', score: 0, loginCount: 0, ageInDays: 0, error: err.message };
    }
  }

  /** All trusted devices for this user (across web / android / iOS). */
  async listDevices(userId) {
    try {
      const r = await this._get(`/listDevices?userId=${encodeURIComponent(userId)}`);
      return r.devices || [];
    } catch (err) {
      return [];
    }
  }

  /** Remove a trusted device. */
  async removeDevice(deviceId, type = 'web') {
    try {
      const r = await this._delete(`/deleteDevice?deviceId=${encodeURIComponent(deviceId)}&type=${encodeURIComponent(type)}`);
      return !!r.success;
    } catch (err) {
      return false;
    }
  }

  /** Approve a pending session (for the "primary device" approval flow). */
  async approveDevice(sessionId) {
    try {
      const r = await this._post('/approveDevice', { sessionId });
      return !!r.success;
    } catch (_) { return false; }
  }
  async rejectDevice(sessionId, reason = 'rejected_by_user') {
    try {
      const r = await this._post('/rejectDevice', { sessionId, reason });
      return !!r.success;
    } catch (_) { return false; }
  }

  // ─── Signal collection ─────────────────────────────────────────

  async _collect() {
    const ua = _parseUA();
    const screen = _screenInfo();
    const locale = { tz: Intl.DateTimeFormat().resolvedOptions().timeZone || '', lang: navigator.language || '' };
    const hardware = {
      cores:    String(navigator.hardwareConcurrency || ''),
      memoryGB: String(navigator.deviceMemory || ''),
    };
    const canvasHash  = await _hash(this._salt, await _canvasFingerprint());
    const webglHash   = await _hash(this._salt, _webglFingerprint());
    const audioHash   = await _hash(this._salt, await _audioFingerprint());
    const fontsHash   = await _hash(this._salt, _detectedFonts().join(','));

    const hashes = {
      canvasHash,
      webglHash,
      userAgentHash: await _hash(this._salt, navigator.userAgent || '', ua.brand, ua.platform),
      screenHash:    await _hash(this._salt, String(screen.w), String(screen.h), String(screen.depth), String(screen.dpr)),
      localeHash:    await _hash(this._salt, locale.tz, locale.lang),
      audioHash,
      hardwareHash:  await _hash(this._salt, hardware.cores, hardware.memoryGB),
      fontsHash,
      // Forensic-only signals — not used for matching, just stored.
      referrerHash:   await _hash(this._salt, document.referrer || ''),
      batteryHash:    await _hash(this._salt, await _batteryInfo()),
      connectionHash: await _hash(this._salt, _connectionInfo()),
    };

    return { hashes, userAgent: ua };
  }

  async _deviceIdHash() {
    // Stable per-browser-profile id. Once derived, cache it forever.
    let cached = null;
    try { cached = localStorage.getItem(DEVICE_ID_STORAGE_KEY); } catch (_) {}
    if (cached) return cached;

    // Mix: salt + UA + hardware quirks + canvas. None individually unique
    // enough, but together effectively per-browser-profile stable.
    const ua = _parseUA();
    const screen = _screenInfo();
    const id = await _hash(
      this._salt,
      navigator.userAgent || '',
      ua.brand, ua.platform,
      String(screen.w), String(screen.h),
      String(navigator.hardwareConcurrency || ''),
      await _canvasFingerprint(),
    );
    try { localStorage.setItem(DEVICE_ID_STORAGE_KEY, id); } catch (_) {}
    return id;
  }

  // ─── HTTP helpers ──────────────────────────────────────────────

  _headers() {
    return {
      'Content-Type': 'application/json',
      'Accept':       'application/json',
      'Authorization': `Bearer ${this.apiKey}`,
      'X-VerifAI-Sdk': `web/${SDK_VERSION}`,
    };
  }
  _withTimeout(ms) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    return { signal: ac.signal, cancel: () => clearTimeout(t) };
  }
  async _request(path, init) {
    const { signal, cancel } = this._withTimeout(this.timeoutMs);
    let resp;
    try { resp = await fetch(this.baseUrl + path, { ...init, signal, headers: this._headers() }); }
    finally { cancel(); }
    const text = await resp.text();
    let data; try { data = text ? JSON.parse(text) : {}; } catch (_) { data = {}; }
    if (!resp.ok) {
      const code = data?.error?.code || data?.code;
      const msg  = data?.error?.message || data?.message || `HTTP ${resp.status}`;
      const err = new Error(msg); err.code = code; err.status = resp.status; throw err;
    }
    return data;
  }
  _get(path)            { return this._request(path, { method: 'GET' }); }
  _delete(path)         { return this._request(path, { method: 'DELETE' }); }
  _post(path, body)     { return this._request(path, { method: 'POST', body: JSON.stringify(body || {}) }); }

  // ─── localStorage helpers ──────────────────────────────────────

  _loadOrCreate(key, factory) {
    try {
      const v = localStorage.getItem(key);
      if (v) return v;
      const fresh = factory();
      try { localStorage.setItem(key, fresh); } catch (_) {}
      return fresh;
    } catch (_) {
      // localStorage disabled (private mode, embedded contexts) —
      // fall back to an in-memory salt that lives for this session
      // only. Trust scoring will treat this as a new device every time;
      // that's the safest default.
      return factory();
    }
  }
}

// ───────────────────────────────────────────────────────────────────
// Internal helpers — kept module-private so callers can't accidentally
// invoke them with a wrong salt.
// ───────────────────────────────────────────────────────────────────

function _parseUA() {
  // Use UA Client Hints if available — modern Chromium browsers expose
  // a structured brand list that survives UA-reduction policies.
  const uad = navigator.userAgentData;
  const brand = uad?.brands?.find((b) => !/Not.A.Brand/i.test(b.brand))?.brand || '';
  const platform = uad?.platform || (navigator.platform || '');
  return { brand, platform };
}

function _screenInfo() {
  return {
    w:     screen.width,
    h:     screen.height,
    depth: screen.colorDepth,
    dpr:   window.devicePixelRatio || 1,
  };
}

async function _canvasFingerprint() {
  try {
    const c = document.createElement('canvas');
    c.width = 280; c.height = 60;
    const ctx = c.getContext('2d');
    if (!ctx) return '';
    ctx.textBaseline = 'top';
    ctx.font = "14px 'Arial'";
    ctx.fillStyle = '#f60';
    ctx.fillRect(125, 1, 62, 20);
    ctx.fillStyle = '#069';
    ctx.fillText('verifai-fp@2stars 0123', 2, 15);
    ctx.fillStyle = 'rgba(102, 204, 0, 0.7)';
    ctx.fillText('verifai-fp@2stars 0123', 4, 17);
    return c.toDataURL();
  } catch (_) { return ''; }
}

function _webglFingerprint() {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
    if (!gl) return '';
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    const vendor   = dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)   : gl.getParameter(gl.VENDOR);
    return `${vendor}|${renderer}|${gl.getParameter(gl.VERSION)}|${gl.getParameter(gl.SHADING_LANGUAGE_VERSION)}`;
  } catch (_) { return ''; }
}

async function _audioFingerprint() {
  // Audio fingerprint via OfflineAudioContext — tiny floating-point
  // differences in the rendered buffer correlate with audio stack.
  try {
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Ctx) return '';
    const ctx = new Ctx(1, 5000, 44100);
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = 10000;
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -50;
    compressor.knee.value = 40;
    osc.connect(compressor);
    compressor.connect(ctx.destination);
    osc.start();
    const buffer = await ctx.startRendering();
    const data = buffer.getChannelData(0);
    // Sum a window of samples — stable across reloads, varies by audio stack.
    let sum = 0;
    for (let i = 4500; i < 5000; i++) sum += Math.abs(data[i] || 0);
    return sum.toFixed(8);
  } catch (_) { return ''; }
}

function _detectedFonts() {
  // Coarse font detection — render a probe string in a known fallback
  // font, then in candidates; if width changes, the candidate exists.
  // We sample a small list to keep this fast.
  const CANDIDATES = ['Arial', 'Times New Roman', 'Courier New', 'Verdana', 'Georgia',
                      'Comic Sans MS', 'Impact', 'Tahoma', 'Trebuchet MS', 'Helvetica',
                      'Inter', 'Segoe UI', 'Menlo', 'Monaco', 'Consolas'];
  try {
    const test = 'mmmmmmmmmmlli';
    const baseFonts = ['monospace', 'sans-serif', 'serif'];
    const span = document.createElement('span');
    span.style.cssText = 'position:absolute;left:-9999px;top:-9999px;font-size:72px;visibility:hidden;';
    span.textContent = test;
    document.body.appendChild(span);
    const baseW = {}, baseH = {};
    for (const b of baseFonts) {
      span.style.fontFamily = b;
      baseW[b] = span.offsetWidth; baseH[b] = span.offsetHeight;
    }
    const detected = [];
    for (const f of CANDIDATES) {
      let exists = false;
      for (const b of baseFonts) {
        span.style.fontFamily = `'${f}',${b}`;
        if (span.offsetWidth !== baseW[b] || span.offsetHeight !== baseH[b]) { exists = true; break; }
      }
      if (exists) detected.push(f);
    }
    document.body.removeChild(span);
    return detected.sort();
  } catch (_) { return []; }
}

async function _batteryInfo() {
  try {
    if (!navigator.getBattery) return '';
    const b = await navigator.getBattery();
    return `${b.level}|${b.charging}`;
  } catch (_) { return ''; }
}
function _connectionInfo() {
  const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  return c ? `${c.effectiveType || ''}|${c.downlink || ''}` : '';
}

async function _hash(salt, ...inputs) {
  const combined = [salt, ...inputs.map((i) => i == null ? '' : String(i))].join('|');
  const buf = new TextEncoder().encode(combined);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function _randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default VerifAIClient;
