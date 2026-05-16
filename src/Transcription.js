// Phase 4 — Live transcription helper.
//
// Wraps the mic-capture loop that the demo used to inline. Captures the
// local audio track via AudioWorklet, runs voice-activity-detection (VAD)
// endpointing — accumulating samples while voiced, emitting a chunk when
// silence ends the utterance — encodes each utterance as 16 kHz mono WAV,
// and ships it to the server via `audio-chunk` socket events.
//
//   const tx = room.transcription;
//   tx.on('transcript',  (e) => console.log(e.displayName, e.text));
//   tx.on('translation', (e) => console.log('->', e.targetLang, e.text));
//   await tx.start({ language: 'auto' });
//   // ... later ...
//   tx.stop();
//
// Why VAD endpointing matters:
//   - Fixed-time chunks split utterances mid-word ("el", "I'm standing in")
//   - Silent tails on partial chunks make Gemini hallucinate continuations
//     ("Hey Hebbs / so lonely and I want to see")
//   - Wake-word commands get cut across chunk boundaries
// Endpointing fixes all three because each emitted chunk contains exactly
// one utterance — no leading silence, no trailing silence, no mid-word cuts.

class Emitter {
  constructor() { this._listeners = new Map(); }
  on(event, fn) { (this._listeners.get(event) || this._listeners.set(event, new Set()).get(event)).add(fn); return this; }
  off(event, fn) { this._listeners.get(event)?.delete(fn); }
  emit(event, ...args) { this._listeners.get(event)?.forEach((fn) => { try { fn(...args); } catch (_) {} }); }
}

const SAMPLE_RATE_HINT = 16000;
const SILENCE_RMS = 0.018;          // RMS below this is silence
const END_SILENCE_MS = 600;         // 600ms of silence ends an utterance
const LOOKBACK_MS = 200;            // capture this much audio BEFORE speech onset
const MIN_UTTERANCE_MS = 250;       // drop sub-250ms chunks (almost always noise)
const MAX_UTTERANCE_MS = 12000;     // hard cap — long monologues split here

const WORKLET_SRC = `
class VadCapture extends AudioWorkletProcessor {
  constructor(opts) {
    super();
    const o = opts.processorOptions || {};
    this._sampleRate = o.sampleRate;
    this._silenceThresh = o.silenceThresh;
    const lookbackSamples = Math.round(this._sampleRate * o.lookbackMs / 1000);
    this._lookback = new Float32Array(lookbackSamples);
    this._lookbackPos = 0;
    this._lookbackFilled = 0;
    this._silenceFramesMax = Math.round(this._sampleRate * o.endSilenceMs / 1000 / 128);
    this._minSamples = Math.round(this._sampleRate * o.minUtteranceMs / 1000);
    this._maxSamples = Math.round(this._sampleRate * o.maxUtteranceMs / 1000);
    this._buffer = [];
    this._bufferSize = 0;
    this._inSpeech = false;
    this._silenceFrames = 0;
  }
  _ringPush(frame) {
    const lb = this._lookback;
    const n = lb.length;
    if (frame.length >= n) {
      lb.set(frame.subarray(frame.length - n));
      this._lookbackPos = 0;
      this._lookbackFilled = n;
      return;
    }
    for (let i = 0; i < frame.length; i += 1) {
      lb[this._lookbackPos] = frame[i];
      this._lookbackPos = (this._lookbackPos + 1) % n;
    }
    this._lookbackFilled = Math.min(n, this._lookbackFilled + frame.length);
  }
  _drainLookback() {
    const lb = this._lookback;
    const n = this._lookbackFilled;
    const out = new Float32Array(n);
    if (n < lb.length) {
      out.set(lb.subarray(0, n));
    } else {
      const head = lb.length - this._lookbackPos;
      out.set(lb.subarray(this._lookbackPos), 0);
      out.set(lb.subarray(0, this._lookbackPos), head);
    }
    return out;
  }
  _emit() {
    if (this._bufferSize >= this._minSamples) {
      const out = new Float32Array(this._bufferSize);
      let off = 0;
      for (const c of this._buffer) { out.set(c, off); off += c.length; }
      this.port.postMessage(out, [out.buffer]);
    }
    this._buffer = [];
    this._bufferSize = 0;
    this._inSpeech = false;
    this._silenceFrames = 0;
    this._lookback.fill(0);
    this._lookbackPos = 0;
    this._lookbackFilled = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || ch.length === 0) return true;
    let sumSq = 0;
    for (let i = 0; i < ch.length; i += 1) sumSq += ch[i] * ch[i];
    const rms = Math.sqrt(sumSq / ch.length);
    const isVoiced = rms >= this._silenceThresh;
    if (this._inSpeech) {
      this._buffer.push(new Float32Array(ch));
      this._bufferSize += ch.length;
      if (isVoiced) {
        this._silenceFrames = 0;
      } else {
        this._silenceFrames += 1;
        if (this._silenceFrames >= this._silenceFramesMax) {
          this._emit();
          return true;
        }
      }
      if (this._bufferSize >= this._maxSamples) this._emit();
    } else {
      this._ringPush(ch);
      if (isVoiced) {
        const seed = this._drainLookback();
        this._buffer = [seed, new Float32Array(ch)];
        this._bufferSize = seed.length + ch.length;
        this._inSpeech = true;
        this._silenceFrames = 0;
      }
    }
    return true;
  }
}
registerProcessor('hebbs-pcm-capture', VadCapture);
`;

