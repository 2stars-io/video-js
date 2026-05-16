// Phase 4C — client-side virtual-background compositor.
// Phase 4G — auto-frame (face-centred crop), composes with the bg path or
// runs standalone.
//
// Inputs:
//   - sourceStream: MediaStream from getUserMedia (camera)
//   - backgroundImageUrl: data: URL or remote URL returned by the server.
//     Pass null/undefined to skip background compositing (e.g. autoFrame-only).
//   - autoFrame: when true, run MediaPipe FaceDetection at ~5fps on the
//     downscaled work canvas and crop the output to keep the user's face
//     centred. Survives per-call without face detection too — falls back
//     to centre-crop with a fixed zoom.
//   - mediapipe: { SelfieSegmentation, FaceDetection, locateFile? } — peer
//     deps loaded by the host page. SelfieSegmentation enables proper bg
//     masking; FaceDetection enables true auto-framing. Either is optional.
//
// Output: a MediaStream from canvas.captureStream() that you replaceTrack()
// into the camera sender(s). The original sourceStream is left intact so the
// caller can stop() the processor and revert to the raw camera.

export class VideoProcessor {
  constructor({ sourceStream, backgroundImageUrl, autoFrame, mediapipe } = {}) {
    if (!sourceStream) throw new Error('VideoProcessor requires sourceStream');
    this._source = sourceStream;
    this._bgUrl = backgroundImageUrl || null;
    this._autoFrame = !!autoFrame;
    this._mp = mediapipe || null;
    this._running = false;

    this._video = document.createElement('video');
    this._video.autoplay = true;
    this._video.playsInline = true;
    this._video.muted = true;
    this._video.srcObject = sourceStream;
    // The hidden <video> is the ONLY consumer of the original camera track
    // once we replaceTrack the processed canvas onto every sender — so
    // Chrome's rendering pipeline must consider it "alive". Two pitfalls
    // that cause Chrome to skip rendering and release the OS camera handle
    // on Windows (the USB-disconnect chime):
    //   1. Positioning the element off-screen (left:-9999px) — Chrome's
    //      paint pipeline skips elements outside the viewport.
    //   2. opacity:0 — Chrome short-circuits compositing for fully
    //      transparent elements.
    // Keep the element ON-SCREEN, with non-zero opacity. 2×2 px at the
    // bottom-left corner with opacity 0.01 is invisible to humans but
    // counts as a real video consumer to the browser.
    this._video.style.cssText = [
      'position:fixed', 'left:0', 'bottom:0', 'width:2px', 'height:2px',
      'opacity:0.01', 'pointer-events:none', 'z-index:0',
    ].join(';') + ';';
    document.body.appendChild(this._video);

    this._canvas = document.createElement('canvas');
    this._ctx = this._canvas.getContext('2d');
    // Default size; overwritten when the video metadata is known.
    this._canvas.width = 1280;
    this._canvas.height = 720;

    this._bgImg = null;
    this._segmentation = null;

    // ---- Throttle / downscale state -----------------------------------
    // Running selfie-segmentation per animation frame at full camera
    // resolution is the dominant cost on mobile. We:
    //   1. Run segmentation on a downscaled offscreen canvas (~360p).
    //   2. Cap segmentation to 10fps; re-paint the cached mask on every
    //      animation frame so the user's live video stays smooth.
    // The visible artefact is that mask BOUNDARIES update at 10fps while
    // the user's own video keeps moving — fine in practice; far better
    // than the choppy real-time segmentation it replaces.
    this._segCanvas = document.createElement('canvas');
    this._segCanvas.width = 640;
    this._segCanvas.height = 360;
    this._segCtx = this._segCanvas.getContext('2d');
    this._maskCanvas = null;          // cached most-recent mask
    this._segIntervalMs = 100;        // 10 fps cap
    this._lastSegmentMs = 0;
    this._segmentInFlight = false;

    // ---- Auto-frame (face-centred crop) state ------------------------
    // FaceDetection runs at ~5fps on the same downscaled canvas as the
    // segmentation. Output is a normalized bounding box [0..1] which we
    // smooth via EMA so the crop window doesn't jitter every frame.
    this._faceDetector = null;
    this._faceIntervalMs = 200;       // 5 fps
    this._lastFaceMs = 0;
    this._faceInFlight = false;
    // Smoothed [cx, cy, scale] in normalized coords. cx/cy are the centre
    // of the face; scale is the SHORTER-side size of the crop window
    // relative to the source frame (1.0 = full frame, 0.5 = half).
    this._frame = { cx: 0.5, cy: 0.45, scale: 1.0 };
    this._frameTarget = { ...this._frame };
    // EMA alpha: higher = snappier, lower = smoother. 0.18 ≈ ~3-frame
    // settling time at 60fps which matches Zoom Center Stage's feel.
    this._frameAlpha = 0.18;
  }

