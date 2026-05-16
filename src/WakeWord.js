// Wake-word detector wrapper.
//
// Phase 4B ships with a manual-trigger implementation that's perfect for
// "Ask Hebbs" buttons and PTT-style integrations. Productionizing the
// "Hey Hebbs" hotword path is a matter of plugging in a small streaming
// model — Picovoice Porcupine, Vosk, openWakeWord — into `start()`.
//
//   const ww = new WakeWord({ onWake: () => recordCommand() });
//   ww.start();   // begin listening (no-op in manual mode)
//   ww.trigger(); // call this from a button click in the meantime
//
// The detected command is the consumer's responsibility to capture
// (typically MediaRecorder for ~3s, then transcribe the buffer via the
// existing audio-chunk pipeline OR a dedicated REST/socket call).

export class WakeWord {
  constructor({ onWake, mode = 'manual' } = {}) {
    this._onWake = onWake || (() => {});
    this._mode = mode;
    this._running = false;
  }

  start() {
    if (this._running) return;
    this._running = true;
    if (this._mode !== 'manual') {
      // Hook a real wake-word engine here. e.g. Porcupine:
      //   import { PorcupineWorker } from '@picovoice/porcupine-web';
      //   this._worker = await PorcupineWorker.create(...);
      //   this._worker.onmessage = (e) => { if (e.data.detection) this._onWake(); };
      //   navigator.mediaDevices.getUserMedia({ audio: true }).then(s => this._worker.start(s));
      console.warn('[WakeWord] non-manual modes are not yet implemented; falling back to manual');
    }
  }

  stop() {
    this._running = false;
    // teardown engine here
  }

  // Pretend the wake word just fired — useful for buttons and tests.
  trigger() {
    if (!this._running) return;
    try { this._onWake(); } catch (_) {}
  }
}
