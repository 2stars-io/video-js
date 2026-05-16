// Phase 4C — client-side animated avatar.
//
// Renders a stylized 2D cartoon avatar to a canvas, driven by:
//   - MediaPipe FaceMesh landmarks (head yaw/pitch, mouth open, blink)
//     when `mediapipe.FaceMesh` is provided.
//   - Audio analyser amplitude for mouth-open as a fallback (or as a
//     supplement when face tracking lapses for a frame).
//
// Output is a MediaStream from canvas.captureStream(30) plus the original
// audio track from sourceStream, ready to replaceTrack() into senders/
// producers. The audio is passed through unmodified so the user is still
// heard while their video is replaced by the avatar.

const CANVAS_W = 1280;
const CANVAS_H = 720;

export class AvatarRenderer {
  constructor({ sourceStream, avatarData, mediapipe } = {}) {
    if (!sourceStream) throw new Error('AvatarRenderer requires sourceStream');
    this._source = sourceStream;
    this._avatar = avatarData || {
      style: 'cartoon',
      skinTone: '#fcd9c5', hairColor: '#5a3825',
      accentColor: '#6366f1', eyeColor: '#1f2937',
      hairStyle: 'medium', accessories: { glasses: false, beard: false, formal: false },
    };
    this._mp = mediapipe || null;
    this._running = false;

    this._video = document.createElement('video');
    this._video.autoplay = true;
    this._video.playsInline = true;
    this._video.muted = true;
    this._video.srcObject = sourceStream;
    // Keep the helper <video> ON-SCREEN with non-zero opacity. Off-screen
    // (left:-9999px) or opacity:0 elements get skipped by Chrome's paint
    // pipeline, which makes the OS think no one's consuming the camera —
    // and Windows fires the USB-disconnect chime. 2×2 px at opacity 0.01
    // is invisible but counts as an active consumer.
    this._video.style.cssText = [
      'position:fixed', 'left:0', 'bottom:0', 'width:2px', 'height:2px',
      'opacity:0.01', 'pointer-events:none', 'z-index:0',
    ].join(';') + ';';
    document.body.appendChild(this._video);

    this._canvas = document.createElement('canvas');
    this._canvas.width = CANVAS_W;
    this._canvas.height = CANVAS_H;
    this._ctx = this._canvas.getContext('2d');

    this._face = null;
    this._latestLandmarks = null;
    this._smoothPose = { yaw: 0, pitch: 0, mouthOpen: 0, blink: 0 };
  }

  async start() {
    if (this._running) return this.outputStream();
    this._running = true;

    // Force playback so the off-screen video produces frames + keeps the
    // camera alive (see equivalent comment in VideoProcessor).
    try { await this._video.play(); } catch (_) {}

    // Wait for at least one frame to be decoded so the camera capture is
    // unambiguously backed by a live consumer before our caller replaces
    // tracks on the peer connections.
    await new Promise((resolve) => {
      const onReady = () => {
        if (this._video.videoWidth) {
          if (typeof this._video.requestVideoFrameCallback === 'function') {
            this._video.requestVideoFrameCallback(() => resolve());
          } else {
            requestAnimationFrame(() => requestAnimationFrame(resolve));
          }
        } else {
          requestAnimationFrame(onReady);
        }
      };
      onReady();
    });

    // Audio analyser for fallback lip sync.
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this._audioCtx = new Ctx();
      this._analyser = this._audioCtx.createAnalyser();
      this._analyser.fftSize = 256;
      this._audioBuf = new Uint8Array(this._analyser.frequencyBinCount);
      const audioSrc = this._audioCtx.createMediaStreamSource(this._source);
      audioSrc.connect(this._analyser);
    } catch (err) {
      console.warn('[AvatarRenderer] audio analyser failed:', err.message);
    }