  async start() {
    if (this._running) return this.outputStream();
    this._running = true;

    if (this._bgUrl) await this._loadBackground(this._bgUrl);

    // Force playback — autoplay isn't reliable for muted off-screen videos
    // in every Chrome build, and we need actual frame production for both
    // the segmentation pipeline and (more importantly) for Chrome to keep
    // the underlying camera capture alive.
    try { await this._video.play(); } catch (_) { /* user-gesture errors swallowed */ }

    // Wait for the source video to expose its dimensions AND have decoded
    // at least one frame. videoWidth alone reports as soon as metadata
    // arrives — but the underlying camera may still be in a brief
    // "negotiating output sink" phase. Waiting for a real frame via
    // requestVideoFrameCallback (or rAF fallback) ensures the helper
    // <video> is actively pulling frames before we replaceTrack on the
    // peer connections and the OS-level camera handle is unambiguously
    // backed by a live consumer.
    await new Promise((resolve) => {
      const onReady = () => {
        if (this._video.videoWidth) {
          this._canvas.width = this._video.videoWidth;
          this._canvas.height = this._video.videoHeight;
          // requestVideoFrameCallback fires after a frame has actually
          // been rendered; older browsers fall back to two rAFs.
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

    // Selfie segmentation — only init when there's a background to mask
    // against. Standalone auto-frame doesn't need it.
    if (this._bgUrl && this._mp?.SelfieSegmentation) {
      try {
        this._segmentation = new this._mp.SelfieSegmentation({
          locateFile: this._mp.locateFile
            || ((f) => `https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation/${f}`),
        });
        // selfieMode flips the output horizontally — leave it OFF so the FX
        // output matches the raw camera orientation. Otherwise the user
        // appears to "flip sides" the moment they enable a background, and
        // peers see them mirrored too (since the canvas captureStream is
        // what gets published).
        this._segmentation.setOptions({ modelSelection: 1, selfieMode: false });
        this._segmentation.onResults((r) => this._drawSegmented(r));
      } catch (err) {
        console.warn('[VideoProcessor] MediaPipe init failed:', err.message);
        this._segmentation = null;
      }
    }

    // Face detection — opt-in via autoFrame flag. Used to compute a face-
    // centred crop window for the output canvas. If MediaPipe isn't loaded
    // we still run autoFrame, just with a fixed centre crop.
    if (this._autoFrame && this._mp?.FaceDetection) {
      try {
        this._faceDetector = new this._mp.FaceDetection({
          locateFile: this._mp.locateFile
            || ((f) => `https://cdn.jsdelivr.net/npm/@mediapipe/face_detection/${f}`),
        });
        // Short-range model — best for selfie / webcam framing where the
        // user is within ~2m of the camera.
        this._faceDetector.setOptions({ model: 'short', minDetectionConfidence: 0.5 });
        this._faceDetector.onResults((r) => this._handleFaceResults(r));
      } catch (err) {
        console.warn('[VideoProcessor] FaceDetection init failed:', err.message);
        this._faceDetector = null;
      }
    }

    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);

    return this.outputStream();
  }

  async setBackground(url) {
    this._bgUrl = url;
    await this._loadBackground(url);
  }

  outputStream() {
    if (!this._canvasStream) this._canvasStream = this._canvas.captureStream(30);
    return this._canvasStream;
  }

  stop() {
    this._running = false;
    try { this._segmentation?.close?.(); } catch (_) {}
    try { this._faceDetector?.close?.(); } catch (_) {}
    if (this._canvasStream) {
      for (const t of this._canvasStream.getTracks()) try { t.stop(); } catch (_) {}
      this._canvasStream = null;
    }
    try { this._video.pause(); this._video.srcObject = null; } catch (_) {}
    try { this._video.parentNode?.removeChild(this._video); } catch (_) {}
    this._maskCanvas = this._maskCtx = null;
    this._segCanvas = this._segCtx = null;
    this._faceDetector = null;
  }

  // ---- internals --------------------------------------------------------
  _loadBackground(url) {
    return new Promise((resolve) => {
      const img = new Image();
      // Only set crossOrigin for cross-origin remote URLs. Browsers
      // reject CORS handshakes on `data:` and `blob:` URLs (they're
      // inherently same-origin), so leaving crossOrigin unset for
      // those lets the SVG-data-URL the mock returns load correctly.
      // Production-mode URLs are typically https://... and DO need
      // anonymous mode for the canvas to stay un-tainted.
      const isInline = typeof url === 'string'
        && (url.startsWith('data:') || url.startsWith('blob:'));
      if (!isInline) img.crossOrigin = 'anonymous';
      img.onload = () => { this._bgImg = img; resolve(); };
      img.onerror = () => {
        console.warn('[VideoProcessor] background image failed to load', url.slice(0, 64));
        resolve();
      };
      img.src = url;
    });
  }

  async _loop() {
    if (!this._running) return;
    if (this._video.readyState >= 2 /* HAVE_CURRENT_DATA */) {
      const now = performance.now();
      // Refresh the downscaled work canvas once per frame — both pipelines
      // (segmentation, face detection) read from it, so we redraw once.
      try { this._segCtx.drawImage(this._video, 0, 0, this._segCanvas.width, this._segCanvas.height); }
      catch (_) { /* video not yet decodable */ }

      // ---- Selfie segmentation @ ~10fps ----
      if (this._segmentation && !this._segmentInFlight && (now - this._lastSegmentMs >= this._segIntervalMs)) {
        this._segmentInFlight = true;
        this._lastSegmentMs = now;
        this._segmentation.send({ image: this._segCanvas })
          .catch((err) => {
            console.warn('[VideoProcessor] segmentation send failed:', err.message);
            this._segmentation = null;
          })
          .finally(() => { this._segmentInFlight = false; });
      }

      // ---- Face detection @ ~5fps ----
      if (this._faceDetector && !this._faceInFlight && (now - this._lastFaceMs >= this._faceIntervalMs)) {
        this._faceInFlight = true;
        this._lastFaceMs = now;
        this._faceDetector.send({ image: this._segCanvas })
          .catch((err) => {
            console.warn('[VideoProcessor] face detection send failed:', err.message);
            this._faceDetector = null;
          })
          .finally(() => { this._faceInFlight = false; });
      }

      // ---- Smooth the crop window towards the latest target every frame.
      if (this._autoFrame) {
        const a = this._frameAlpha;
        this._frame.cx    = this._frame.cx    * (1 - a) + this._frameTarget.cx    * a;
        this._frame.cy    = this._frame.cy    * (1 - a) + this._frameTarget.cy    * a;
        this._frame.scale = this._frame.scale * (1 - a) + this._frameTarget.scale * a;
      }

      // ---- Pick render path based on what's enabled ----
      if (this._segmentation && this._maskCanvas) {
        this._drawComposited();
      } else if (this._segmentation) {
        // Segmentation is on but mask hasn't arrived yet — fall back to
        // showing the bg image alone (existing behaviour).
        this._drawFallback();
      } else if (this._autoFrame) {
        // Standalone auto-frame: just draw the (cropped) camera frame.
        this._drawCropped();
      } else {
        this._drawFallback();
      }
    }
    requestAnimationFrame(this._loop);
  }

  // Cache the segmentation mask as a separate canvas so we can re-use it
  // for ~10 frames before the next inference run.
  _drawSegmented(results) {
    if (!results?.segmentationMask) return;
    if (!this._maskCanvas) {
      this._maskCanvas = document.createElement('canvas');
      this._maskCanvas.width = this._segCanvas.width;
      this._maskCanvas.height = this._segCanvas.height;
      this._maskCtx = this._maskCanvas.getContext('2d');
    }
    this._maskCtx.clearRect(0, 0, this._maskCanvas.width, this._maskCanvas.height);
    this._maskCtx.drawImage(results.segmentationMask, 0, 0, this._maskCanvas.width, this._maskCanvas.height);
  }

  // Combine: cached mask + LIVE camera frame + background image. The mask
  // boundaries refresh at 10fps, but the camera and bg compositing happen
  // every frame — so motion stays smooth even though segmentation is cheap.
  // When autoFrame is on, we draw the camera through a face-centred crop
  // (the same crop both for the masked person and the bg image, so they
  // line up). The mask is sized to the source frame so it stays in sync
  // with whatever crop the camera went through.
  _drawComposited() {
    const { _ctx: ctx, _canvas: cv, _bgImg: bg, _maskCanvas: mask, _video: v } = this;
    if (!mask) return;
    const crop = this._cropRect();
    ctx.save();
    ctx.clearRect(0, 0, cv.width, cv.height);
    // 1. Mask — only the person silhouette is opaque (stretched to output size).
    //    If we're cropping, sample the corresponding region of the mask.
    if (crop) {
      const mw = mask.width, mh = mask.height;
      ctx.drawImage(mask,
        crop.sx * (mw / v.videoWidth),  crop.sy * (mh / v.videoHeight),
        crop.sw * (mw / v.videoWidth),  crop.sh * (mh / v.videoHeight),
        0, 0, cv.width, cv.height);
    } else {
      ctx.drawImage(mask, 0, 0, cv.width, cv.height);
    }
    // 2. Inside the mask: paint the LIVE camera frame.
    ctx.globalCompositeOperation = 'source-in';
    if (crop) ctx.drawImage(v, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, cv.width, cv.height);
    else      ctx.drawImage(v, 0, 0, cv.width, cv.height);
    // 3. Behind everything: paint the background (or a flat color fallback).
    ctx.globalCompositeOperation = 'destination-over';
    if (bg) ctx.drawImage(bg, 0, 0, cv.width, cv.height);
    else { ctx.fillStyle = '#0f172a'; ctx.fillRect(0, 0, cv.width, cv.height); }
    ctx.restore();
  }

  // Auto-frame only — draw the (cropped) live camera frame straight to
  // output. No mask, no background composite; cheap.
  _drawCropped() {
    const { _ctx: ctx, _canvas: cv, _video: v } = this;
    const crop = this._cropRect();
    ctx.save();
    ctx.clearRect(0, 0, cv.width, cv.height);
    if (crop) ctx.drawImage(v, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, cv.width, cv.height);
    else      ctx.drawImage(v, 0, 0, cv.width, cv.height);
    ctx.restore();
  }

  // Compute the source-rect to sample from the camera frame, based on the
  // smoothed face position + scale. Returns null when autoFrame is off
  // (or scale is effectively 1.0 — i.e. no zoom needed).
  _cropRect() {
    if (!this._autoFrame) return null;
    const v = this._video;
    if (!v || !v.videoWidth || !v.videoHeight) return null;
    const f = this._frame;
    if (f.scale >= 0.99) return null; // negligible zoom; skip the work

    // Output canvas aspect (we want source rect to match output aspect to
    // avoid stretching).
    const outAspect = this._canvas.width / this._canvas.height;
    const srcAspect = v.videoWidth / v.videoHeight;

    // Compute crop dims in source pixels. Anchor on whichever dimension
    // matches the output aspect — this prevents non-uniform stretch.
    let sw, sh;
    if (srcAspect > outAspect) {
      // Source is wider → crop window's height drives the size.
      sh = v.videoHeight * f.scale;
      sw = sh * outAspect;
    } else {
      sw = v.videoWidth * f.scale;
      sh = sw / outAspect;
    }
    let sx = v.videoWidth * f.cx - sw / 2;
    let sy = v.videoHeight * f.cy - sh / 2;
    // Clamp inside the source frame so the crop never falls off-camera.
    sx = Math.max(0, Math.min(v.videoWidth - sw, sx));
    sy = Math.max(0, Math.min(v.videoHeight - sh, sy));
    return { sx, sy, sw, sh };
  }

  // MediaPipe FaceDetection callback. results.detections is an array of
  // boxes — pick the largest (closest to camera) and update the EMA
  // target. When no face is found, decay back to "no zoom" so the user
  // sees the full frame instead of a stale crop.
  _handleFaceResults(results) {
    const dets = results?.detections || [];
    if (!dets.length) {
      // No face for this poll. Drift the target towards the centre at
      // full scale so we eventually un-zoom if the user steps away.
      this._frameTarget = { cx: 0.5, cy: 0.5, scale: 1.0 };
      return;
    }
    // Each detection has boundingBox { xCenter, yCenter, width, height }
    // in normalized [0..1] coords, plus a score. Pick the largest box.
    let best = dets[0];
    let bestArea = (best.boundingBox?.width || 0) * (best.boundingBox?.height || 0);
    for (const d of dets) {
      const a = (d.boundingBox?.width || 0) * (d.boundingBox?.height || 0);
      if (a > bestArea) { best = d; bestArea = a; }
    }
    const bb = best.boundingBox;
    if (!bb) return;
    // Aim the crop window at the face centre. Bias slightly upward so the
    // user's eyes land in the upper-third of the frame (cinematic rule).
    const cx = bb.xCenter;
    const cy = Math.max(0.05, bb.yCenter - 0.05);
    // Scale: face occupies ~30% of the cropped frame's height ⇒ crop
    // height ≈ face height / 0.30. Clamp to [0.45, 1.0] so we don't zoom
    // ridiculously close on tiny faces or zoom out past the source.
    const scale = Math.max(0.45, Math.min(1.0, bb.height / 0.30));
    this._frameTarget = { cx, cy, scale };
  }

  _drawFallback() {
    // No MediaPipe — paint background fully, then overlay the camera in a
    // small "thumbnail" so the user still sees themselves. This is the
    // degraded path and isn't intended to be production-quality.
    const { _ctx: ctx, _canvas: cv, _bgImg: bg, _video: v } = this;
    ctx.save();
    if (bg) ctx.drawImage(bg, 0, 0, cv.width, cv.height);
    else { ctx.fillStyle = '#0f172a'; ctx.fillRect(0, 0, cv.width, cv.height); }
    const tw = Math.floor(cv.width * 0.22);
    const th = Math.floor(cv.height * 0.22);
    ctx.fillStyle = 'rgba(0,0,0,0.5)';
    ctx.fillRect(cv.width - tw - 16, cv.height - th - 16, tw, th);
    ctx.drawImage(v, cv.width - tw - 16, cv.height - th - 16, tw, th);
    ctx.restore();
  }
}