function _encodeWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (off, str) => { for (let i = 0; i < str.length; i += 1) view.setUint8(off + i, str.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let off = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return buffer;
}

function _bufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export class Transcription extends Emitter {
  /**
   * @param {object} opts
   * @param {object} opts.socket - room's socket.io client
   * @param {() => MediaStream} opts.getLocalStream - function returning the
   *   current local MediaStream (so we always pick up post-recovery audio
   *   tracks)
   */
  constructor({ socket, getLocalStream }) {
    super();
    if (!socket) throw new Error('Transcription requires a socket');
    if (typeof getLocalStream !== 'function') throw new Error('Transcription requires getLocalStream()');
    this._socket = socket;
    this._getLocalStream = getLocalStream;
    this._ctx = null;
    this._node = null;
    this._source = null;
    this._running = false;
    // Forward server transcripts as our own typed events.
    this._onTranscript  = (msg) => this.emit('transcript', msg);
    this._onTranslation = (msg) => this.emit('translation', msg);
    this._socket.on('transcription', this._onTranscript);
    this._socket.on('translation',   this._onTranslation);
  }

  get isRunning() { return this._running; }

  /**
   * Start transcription. Opens the AudioContext, registers the worklet, and
   * begins shipping VAD-endpointed audio chunks to the server.
   *
   * @param {object} [opts]
   * @param {string} [opts.language='auto'] - BCP-47 hint for the STT
   *   ('en', 'he', 'auto', etc.)
   */
  async start({ language = 'auto' } = {}) {
    if (this._running) return;
    const stream = this._getLocalStream();
    if (!stream) throw new Error('no local stream — call room.publish() first');
    const audioTrack = stream.getAudioTracks()[0];
    if (!audioTrack) throw new Error('local stream has no audio track');

    // Tell the server to listen for our chunks (idempotent server-side).
    await new Promise((res, rej) => {
      this._socket.emit('enable-transcription', { language }, (ack) => {
        if (ack?.ok) res();
        else rej(new Error(ack?.error || 'enable-transcription failed'));
      });
    });

    this._ctx = new (window.AudioContext || window.webkitAudioContext)({
      sampleRate: SAMPLE_RATE_HINT,
    });
    const blob = new Blob([WORKLET_SRC], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    await this._ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);

    this._source = this._ctx.createMediaStreamSource(new MediaStream([audioTrack]));
    const actualRate = this._ctx.sampleRate;
    this._node = new AudioWorkletNode(this._ctx, 'hebbs-pcm-capture', {
      processorOptions: {
        sampleRate: actualRate,
        silenceThresh: SILENCE_RMS,
        endSilenceMs: END_SILENCE_MS,
        lookbackMs: LOOKBACK_MS,
        minUtteranceMs: MIN_UTTERANCE_MS,
        maxUtteranceMs: MAX_UTTERANCE_MS,
      },
    });
    this._node.port.onmessage = (e) => {
      try {
        const samples = e.data;
        const wav = _encodeWav(samples, actualRate);
        const b64 = _bufferToBase64(wav);
        this._socket.emit('audio-chunk', { audio: b64, mimeType: 'audio/wav' });
      } catch (err) {
        this.emit('error', err);
      }
    };
    this._source.connect(this._node);
    this._running = true;
    this.emit('started');
  }

  /** Tear down audio capture and tell the server to stop expecting chunks. */
  stop() {
    if (!this._running) return;
    this._running = false;
    try { this._source?.disconnect(); } catch (_) {}
    try { this._node?.disconnect(); } catch (_) {}
    try { this._ctx?.close(); } catch (_) {}
    this._source = null; this._node = null; this._ctx = null;
    try { this._socket.emit('disable-transcription', {}); } catch (_) {}
    this.emit('stopped');
  }

  /** Detach forwarders. Called by Room#disconnect. */
  destroy() {
    this.stop();
    try { this._socket.off('transcription', this._onTranscript); } catch (_) {}
    try { this._socket.off('translation',   this._onTranslation); } catch (_) {}
    this._listeners.clear();
  }
}