    if (this._mp?.FaceMesh) {
      try {
        this._face = new this._mp.FaceMesh({
          locateFile: this._mp.locateFile
            || ((f) => `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/${f}`),
        });
        this._face.setOptions({
          maxNumFaces: 1, refineLandmarks: true,
          minDetectionConfidence: 0.5, minTrackingConfidence: 0.5,
        });
        this._face.onResults((r) => { this._latestLandmarks = r.multiFaceLandmarks?.[0] || null; });
      } catch (err) {
        console.warn('[AvatarRenderer] FaceMesh init failed:', err.message);
        this._face = null;
      }
    }

    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
    return this.outputStream();
  }

  outputStream() {
    if (!this._canvasStream) {
      this._canvasStream = this._canvas.captureStream(30);
      // Keep the original audio track in the output stream so the avatar's
      // voice is still heard.
      for (const a of this._source.getAudioTracks()) this._canvasStream.addTrack(a);
    }
    return this._canvasStream;
  }

  stop() {
    this._running = false;
    try { this._face?.close?.(); } catch (_) {}
    try { this._audioCtx?.close?.(); } catch (_) {}
    if (this._canvasStream) {
      for (const t of this._canvasStream.getVideoTracks()) try { t.stop(); } catch (_) {}
      this._canvasStream = null;
    }
    try { this._video.pause(); this._video.srcObject = null; } catch (_) {}
    try { this._video.parentNode?.removeChild(this._video); } catch (_) {}
  }

  // ---- internals --------------------------------------------------------
  async _loop() {
    if (!this._running) return;
    if (this._face && this._video.readyState >= 2) {
      try { await this._face.send({ image: this._video }); }
      catch (_) { /* face mesh may briefly fail; we drop the frame and use the prior pose */ }
    }
    const audioAmp = this._readAudioAmplitude();
    const pose = this._poseFromLandmarks(this._latestLandmarks, audioAmp);
    this._lerpPose(pose);
    this._drawAvatar(this._smoothPose);
    requestAnimationFrame(this._loop);
  }

  _readAudioAmplitude() {
    if (!this._analyser) return 0;
    this._analyser.getByteFrequencyData(this._audioBuf);
    let sum = 0;
    for (let i = 0; i < this._audioBuf.length; i += 1) sum += this._audioBuf[i];
    return sum / this._audioBuf.length / 255;
  }

  _poseFromLandmarks(lm, audioAmp) {
    if (!lm) return { yaw: 0, pitch: 0, mouthOpen: Math.min(1, audioAmp * 2.5), blink: 0 };
    // Landmarks are in [0,1] normalized image coords. selfieMode mirrors X.
    const nose = lm[1], chin = lm[152], forehead = lm[10];
    const upperLip = lm[13], lowerLip = lm[14];
    const leftEyeTop = lm[159], leftEyeBottom = lm[145];
    const faceH = (chin?.y - forehead?.y) || 0.4;
    const faceCx = (lm[234]?.x + lm[454]?.x) / 2 || 0.5;
    const yaw = Math.max(-1, Math.min(1, ((nose.x - faceCx) / 0.18)));   // [-1, 1]
    const pitch = Math.max(-0.5, Math.min(0.5, ((nose.y - 0.5) / 0.4)));  // [-0.5, 0.5]
    const mouthGap = Math.abs(lowerLip.y - upperLip.y);
    const mouthOpen = Math.max(0, Math.min(1, (mouthGap / faceH - 0.04) * 18));
    const eyeGap = Math.abs(leftEyeBottom.y - leftEyeTop.y);
    const blink = eyeGap / faceH < 0.012 ? 1 : 0;
    // Mix in audio amplitude so a momentarily-untracked mouth still moves.
    return {
      yaw, pitch,
      mouthOpen: Math.max(mouthOpen, audioAmp * 1.2),
      blink,
    };
  }

  _lerpPose(target) {
    const a = 0.4; // smoothing factor — higher = more responsive, less stable
    this._smoothPose.yaw       += a * (target.yaw       - this._smoothPose.yaw);
    this._smoothPose.pitch     += a * (target.pitch     - this._smoothPose.pitch);
    this._smoothPose.mouthOpen += a * (target.mouthOpen - this._smoothPose.mouthOpen);
    this._smoothPose.blink     += 0.5 * (target.blink   - this._smoothPose.blink);
  }

  _drawAvatar(pose) {
    const { _ctx: ctx } = this;
    const a = this._avatar;
    const w = CANVAS_W, h = CANVAS_H;
    const cx = w / 2 + pose.yaw * 60;     // head shifts with yaw for parallax
    const cy = h / 2 + pose.pitch * 50;   //  ... and pitch
    const headR = 200;

    // Background — soft accent gradient
    const grad = ctx.createRadialGradient(cx, cy - 50, 50, cx, cy, Math.max(w, h));
    grad.addColorStop(0, '#1f2937');
    grad.addColorStop(1, '#0f172a');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Body / collar (formal)
    if (a.accessories?.formal) {
      ctx.fillStyle = '#1e293b';
      ctx.beginPath(); ctx.ellipse(cx, cy + headR + 120, 320, 200, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#f8fafc';
      ctx.beginPath(); ctx.moveTo(cx - 40, cy + headR + 30);
      ctx.lineTo(cx + 40, cy + headR + 30);
      ctx.lineTo(cx + 70, cy + headR + 80);
      ctx.lineTo(cx, cy + headR + 110);
      ctx.lineTo(cx - 70, cy + headR + 80);
      ctx.closePath(); ctx.fill();
      ctx.fillStyle = a.accentColor || '#6366f1';
      ctx.beginPath(); ctx.moveTo(cx, cy + headR + 32);
      ctx.lineTo(cx + 14, cy + headR + 70);
      ctx.lineTo(cx, cy + headR + 110);
      ctx.lineTo(cx - 14, cy + headR + 70);
      ctx.closePath(); ctx.fill();
    } else {
      ctx.fillStyle = a.accentColor || '#6366f1';
      ctx.beginPath(); ctx.ellipse(cx, cy + headR + 120, 280, 180, 0, 0, Math.PI * 2); ctx.fill();
    }

    // Head
    ctx.fillStyle = a.skinTone || '#fcd9c5';
    ctx.beginPath(); ctx.arc(cx, cy, headR, 0, Math.PI * 2); ctx.fill();

    // Hair
    ctx.fillStyle = a.hairColor || '#5a3825';
    ctx.beginPath();
    if (a.hairStyle === 'short') {
      ctx.arc(cx, cy - 30, headR + 4, Math.PI, 2 * Math.PI);
    } else if (a.hairStyle === 'long') {
      ctx.arc(cx, cy - 10, headR + 6, Math.PI, 2 * Math.PI);
      ctx.lineTo(cx + headR + 6, cy + headR);
      ctx.lineTo(cx - headR - 6, cy + headR);
    } else {
      ctx.arc(cx, cy - 20, headR + 5, Math.PI - 0.1, 2 * Math.PI + 0.1);
    }
    ctx.closePath(); ctx.fill();

    // Eyes
    const eyeY = cy - 20;
    const eyeR = 18;
    const eyeOffsetX = 60;
    if (pose.blink > 0.5) {
      ctx.strokeStyle = a.eyeColor || '#1f2937';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(cx - eyeOffsetX - eyeR, eyeY); ctx.lineTo(cx - eyeOffsetX + eyeR, eyeY);
      ctx.moveTo(cx + eyeOffsetX - eyeR, eyeY); ctx.lineTo(cx + eyeOffsetX + eyeR, eyeY);
      ctx.stroke();
    } else {
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(cx - eyeOffsetX, eyeY, eyeR, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(cx + eyeOffsetX, eyeY, eyeR, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = a.eyeColor || '#1f2937';
      const pupilOffset = pose.yaw * 4;
      ctx.beginPath(); ctx.arc(cx - eyeOffsetX + pupilOffset, eyeY, eyeR * 0.55, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(cx + eyeOffsetX + pupilOffset, eyeY, eyeR * 0.55, 0, Math.PI * 2); ctx.fill();
    }

    // Glasses
    if (a.accessories?.glasses) {
      ctx.strokeStyle = '#1f2937';
      ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(cx - eyeOffsetX, eyeY, eyeR + 8, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.arc(cx + eyeOffsetX, eyeY, eyeR + 8, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(cx - eyeOffsetX + eyeR + 8, eyeY);
      ctx.lineTo(cx + eyeOffsetX - eyeR - 8, eyeY); ctx.stroke();
    }

    // Mouth — ellipse, height = mouth open
    const mouthY = cy + 70;
    const mouthW = 50;
    const mouthH = 6 + pose.mouthOpen * 26;
    ctx.fillStyle = '#7c2d3a';
    ctx.beginPath(); ctx.ellipse(cx, mouthY, mouthW, mouthH, 0, 0, Math.PI * 2); ctx.fill();
    if (pose.mouthOpen < 0.15) {
      ctx.strokeStyle = '#1f2937';
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(cx - mouthW, mouthY); ctx.lineTo(cx + mouthW, mouthY); ctx.stroke();
    }

    // Beard
    if (a.accessories?.beard) {
      ctx.fillStyle = a.hairColor || '#5a3825';
      ctx.beginPath(); ctx.ellipse(cx, mouthY + 50, 90, 40, 0, 0, Math.PI * 2); ctx.fill();
    }

    // Footer label so users know it's the avatar feed
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.font = '20px system-ui, sans-serif';
    ctx.fillText('Hebbs Avatar', 24, h - 24);
  }
}
