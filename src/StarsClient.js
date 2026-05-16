import { Room } from './Room.js';

/**
 * Top-level entry point for the 2Stars JS SDK.
 *
 *   import { StarsClient } from '@2stars/sdk';
 *   import { io } from 'socket.io-client';
 *   import * as mediasoupClient from 'mediasoup-client';
 *
 *   const stars = new StarsClient({
 *     url: 'https://video-api.2stars.io',           // or http://localhost:8080 in dev
 *     io, mediasoupClient,                          // peer deps, dependency-injected
 *   });
 *
 *   const { token } = await fetch('/your-server/get-token').then(r => r.json());
 *   const room = await stars.connect(token);
 *
 *   await room.publish(await navigator.mediaDevices.getUserMedia({ audio: true, video: true }));
 *   room.on('peer-joined', (p) => attach(p.stream));
 *   room.on('message', (m) => console.log(m.senderId, m.text));
 *   await room.sendMessage('hi');
 *
 * Naming note: the on-the-wire protocol still uses "hebbs-*" event names,
 * "x-hebbs-*" webhook headers, and the "Hey Hebbs" wake word. Those are
 * Tier 3 changes scheduled for a separate rebrand pass; this SDK class
 * rename is purely a developer-facing import-surface change with a
 * compatibility re-export at './HebbsClient.js' for ≥30 days.
 */
export class StarsClient {
  constructor({ url = window.location.origin, io, mediasoupClient, mediapipe } = {}) {
    if (!io) throw new Error('StarsClient requires the `io` factory from socket.io-client');
    this._url = url;
    this._io = io;
    this._mediasoupClient = mediasoupClient;
    // Optional: { SelfieSegmentation, FaceMesh, locateFile? } loaded by the
    // host page (typically via CDN script tags). When provided, enables the
    // VideoProcessor + AvatarRenderer features.
    this._mediapipe = mediapipe || null;
  }

  async connect(token, opts = {}) {
    // Region routing. Three behaviours by `opts.region`:
    //   - undefined / null   → connect to this._url (legacy / dev path)
    //   - '<region-id>'      → look up in catalog, scope socket to that region's signalingHost
    //   - 'auto'             → fetch catalog, probe all probeUrls in parallel, pick lowest RTT
    let url = this._url;
    let chosen = null;
    if (opts.region) {
      const catalog = await StarsClient.discoverRegions(this._url);
      if (opts.region === 'auto') {
        chosen = await StarsClient.pickFastestRegion(catalog.regions);
      } else {
        chosen = catalog.regions.find((r) => r.id === opts.region);
        if (!chosen) throw new Error(`unknown region: ${opts.region}`);
      }
      url = StarsClient._signalingUrl(chosen);
    }
    const socket = this._io(url, {
      auth: { token },
      transports: ['websocket'],
    });
    const room = new Room({
      socket,
      mediasoupClient: this._mediasoupClient,
      mediapipe: this._mediapipe,
    });
    room.region = chosen;
    await room._connect(token);
    return room;
  }

  /**
   * Fetch the region catalog from a discovery URL. Static so callers
   * can show region pickers / latency overlays without instantiating
   * a full StarsClient.
   */
  static async discoverRegions(discoveryUrl) {
    // Public path: /video/v3/regions — the api.2stars.io edge
    // rewrites this to internal /api/v1/regions. For local dev /
    // self-hosted, point discoveryUrl at a host that serves the
    // regions catalog at /video/v3/regions (or run Caddy locally
    // with the same rewrite).
    const res = await fetch(discoveryUrl.replace(/\/$/, '') + '/video/v3/regions');
    if (!res.ok) throw new Error(`discover-regions: HTTP ${res.status}`);
    return res.json();
  }

  /**
   * Probe each region's `probeUrl` in parallel, return the fastest
   * (lowest RTT) responder. Falls back to the first region if none
   * respond inside the 3s budget.
   */
  static async pickFastestRegion(regions) {
    if (!Array.isArray(regions) || regions.length === 0) {
      throw new Error('pickFastestRegion: empty region list');
    }
    const probes = regions.map((r) => {
      const t0 = performance.now();
      // Some catalogs hardcode `https://` in probeUrl; fall back to
      // the signalingHost scheme of the first request if that fails.
      return Promise.race([
        fetch(r.probeUrl, { method: 'GET' }).then(() => ({ r, rtt: performance.now() - t0 })),
        new Promise((res) => setTimeout(() => res(null), 3000)),
      ]).catch(() => null);
    });
    const results = (await Promise.all(probes)).filter(Boolean);
    if (results.length === 0) return regions[0];
    results.sort((a, b) => a.rtt - b.rtt);
    return results[0].r;
  }

  static _signalingUrl(region) {
    // signalingHost is "host" or "host:port" (no scheme). For local dev
    // we serve over plain http; production catalog entries may need
    // https. Pick by port — anything under 1024 or non-numeric port
    // implies production TLS.
    const host = region.signalingHost;
    const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
    return (isLocal ? 'http://' : 'https://') + host;
  }
}

export { Room } from './Room.js';
export { Peer } from './Peer.js';
export { Message } from './Message.js';
export { Whiteboard } from './Whiteboard.js';
export { WhiteboardEditor } from './WhiteboardEditor.js';
export { Transcription } from './Transcription.js';
export { AIParticipant } from './AIParticipant.js';
export { findWakeCommand, isHebbsLike, isBareWakeUtterance, editDistance } from './WakeWordMatcher.js';
export { WakeWord } from './WakeWord.js';
