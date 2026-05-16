// Lightweight wrapper around a remote participant.
// `stream` and `screenStream` are MediaStream references that aggregate
// the peer's audio/video and screen-share tracks respectively. Both
// references are STABLE for the lifetime of the Peer object — tracks
// come and go from them, but the reference itself never changes. Bind
// the stream to a `<video srcObject>` once and the browser observes
// track add/remove on its own.
//
// React's <VideoTile peer={p} kind="screen"> can therefore render
// `peer.screenStream` directly and let the browser handle empty/non-
// empty transitions instead of polling for a screenStream-changed
// event.
export class Peer {
  constructor({ participantId, displayName }) {
    this.participantId = participantId;
    this.displayName = displayName || participantId;
    this.stream = new MediaStream();
    // Always present — empty until a 'screen' track arrives.
    this.screenStream = new MediaStream();
    // Whether this peer currently has their camera / microphone
    // enabled. Default to true so consumers don't flash an avatar on
    // first render before the first state broadcast lands. Updated by
    // Room when it receives `participant-state-changed` from the
    // server, and re-broadcast by every peer on `peer-joined` so this
    // converges quickly.
    this.videoEnabled = true;
    this.audioEnabled = true;
  }

  /** True if this peer is currently sharing a screen. */
  isSharingScreen() {
    return this.screenStream.getTracks().length > 0;
  }

  addTrack(track, mediaType = 'camera') {
    if (mediaType === 'screen') {
      this.screenStream.addTrack(track);
    } else {
      this.stream.addTrack(track);
    }
  }

  removeTracks(mediaType = 'all') {
    if (mediaType === 'all' || mediaType === 'camera') {
      for (const t of this.stream.getTracks()) {
        try { t.stop(); } catch (_) {}
        this.stream.removeTrack(t);
      }
    }
    if (mediaType === 'all' || mediaType === 'screen') {
      for (const t of this.screenStream.getTracks()) {
        try { t.stop(); } catch (_) {}
        this.screenStream.removeTrack(t);
      }
      // Note: we DO NOT null out `this.screenStream` anymore. Old
      // callers that did `if (peer.screenStream)` truthiness checks
      // should switch to `peer.isSharingScreen()` or
      // `peer.screenStream.getTracks().length > 0`. Nulling out broke
      // React-style binding where the same MediaStream is held by a
      // <video srcObject> across share/unshare cycles.
    }
  }
}
