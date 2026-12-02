/*
 * FreeSR capture + compositing engine.
 *
 *   desktop capture ─┐
 *   webcam ──────────┼─► compositor (crop, smart zoom, studio background, cursor/click fx,
 *   cursor/keys ─────┘    keystrokes, webcam bubble, watermark) ─► OffscreenCanvas
 *
 *   H.264 path (MP4 / MKV / GIF):  canvas ─► WebCodecs VideoEncoder (hardware when available,
 *        pre-warmed so frame #1 is already encoded smoothly) ─► FLV stream on disk
 *        system audio + mic ─► WebAudio mixer ─► MediaRecorder (Opus) ─► WebM stream on disk
 *        ffmpeg muxes both into the final file with stream copy.
 *   VP9 path (WebM) / fallback:    canvas ─► MediaStreamTrackGenerator ─► MediaRecorder ─► disk
 *
 * Everything is written to disk in small chunks while recording: unlimited length,
 * flat memory use, and crash-safe.
 */
(function () {
  'use strict';
  const api = window.freesr;

  const BPP = { low: 0.045, medium: 0.08, high: 0.14, ultra: 0.24 }; // bits per pixel per frame
  const WEBCAM_SIZE = { small: 0.2, medium: 0.28, large: 0.38 };
  const BACKGROUNDS = {
    aurora: ['#7c5cff', '#ff4d8d', '#ffb86b'],
    ocean: ['#0ea5e9', '#6366f1', '#1e1b4b'],
    sunset: ['#fb923c', '#ec4899', '#7c3aed'],
    forest: ['#34d399', '#0d9488', '#064e3b'],
    midnight: ['#334155', '#1e293b', '#020617'],
    candy: ['#f9a8d4', '#c4b5fd', '#93c5fd'],
  };

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const even = (v) => Math.max(2, Math.round(v / 2) * 2);
  const isSupported = (m) => { try { return MediaRecorder.isTypeSupported(m); } catch { return false; } };

  function pickMime(format) {
    const vpx = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    const h264 = ['video/x-matroska;codecs=avc1,opus', 'video/webm;codecs=h264,opus'];
    const list = format === 'webm' ? [...vpx, ...h264] : [...h264, ...vpx];
    return list.find(isSupported) || '';
  }
  function extForMime(m) {
    if (m.startsWith('video/mp4')) return 'mp4';
    if (m.includes('matroska')) return 'mkv';
    return 'webm';
  }
  function fitRect(sw, sh, r) {
    const s = Math.min(r.w / sw, r.h / sh);
    const w = sw * s;
    const h = sh * s;
    return { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h };
  }

  /** Pick the best encoder configuration this machine supports (cached per kind/size/fps). */
  const ENCODERS = {
    h264: [
      ['avc1.640033', 'prefer-hardware'], ['avc1.640033', 'no-preference'],
      ['avc1.4d0033', 'no-preference'], ['avc1.42e033', 'no-preference'], ['avc1.42001f', 'no-preference'],
    ],
    vp9: [['vp09.00.40.08', 'prefer-hardware'], ['vp09.00.40.08', 'no-preference'], ['vp09.00.10.08', 'no-preference'], ['vp8', 'no-preference']],
  };
  const encCfgCache = new Map();
  async function chooseEncoderConfig(kind, W, H, fps, bitrate) {
    if (typeof window.VideoEncoder !== 'function') return null;
    const key = `${kind}:${W}x${H}@${fps}`;
    if (encCfgCache.has(key)) return { ...encCfgCache.get(key), bitrate };
    const base = { width: W, height: H, framerate: fps, bitrate, latencyMode: 'realtime' };
    if (kind === 'h264') base.avc = { format: 'avc' };
    for (const [codec, hardwareAcceleration] of ENCODERS[kind]) {
      const cfg = { ...base, codec, hardwareAcceleration };
      try {
        const s = await VideoEncoder.isConfigSupported(cfg);
        if (s.supported) { encCfgCache.set(key, cfg); return cfg; }
      } catch { /* try next */ }
    }
    return null;
  }

  /** Minimal streaming IVF writer for VP9/VP8 (millisecond timestamps). */
  class IvfWriter {
    constructor(sink, W, H, codec) {
      this.sink = sink;
      const h = new Uint8Array(32);
      const dv = new DataView(h.buffer);
      h.set([0x44, 0x4b, 0x49, 0x46]); // DKIF
      dv.setUint16(4, 0, true);
      dv.setUint16(6, 32, true);
      h.set(codec.startsWith('vp8') ? [0x56, 0x50, 0x38, 0x30] : [0x56, 0x50, 0x39, 0x30], 8);
      dv.setUint16(12, W, true);
      dv.setUint16(14, H, true);
      dv.setUint32(16, 1000, true); // timebase 1/1000 s
      dv.setUint32(20, 1, true);
      this.sink(h);
    }
    frame(ms, data) {
      const out = new Uint8Array(12 + data.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, data.length, true);
      dv.setUint32(4, ms >>> 0, true);
      dv.setUint32(8, Math.floor(ms / 4294967296), true);
      out.set(data, 12);
      this.sink(out);
    }
  }

  /** Minimal streaming FLV writer for H.264 (keeps exact per-frame timestamps). */
  class FlvWriter {
    constructor(sink, flags = 0x01) { // 0x01 video, 0x04 audio
      this.sink = sink;
      this.sink(new Uint8Array([0x46, 0x4c, 0x56, 0x01, flags, 0, 0, 0, 9, 0, 0, 0, 0]));
    }
    audioConfig(asc) {
      const p = new Uint8Array(2 + asc.length);
      p[0] = 0xaf; // AAC, 44k flag, 16-bit, stereo (fixed values for AAC in FLV)
      p[1] = 0; // AudioSpecificConfig
      p.set(asc, 2);
      this.tag(8, 0, p);
    }
    audioFrame(ms, data) {
      const p = new Uint8Array(2 + data.length);
      p[0] = 0xaf;
      p[1] = 1; // raw AAC frame
      p.set(data, 2);
      this.tag(8, ms, p);
    }
    tag(type, ms, payload) {
      const n = payload.length;
      const out = new Uint8Array(11 + n + 4);
      out[0] = type;
      out[1] = (n >>> 16) & 255; out[2] = (n >>> 8) & 255; out[3] = n & 255;
      out[4] = (ms >>> 16) & 255; out[5] = (ms >>> 8) & 255; out[6] = ms & 255; out[7] = (ms >>> 24) & 255;
      out.set(payload, 11);
      new DataView(out.buffer).setUint32(11 + n, 11 + n);
      this.sink(out);
    }
    videoConfig(avcC) {
      const p = new Uint8Array(5 + avcC.length);
      p[0] = 0x17; // keyframe + AVC
      p[1] = 0; // AVC sequence header
      p.set(avcC, 5);
      this.tag(9, 0, p);
    }
    videoFrame(ms, key, data) {
      const p = new Uint8Array(5 + data.length);
      p[0] = key ? 0x17 : 0x27;
      p[1] = 1; // NALU
      p.set(data, 5);
      this.tag(9, ms, p);
    }
  }

  const TICKER_SRC = `let t=null;onmessage=(e)=>{const d=e.data;clearTimeout(t);t=null;if(d.cmd!=='start')return;
const iv=1000/d.fps;let next=performance.now()+iv;const loop=()=>{postMessage(0);next+=iv;const now=performance.now();
if(next<now-iv*2)next=now+iv;t=setTimeout(loop,Math.max(0,next-now));};t=setTimeout(loop,iv);};`;

  class RecorderEngine {
    constructor() {
      this.state = 'idle';
      this.handlers = {};
      this.micMuted = false;
      this._reset();
    }

    /** Kept for API compatibility: WebCodecs encoders are warmed per recording in prepare(). */
    static warmup() { return Promise.resolve(); }

    _reset() {
      this.cfg = null;
      this.tracks = [];
      this.warnings = [];
      this.screenStream = null;
      this.micStream = null;
      this.camStream = null;
      this.screenTrack = null;
      this.camTrack = null;
      this.screenFrame = null;
      this.camFrame = null;
      this.screenVideo = null;
      this.camVideo = null;
      this.readers = [];
      this.ac = null;
      this.sysNode = null;
      this.micNode = null;
      this.audioTrack = null;
      this.canvas = null;
      this.ctx = null;
      this.gen = null;
      this.writer = null;
      this.outVideoTrack = null;
      this.recorder = null;
      this.audioRecorder = null;
      this.encoder = null;
      this.encCfg = null;
      this.avcDesc = null;
      this.vw = null;
      this.keepWarm = null;
      this.tsOffsetUs = 0;
      this.warmTs = 0;
      this.encKind = null;
      this.outBufs = {};
      this.aEnc = null;
      this.aw = null;
      this.ascSent = false;
      this.aFed = 0;
      this.pauses = [];
      this.startUs = 0;
      this.stopUs = 0;
      this.flvTimer = null;
      this.sentConfig = false;
      this.warming = false;
      this.lastK = -1;
      this.alwaysComposite = false;
      this.mayComposite = false;
      this.lastKeyK = -Infinity;
      this.encError = null;
      this.ticker = null;
      this.fileInfo = null;
      this.chunkQueue = Promise.resolve();
      this.chunkError = null;
      this.closed = false;
      this.pending = 0;
      this.lastDraw = 0;
      this.lastTick = 0;
      this.activeMs = 0;
      this.resumedAt = 0;
      this.cursor = null;
      this.clicks = [];
      this.keys = [];
      this.zoom = { cur: 1, target: 1, cx: 0, cy: 0, tcx: 0, tcy: 0, lastAct: 0 };
      this.stats = { screenFrames: 0, drawn: 0, raw: 0, composited: 0, encoded: 0, skipped: 0, errors: 0, chunks: 0, bytes: 0 };
      this.map = null;
      this.mode = null;
    }

    on(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); }
    emit(ev, ...a) { (this.handlers[ev] || []).forEach((fn) => { try { fn(...a); } catch (e) { console.error(e); } }); }

    get elapsedMs() {
      if (this.state === 'recording') return this.activeMs + (performance.now() - this.resumedAt);
      return this.activeMs;
    }
    get hasMic() { return !!this.micNode; }

    /* --------------------------------------------------------- preparation */
    async prepare(cfg) {
      if (this.state !== 'idle') throw new Error('Recorder is busy.');
      this._reset();
      this.cfg = cfg;
      this.micMuted = false;
      this.state = 'preparing';
      try {
        await this._acquireScreen();
        await this._acquireMic();
        await this._acquireWebcam();
        this._buildAudio();
        await this._buildVideo();
        if (await this._setupEncoder(cfg.format === 'webm' ? 'vp9' : 'h264')) this.mode = 'webcodecs';
        else this._buildMediaRecorder();
      } catch (e) {
        this._teardown();
        this.state = 'idle';
        throw e;
      }
      this.state = 'ready';
      return {
        width: this.outW, height: this.outH, mode: this.mode, pipeline: this.pipeline,
        codec: this.mode === 'webcodecs' ? `${this.encCfg.codec} (${this.encCfg.hardwareAcceleration})` : this.mime,
        warnings: this.warnings.slice(),
      };
    }

    async _acquireScreen() {
      const c = this.cfg;
      const d = c.display;
      const isWindow = c.sourceType === 'window';
      const maxW = isWindow ? Math.max(3840, c.maxWidth || 0) : d.size.width;
      const maxH = isWindow ? Math.max(2160, c.maxHeight || 0) : d.size.height;
      const video = {
        mandatory: {
          chromeMediaSource: 'desktop', chromeMediaSourceId: c.sourceId,
          maxWidth: maxW, maxHeight: maxH, maxFrameRate: c.fps,
        },
      };
      let stream = null;
      if (c.systemAudio) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: { mandatory: { chromeMediaSource: 'desktop' } }, video });
        } catch (e) { console.warn('[rec] desktop capture with audio failed:', e.message); }
      }
      if (!stream) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
        } catch (e) {
          console.warn('[rec] legacy desktop capture failed, using getDisplayMedia:', e.message);
          await api.invoke('capture:set-pending', { id: c.sourceId, audio: !!c.systemAudio });
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: { frameRate: { ideal: c.fps, max: c.fps } }, audio: !!c.systemAudio,
          });
        }
        if (c.systemAudio && stream.getAudioTracks().length === 0) {
          try {
            const s2 = await navigator.mediaDevices.getUserMedia({
              audio: { mandatory: { chromeMediaSource: 'desktop' } },
              video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: c.audioScreenId || c.sourceId, maxWidth: 64, maxHeight: 64, maxFrameRate: 1 } },
            });
            s2.getVideoTracks().forEach((t) => t.stop());
            s2.getAudioTracks().forEach((t) => stream.addTrack(t));
          } catch (e) {
            this.warnings.push('System audio could not be captured on this device.');
          }
        }
      }
      this.screenStream = stream;
      stream.getTracks().forEach((t) => this.tracks.push(t));
      this.screenTrack = stream.getVideoTracks()[0];
      if (!this.screenTrack) throw new Error('The screen capture did not provide any video.');
      try { this.screenTrack.contentHint = 'detail'; } catch { /* ignore */ }
      this.screenTrack.addEventListener('ended', () => { if (!this.closed) this.emit('source-ended'); });
    }

    async _acquireMic() {
      const c = this.cfg;
      if (!c.mic) return;
      try {
        const audio = {
          echoCancellation: !!c.echoCancellation, noiseSuppression: !!c.noiseSuppression, autoGainControl: !!c.noiseSuppression,
        };
        if (c.micDeviceId && c.micDeviceId !== 'default') audio.deviceId = { exact: c.micDeviceId };
        this.micStream = await navigator.mediaDevices.getUserMedia({ audio });
        this.micStream.getTracks().forEach((t) => this.tracks.push(t));
      } catch (e) {
        this.warnings.push(`Microphone unavailable (${e.name || e.message}). Recording without it.`);
      }
    }

    async _acquireWebcam() {
      const c = this.cfg;
      if (!c.webcam) return;
      try {
        const video = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
        if (c.webcam.deviceId) video.deviceId = { exact: c.webcam.deviceId };
        this.camStream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
        this.camStream.getTracks().forEach((t) => this.tracks.push(t));
        this.camTrack = this.camStream.getVideoTracks()[0];
      } catch (e) {
        this.warnings.push(`Webcam unavailable (${e.name || e.message}). Recording without it.`);
      }
    }

    _buildAudio() {
      const c = this.cfg;
      const sys = this.screenStream.getAudioTracks()[0];
      const mic = this.micStream && this.micStream.getAudioTracks()[0];
      if (!sys && !mic) return;
      this.ac = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      const dest = this.ac.createMediaStreamDestination();
      const add = (track, vol) => {
        const src = this.ac.createMediaStreamSource(new MediaStream([track]));
        const g = this.ac.createGain();
        g.gain.value = vol;
        const an = this.ac.createAnalyser();
        an.fftSize = 512;
        src.connect(g);
        g.connect(dest);
        g.connect(an);
        return { g, an, buf: new Float32Array(an.fftSize) };
      };
      if (sys) this.sysNode = add(sys, (c.systemVolume ?? 100) / 100);
      if (mic) this.micNode = add(mic, (c.micVolume ?? 100) / 100);
      this.ac.resume().catch(() => {});
      this.audioTrack = dest.stream.getAudioTracks()[0];
      this.tracks.push(this.audioTrack);
    }

    async _buildVideo() {
      const insertable = typeof window.MediaStreamTrackProcessor === 'function';
      this.pipeline = insertable ? 'insertable' : 'element';
      let firstFrame;
      const gotFirst = new Promise((res) => { firstFrame = res; });
      if (insertable) {
        this._pump(this.screenTrack, 'screen', firstFrame);
        if (this.camTrack) this._pump(this.camTrack, 'cam');
      } else {
        this.screenVideo = await this._videoEl(new MediaStream([this.screenTrack]));
        if (this.camTrack) this.camVideo = await this._videoEl(new MediaStream([this.camTrack]));
        firstFrame();
      }
      const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('No video frames were received from the capture source.')), 10000));
      await Promise.race([gotFirst, timeout]);

      const { w: fw, h: fh } = this._frameSize();
      this._layout(fw, fh);
      const c = this.cfg;
      // Overlays visible on every frame force the canvas path; the rest (ripples,
      // keystrokes, zoom) only need it while they are actually on screen.
      // With fxOnScreen, ripples / spotlight / keystrokes / watermark are drawn by an on-screen
      // overlay window and captured like any other pixels, so frames stay on the zero-copy path.
      // With smart zoom, keystrokes and the watermark must stay fixed in the video (not be
      // zoomed with the screen), so they are composited; ripples/spotlight zoom naturally.
      const onScreen = !!c.fxOnScreen;
      this.textOnScreen = onScreen && !c.fx.smartZoom;
      const wm = !!(c.watermark || '').trim();
      this.alwaysComposite = this.pipeline !== 'insertable' || !!this.bgCanvas || !!this.camTrack
        || (wm && !this.textOnScreen) || (!onScreen && c.fx.cursorHighlight && c.sourceType !== 'window');
      this.mayComposite = this.alwaysComposite || c.sourceType === 'window'
        || (!onScreen && c.fx.clickRipples) || (c.fx.keystrokes && !this.textOnScreen);
      if (this.mayComposite) this._ensureCanvas();
      const cr = this.crop;
      this.zoom.cx = this.zoom.tcx = cr.x + cr.w / 2;
      this.zoom.cy = this.zoom.tcy = cr.y + cr.h / 2;
    }

    /**
     * WebCodecs encoder (H.264 for MP4/MKV/GIF, VP9 for WebM). It is configured and
     * then kept busy with the live composite until recording starts, so the very
     * first recorded frame hits a fully warmed-up encoder (no startup stutter).
     */
    async _setupEncoder(kind) {
      const cfg = await chooseEncoderConfig(kind, this.outW, this.outH, this.cfg.fps, this.videoBps);
      if (!cfg) return false;
      try {
        this.encKind = kind;
        this.encoder = new VideoEncoder({
          output: (chunk, meta) => this._onEncoded(chunk, meta),
          error: (e) => { this.encError = e; if (this.state === 'recording' || this.state === 'paused') this.emit('error', new Error(`Video encoder: ${e.message}`)); },
        });
        this.encoder.configure(cfg);
        this.warming = true;
        this.warmTs = 0;
        this.frameUs = Math.round(1e6 / this.cfg.fps);
        for (let i = 0; i < 4; i++) this._warmFrame(i === 0, i % 2 === 1);
        await this.encoder.flush();
        if (kind === 'h264' && !this.avcDesc) throw new Error('encoder did not report its configuration');
        this.encCfg = cfg;
        // enough headroom for encoder latency at 60 fps, still bounded for memory (4K frames are big)
        const px = this.outW * this.outH;
        this.maxQueue = px <= 1280 * 720 ? 16 : px <= 1920 * 1080 ? 8 : px <= 2560 * 1440 ? 6 : 4;
        // keep the encoder hot (GPU clocks up, rate control settled) until start()
        this.keepWarm = setInterval(() => {
          if (this.state !== 'ready' || !this.encoder || this.encoder.encodeQueueSize > 2) return;
          this.warmN = (this.warmN || 0) + 1;
          this._warmFrame(false, this.warmN % 2 === 0);
        }, this.frameUs / 1000);
        return true;
      } catch (e) {
        console.warn(`[rec] WebCodecs ${kind} unavailable, falling back to MediaRecorder:`, e.message);
        clearInterval(this.keepWarm);
        try { if (this.encoder) this.encoder.close(); } catch { /* ignore */ }
        this.encoder = null;
        this.warming = false;
        return false;
      }
    }

    /** Encode a throwaway frame; alternates the zero-copy and canvas paths so both are warm. */
    _warmFrame(key, preferCanvas) {
      this.warmTs += this.frameUs;
      const now = performance.now();
      let vf = null;
      const view = this._view(now);
      if (!(preferCanvas && this.mayComposite) && this._canRaw(now)) vf = this._rawFrame(this.warmTs, view);
      if (!vf) {
        this._ensureCanvas();
        try { this._draw(now, view); } catch { /* ignore */ }
        vf = new VideoFrame(this.canvas, { timestamp: this.warmTs });
      }
      try { this.encoder.encode(vf, { keyFrame: key }); } finally { vf.close(); }
    }

    _onEncoded(chunk, meta) {
      const d = meta && meta.decoderConfig && meta.decoderConfig.description;
      if (d) this.avcDesc = d instanceof ArrayBuffer ? new Uint8Array(d.slice(0)) : new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
      if (this.warming || !this.vw) return;
      const ms = Math.round((chunk.timestamp - this.tsOffsetUs) / 1000);
      if (ms < 0) return; // a late keep-warm frame
      if (!this.sentConfig) {
        if (chunk.type !== 'key') return; // stream must open on a keyframe
        if (this.encKind === 'h264') this.vw.videoConfig(this.avcDesc);
        this.sentConfig = true;
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      if (this.encKind === 'h264') this.vw.videoFrame(ms, chunk.type === 'key', data);
      else this.vw.frame(ms, data);
      this.stats.encoded++;
    }

    _buildMediaRecorder() {
      this.mode = 'mediarecorder';
      this.alwaysComposite = true;
      this._ensureCanvas();
      if (typeof window.MediaStreamTrackGenerator === 'function') {
        this.gen = new MediaStreamTrackGenerator({ kind: 'video' });
        this.writer = this.gen.writable.getWriter();
        this.outVideoTrack = this.gen;
      } else {
        const cv = document.createElement('canvas');
        cv.width = this.outW;
        cv.height = this.outH;
        this.domCanvas = cv;
        this.domCtx = cv.getContext('2d', { alpha: false });
        this.outVideoTrack = cv.captureStream(0).getVideoTracks()[0];
      }
      try { this.outVideoTrack.contentHint = 'detail'; } catch { /* ignore */ }
      this.tracks.push(this.outVideoTrack);
      this.mime = pickMime(this.cfg.format);
      const tracks = [this.outVideoTrack];
      if (this.audioTrack) tracks.push(this.audioTrack);
      const opts = { videoBitsPerSecond: this.videoBps, audioBitsPerSecond: 192_000 };
      if (this.mime) opts.mimeType = this.mime;
      this.recorder = new MediaRecorder(new MediaStream(tracks), opts);
      this.mime = this.recorder.mimeType || this.mime || 'video/webm';
    }

    _ensureCanvas() {
      if (this.canvas) return;
      this.canvas = new OffscreenCanvas(this.outW, this.outH);
      this.ctx = this.canvas.getContext('2d', { alpha: false });
      this.ctx.imageSmoothingEnabled = true;
      this.ctx.imageSmoothingQuality = 'high';
      this.ctx.fillStyle = '#000';
      this.ctx.fillRect(0, 0, this.outW, this.outH);
    }

    /** Can this frame go to the encoder as-is (zero-copy), without the canvas? */
    _canRaw(now) {
      const f = this.screenFrame;
      if (!f || this.alwaysComposite) return false;
      if (f.displayWidth !== this.rawW || f.displayHeight !== this.rawH) return false; // source resized -> letterbox
      if (!this.cfg.fxOnScreen) {
        const lc = this.clicks[this.clicks.length - 1];
        if (lc && now - lc.t < 650) return false;
      }
      if (!this.textOnScreen) {
        const lk = this.keys[this.keys.length - 1];
        if (lk && now - lk.t < 1700) return false;
      }
      return true;
    }

    /**
     * Wrap the latest captured frame without copying. Region crop and smart zoom are a
     * visibleRect (even-aligned for 4:2:0); the encoder scales it to the output size.
     */
    _rawFrame(ts, view) {
      const f = this.screenFrame;
      const fw = f.displayWidth;
      const fh = f.displayHeight;
      const v = view || this.crop;
      const x = clamp(Math.floor(v.x / 2) * 2, 0, fw - 16);
      const y = clamp(Math.floor(v.y / 2) * 2, 0, fh - 16);
      const w = Math.max(16, Math.min(Math.round(v.w / 2) * 2, Math.floor((fw - x) / 2) * 2));
      const h = Math.max(16, Math.min(Math.round(v.h / 2) * 2, Math.floor((fh - y) / 2) * 2));
      if (x === 0 && y === 0 && w === fw && h === fh) return new VideoFrame(f, { timestamp: ts });
      return new VideoFrame(f, { timestamp: ts, visibleRect: { x, y, width: w, height: h } });
    }

    /** Current source view (region crop + smart zoom camera), updated once per output frame. */
    _view(now) {
      const { w: fw, h: fh } = this._frameSize();
      if (fw && fh && (fw !== this.srcW || fh !== this.srcH)) {
        this.crop = this._cropFor(fw, fh);
        this.srcW = fw;
        this.srcH = fh;
      }
      this.map = this.map || { fw, fh, view: this.crop, fit: this.contentRect };
      this.map.fw = fw;
      this.map.fh = fh;
      const dt = Math.min(0.1, (now - (this.lastViewAt || now)) / 1000);
      this.lastViewAt = now;
      const view = this._camera(this.crop, dt, now);
      this.map.view = view;
      return view;
    }

    async _pump(track, kind, onFirst) {
      const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
      this.readers.push(reader);
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (this.closed) { value.close(); break; }
          if (kind === 'screen') {
            if (this.screenFrame) this.screenFrame.close();
            this.screenFrame = value;
            this.stats.screenFrames++;
            if (onFirst) { onFirst(); onFirst = null; }
          } else {
            if (this.camFrame) this.camFrame.close();
            this.camFrame = value;
          }
        }
      } catch (e) {
        if (!this.closed) console.warn('[rec] reader error', kind, e);
      }
    }

    _videoEl(stream) {
      return new Promise((resolve, reject) => {
        const v = document.createElement('video');
        v.muted = true;
        v.playsInline = true;
        v.srcObject = stream;
        v.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
        document.body.appendChild(v);
        v.onloadedmetadata = () => v.play().then(() => resolve(v), reject);
        v.onerror = () => reject(new Error('Video element failed'));
      });
    }

    _frameSize() {
      if (this.pipeline === 'insertable') {
        const f = this.screenFrame;
        return f ? { w: f.displayWidth, h: f.displayHeight } : { w: 0, h: 0 };
      }
      const v = this.screenVideo;
      return v ? { w: v.videoWidth, h: v.videoHeight } : { w: 0, h: 0 };
    }

    _cropFor(fw, fh) {
      const c = this.cfg;
      if (c.sourceType === 'region' && c.region) {
        const kx = fw / c.display.bounds.width;
        const ky = fh / c.display.bounds.height;
        const x = clamp(c.region.x * kx, 0, fw - 2);
        const y = clamp(c.region.y * ky, 0, fh - 2);
        return { x, y, w: clamp(c.region.width * kx, 2, fw - x), h: clamp(c.region.height * ky, 2, fh - y) };
      }
      return { x: 0, y: 0, w: fw, h: fh };
    }

    _layout(fw, fh) {
      const c = this.cfg;
      this.srcW = fw;
      this.srcH = fh;
      this.crop = this._cropFor(fw, fh);
      let w = this.crop.w;
      let h = this.crop.h;
      const target = Number(c.resolution) || 0;
      if (target > 0 && h > target) { w = (w * target) / h; h = target; }
      // stay within what H.264 encoders accept (level 5.1)
      const maxW = 4096;
      const maxPx = 4096 * 2304;
      if (w > maxW) { h = (h * maxW) / w; w = maxW; }
      if (w * h > maxPx) { const k = Math.sqrt(maxPx / (w * h)); w *= k; h *= k; }
      this.outW = even(w);
      this.outH = even(h);
      // source size the zero-copy path was set up for
      this.rawW = fw;
      this.rawH = fh;
      const W = this.outW;
      const H = this.outH;
      const colors = BACKGROUNDS[c.background];
      if (colors) {
        const s = 0.86;
        const cw = W * s;
        const ch = H * s;
        this.contentRect = { x: (W - cw) / 2, y: (H - ch) / 2, w: cw, h: ch };
        this.radius = Math.round(Math.min(W, H) * 0.022);
        this.bgCanvas = this._makeBackground(W, H, colors, this.contentRect, this.radius);
      } else {
        this.contentRect = { x: 0, y: 0, w: W, h: H };
        this.radius = 0;
        this.bgCanvas = null;
      }
      const sum = W * H * (c.fps || 30) * (BPP[c.quality] || BPP.high);
      this.videoBps = Math.round(clamp(sum, 1_000_000, 80_000_000));
    }

    _makeBackground(W, H, colors, r, radius) {
      const cv = new OffscreenCanvas(W, H);
      const g = cv.getContext('2d');
      const lg = g.createLinearGradient(0, 0, W, H);
      lg.addColorStop(0, colors[0]);
      lg.addColorStop(0.55, colors[1]);
      lg.addColorStop(1, colors[2]);
      g.fillStyle = lg;
      g.fillRect(0, 0, W, H);
      const rg = g.createRadialGradient(W * 0.2, H * 0.1, 0, W * 0.2, H * 0.1, Math.max(W, H) * 0.7);
      rg.addColorStop(0, 'rgba(255,255,255,0.22)');
      rg.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = rg;
      g.fillRect(0, 0, W, H);
      const m = Math.min(W, H);
      g.shadowColor = 'rgba(0,0,0,0.45)';
      g.shadowBlur = m * 0.05;
      g.shadowOffsetY = m * 0.015;
      g.fillStyle = '#000';
      g.beginPath();
      g.roundRect(r.x, r.y, r.w, r.h, radius);
      g.fill();
      return cv;
    }

    /* ------------------------------------------------------------ control */
    _queueChunk(stream, buf) {
      this.chunkQueue = this.chunkQueue.then(async () => {
        if (this.chunkError) return;
        try {
          const ab = buf instanceof Blob ? await buf.arrayBuffer() : buf;
          await api.invoke('rec:chunk', this.fileInfo.id, stream, ab);
          this.stats.chunks++;
          this.stats.bytes += ab.byteLength;
        } catch (err) {
          this.chunkError = err;
          this.emit('error', new Error(`Writing to disk failed: ${err.message}`));
        }
      });
    }

    /** Buffered sink per output stream; flushed to disk every 500 ms. */
    _sink(name) {
      this.outBufs = this.outBufs || {};
      const b = (this.outBufs[name] = { arr: [], n: 0 });
      return (u8) => { b.arr.push(u8); b.n += u8.length; };
    }

    _flushOut() {
      for (const [name, b] of Object.entries(this.outBufs || {})) {
        if (!b.arr.length) continue;
        const out = new Uint8Array(b.n);
        let o = 0;
        for (const x of b.arr) { out.set(x, o); o += x.length; }
        b.arr = [];
        b.n = 0;
        this._queueChunk(name, out.buffer);
      }
    }

    /* ---- audio: timestamp-aligned AAC (WebCodecs) ----
     * Every audio buffer carries its capture time. Buffers from before the start,
     * during pauses or after stop are dropped; gaps are filled with silence and
     * backlog is discarded, so audio stays locked to the video clock even when the
     * PC is under heavy load. */
    async _setupAudioEncoder() {
      if (!this.audioTrack || typeof window.AudioEncoder !== 'function' || typeof window.MediaStreamTrackProcessor !== 'function') return false;
      const cfg = { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 192_000 };
      try {
        const s = await AudioEncoder.isConfigSupported(cfg);
        if (!s.supported) return false;
        this.aEnc = new AudioEncoder({
          output: (chunk, meta) => this._onAudioEncoded(chunk, meta),
          error: (e) => { if (this.state === 'recording' || this.state === 'paused') this.emit('error', new Error(`Audio encoder: ${e.message}`)); },
        });
        this.aEnc.configure(cfg);
        return true;
      } catch (e) {
        console.warn('[rec] AAC encoder unavailable, using MediaRecorder audio:', e.message);
        this.aEnc = null;
        return false;
      }
    }

    _startAudioPump() {
      const reader = new MediaStreamTrackProcessor({ track: this.audioTrack }).readable.getReader();
      this.readers.push(reader);
      this.aFed = 0;
      (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            try { this._onAudioData(value); } finally { value.close(); }
          }
        } catch (e) { if (!this.closed) console.warn('[rec] audio reader', e); }
      })();
    }

    /** capture time (µs, performance clock) -> position in the recording (µs), or null if not recorded */
    _relUs(ts) {
      if (ts < this.startUs || (this.stopUs && ts >= this.stopUs)) return null;
      let off = 0;
      for (const p of this.pauses) {
        if (ts >= p.s && ts < p.e) return null;
        if (ts >= p.e) off += p.e - p.s;
      }
      return ts - this.startUs - off;
    }

    _onAudioData(d) {
      if (!this.aEnc || this.aEnc.state !== 'configured') return;
      const rel = this._relUs(d.timestamp);
      if (rel === null) return;
      const RATE = 48000;
      const n = d.numberOfFrames;
      const drift = Math.round((rel * RATE) / 1e6) - this.aFed;
      if (drift > RATE * 0.03) {
        this._feedSilence(drift); // capture gap -> keep the timeline intact
        this.stats.audioFilledMs = (this.stats.audioFilledMs || 0) + Math.round((drift * 1000) / RATE);
      } else if (drift < -RATE * 0.03) {
        this.stats.audioDropped = (this.stats.audioDropped || 0) + 1; // backlog / clock skew
        return;
      }
      const chs = d.numberOfChannels;
      const buf = new Float32Array(n * 2);
      for (let c = 0; c < 2; c++) d.copyTo(buf.subarray(c * n, (c + 1) * n), { planeIndex: Math.min(c, chs - 1), format: 'f32-planar' });
      this._encodeAudio(buf, n);
    }

    _feedSilence(samples) {
      while (samples > 0) {
        const n = Math.min(samples, 4800);
        this._encodeAudio(new Float32Array(n * 2), n);
        samples -= n;
      }
    }

    _encodeAudio(planar, n) {
      const ad = new AudioData({
        format: 'f32-planar', sampleRate: 48000, numberOfFrames: n, numberOfChannels: 2,
        timestamp: Math.round((this.aFed * 1e6) / 48000), data: planar,
      });
      try { this.aEnc.encode(ad); } finally { ad.close(); }
      this.aFed += n;
    }

    _onAudioEncoded(chunk, meta) {
      if (!this.aw) return;
      if (!this.ascSent) {
        const d = meta && meta.decoderConfig && meta.decoderConfig.description;
        const asc = d ? (d instanceof ArrayBuffer ? new Uint8Array(d.slice(0)) : new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength)))
          : new Uint8Array([0x11, 0x90]); // AAC-LC, 48 kHz, stereo
        this.aw.audioConfig(asc);
        this.ascSent = true;
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      this.aw.audioFrame(Math.round(chunk.timestamp / 1000), data);
    }

    async start() {
      if (this.state !== 'ready') throw new Error('Recorder not ready.');
      if (this.mode === 'webcodecs') {
        const vext = this.encKind === 'h264' ? 'flv' : 'ivf';
        const aac = await this._setupAudioEncoder();
        const streams = { video: vext };
        if (this.audioTrack) streams.audio = aac ? 'flv' : 'webm';
        this.fileInfo = await api.invoke('rec:open', { streams });
        const vsink = this._sink('video');
        this.vw = this.encKind === 'h264' ? new FlvWriter(vsink) : new IvfWriter(vsink, this.outW, this.outH, this.encCfg.codec);
        if (aac) this.aw = new FlvWriter(this._sink('audio'), 0x04);
        this.flvTimer = setInterval(() => this._flushOut(), 500);
        clearInterval(this.keepWarm);
        this.tsOffsetUs = this.warmTs + this.frameUs;
        this.lastK = -1;
        this.lastKeyK = -Infinity;
        this.warming = false;
        this.pauses = [];
        this.stopUs = 0;
        this.startUs = performance.now() * 1000;
        if (aac) this._startAudioPump();
        else if (this.audioTrack) {
          const am = ['audio/webm;codecs=opus', 'audio/webm'].find(isSupported);
          this.audioRecorder = new MediaRecorder(new MediaStream([this.audioTrack]), { mimeType: am, audioBitsPerSecond: 192_000 });
          this.audioRecorder.ondataavailable = (e) => { if (e.data && e.data.size) this._queueChunk('audio', e.data); };
          this.audioRecorder.onerror = (e) => this.emit('error', e.error || new Error('Audio recorder error'));
        }
      } else {
        this.fileInfo = await api.invoke('rec:open', { streams: { main: extForMime(this.mime) } });
        this.recorder.ondataavailable = (e) => { if (e.data && e.data.size) this._queueChunk('main', e.data); };
        this.recorder.onerror = (e) => this.emit('error', e.error || new Error('MediaRecorder error'));
      }
      this.state = 'recording';
      this.activeMs = 0;
      this.resumedAt = performance.now();
      this.startedAt = this.resumedAt;
      if (this.cfg.trace) this.trace = [];
      if (this.audioRecorder) this.audioRecorder.start(1000);
      if (this.recorder) this.recorder.start(1000);
      this._tick();
      const blob = new Blob([TICKER_SRC], { type: 'text/javascript' });
      this.tickerUrl = URL.createObjectURL(blob);
      this.ticker = new Worker(this.tickerUrl);
      this.ticker.onmessage = () => this._tick();
      this.ticker.postMessage({ cmd: 'start', fps: this.cfg.fps * 2 });
    }

    pause() {
      if (this.state !== 'recording') return;
      [this.recorder, this.audioRecorder].forEach((r) => { try { if (r) r.pause(); } catch { /* ignore */ } });
      const now = performance.now();
      if (this.pauses) this.pauses.push({ s: now * 1000, e: Infinity });
      this.activeMs += now - this.resumedAt;
      this.state = 'paused';
    }

    resume() {
      if (this.state !== 'paused') return;
      [this.recorder, this.audioRecorder].forEach((r) => { try { if (r) r.resume(); } catch { /* ignore */ } });
      this.resumedAt = performance.now();
      if (this.pauses && this.pauses.length) this.pauses[this.pauses.length - 1].e = this.resumedAt * 1000;
      this.lastKeyK = -Infinity; // open the resumed section with a keyframe
      this.state = 'recording';
    }

    setMicMuted(m) {
      this.micMuted = !!m;
      if (this.micNode) this.micNode.g.gain.value = this.micMuted ? 0 : (this.cfg.micVolume ?? 100) / 100;
    }

    async _stopAll() {
      if (this.ticker) this.ticker.postMessage({ cmd: 'stop' });
      const stopRec = (r) => new Promise((res) => {
        if (!r || r.state === 'inactive') { res(); return; }
        r.onstop = () => res();
        try { r.stop(); } catch { res(); }
        setTimeout(res, 5000);
      });
      this.stopUs = performance.now() * 1000;
      if (this.aEnc) await new Promise((r) => setTimeout(r, 120)); // let in-flight audio (captured before stop) arrive
      const flush = async (enc) => { if (enc && enc.state === 'configured') { try { await enc.flush(); } catch { /* ignore */ } } };
      await Promise.all([flush(this.encoder), flush(this.aEnc), stopRec(this.recorder), stopRec(this.audioRecorder)]);
      clearInterval(this.flvTimer);
      this._flushOut();
      await this.chunkQueue;
    }

    async stop() {
      if (this.state !== 'recording' && this.state !== 'paused') return null;
      const durationMs = this.elapsedMs;
      this.activeMs = durationMs;
      this.state = 'stopping';
      await this._stopAll();
      const id = this.fileInfo.id;
      this._teardown();
      try {
        return await api.invoke('rec:finish', id, { format: this.cfg.format, durationMs, mode: this.mode });
      } finally {
        this.state = 'idle';
      }
    }

    async cancel() {
      if (this.state === 'recording' || this.state === 'paused') {
        this.state = 'stopping';
        await this._stopAll();
        const id = this.fileInfo && this.fileInfo.id;
        this._teardown();
        if (id) await api.invoke('rec:discard', id).catch(() => {});
      } else {
        this._teardown();
      }
      this.state = 'idle';
    }

    _teardown() {
      this.closed = true;
      clearInterval(this.flvTimer);
      clearInterval(this.keepWarm);
      if (this.ticker) { this.ticker.terminate(); this.ticker = null; }
      if (this.tickerUrl) { URL.revokeObjectURL(this.tickerUrl); this.tickerUrl = null; }
      this.readers.forEach((r) => { try { r.cancel(); } catch { /* ignore */ } });
      this.readers = [];
      if (this.writer) { try { this.writer.close(); } catch { /* ignore */ } }
      if (this.encoder) { try { this.encoder.close(); } catch { /* ignore */ } this.encoder = null; }
      if (this.aEnc) { try { this.aEnc.close(); } catch { /* ignore */ } this.aEnc = null; }
      [this.screenFrame, this.camFrame].forEach((f) => { try { if (f) f.close(); } catch { /* ignore */ } });
      this.screenFrame = this.camFrame = null;
      this.tracks.forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
      [this.screenVideo, this.camVideo].forEach((v) => { if (v) { v.srcObject = null; v.remove(); } });
      if (this.ac) { this.ac.close().catch(() => {}); this.ac = null; }
    }

    /* ------------------------------------------------------- input effects */
    handleFx(m) {
      if (!this.cfg || this.closed) return;
      const now = performance.now();
      if (m.t === 'move') {
        this.cursor = { x: m.x, y: m.y };
      } else if (m.t === 'click') {
        this.cursor = { x: m.x, y: m.y };
        if (this.cfg.fx.clickRipples) {
          this.clicks.push({ x: m.x, y: m.y, t: now, button: m.button });
          if (this.clicks.length > 12) this.clicks.shift();
        }
        if (this.cfg.fx.smartZoom && m.button === 'left') this._zoomAt(m, now);
      } else if (m.t === 'key') {
        if (this.cfg.fx.keystrokes) this._pushKey(m, now);
        if (this.zoom.target > 1) this.zoom.lastAct = now;
      }
    }

    _zoomAt(p, now) {
      if (!this.map) return;
      const q = this._dipToFrame(p);
      const cr = this.crop;
      if (q.x < cr.x || q.y < cr.y || q.x > cr.x + cr.w || q.y > cr.y + cr.h) return;
      const z = this.zoom;
      z.target = clamp(Number(this.cfg.fx.zoomLevel) || 1.8, 1.1, 4);
      z.lastAct = now;
      z.tcx = q.x;
      z.tcy = q.y;
      if (z.cur < 1.02) { z.cx = q.x; z.cy = q.y; }
    }

    _pushKey(k, now) {
      const last = this.keys[this.keys.length - 1];
      const fresh = last && now - last.t < 1600;
      if (k.typed !== null && k.typed !== undefined) {
        if (fresh && last.typing) {
          last.text = (last.text + k.typed).slice(-30);
          last.t = now;
          return;
        }
        if (k.typed === ' ') this.keys.push({ text: 'Space', typing: false, t: now });
        else this.keys.push({ text: k.typed, typing: true, t: now });
      } else if (k.label === 'Backspace' && fresh && last.typing && last.text.length > 1) {
        last.text = last.text.slice(0, -1);
        last.t = now;
        return;
      } else {
        this.keys.push({ text: k.label, typing: false, t: now });
      }
      while (this.keys.length > 4) this.keys.shift();
    }

    _dipToFrame(p) {
      const b = this.cfg.display.bounds;
      const m = this.map;
      return { x: ((p.x - b.x) * m.fw) / b.width, y: ((p.y - b.y) * m.fh) / b.height };
    }

    _frameToOut(q) {
      const { view, fit } = this.map;
      return { x: fit.x + ((q.x - view.x) / view.w) * fit.w, y: fit.y + ((q.y - view.y) / view.h) * fit.h };
    }

    _camera(crop, dt, now) {
      const z = this.zoom;
      if (!this.cfg.fx.smartZoom || this.cfg.sourceType === 'window') return { x: crop.x, y: crop.y, w: crop.w, h: crop.h };
      if (z.target > 1 && now - z.lastAct > 2800) z.target = 1;
      if (z.target > 1 && this.cursor && this.map) {
        const q = this._dipToFrame(this.cursor);
        z.tcx = q.x;
        z.tcy = q.y;
      }
      const kz = 1 - Math.exp(-dt * 4.2);
      const kc = 1 - Math.exp(-dt * 3.2);
      z.cur += (z.target - z.cur) * kz;
      if (Math.abs(z.cur - z.target) < 0.002) z.cur = z.target;
      z.cx += (z.tcx - z.cx) * kc;
      z.cy += (z.tcy - z.cy) * kc;
      const w = crop.w / z.cur;
      const h = crop.h / z.cur;
      const x = clamp(z.cx - w / 2, crop.x, crop.x + crop.w - w);
      const y = clamp(z.cy - h / 2, crop.y, crop.y + crop.h - h);
      return { x, y, w, h };
    }

    /* ---------------------------------------------------------- compositor */
    /**
     * Called by a precise worker timer at 2x the frame rate. Frames are emitted on a
     * constant-frame-rate grid (frame k at k/fps seconds) from the latest captured
     * frame, so playback is even although desktop capture arrives irregularly.
     */
    _tick() {
      if (this.state !== 'recording' || this.closed) return;
      const now = performance.now();
      if (this.mode !== 'webcodecs') { this._tickLegacy(now); return; }
      const fps = this.cfg.fps;
      const k = Math.floor(((this.activeMs + (now - this.resumedAt)) * fps) / 1000);
      if (k <= this.lastK) return; // this frame slot is already filled
      if (this.encoder.encodeQueueSize > this.maxQueue) { this.stats.skipped++; return; }
      this.lastK = k;
      const key = k - this.lastKeyK >= fps * 2;
      if (key) this.lastKeyK = k;
      const ts = this.tsOffsetUs + Math.round((k * 1e6) / fps);
      let vf = null;
      try {
        const view = this._view(now);
        if (this._canRaw(now)) {
          vf = this._rawFrame(ts, view);
          this.stats.raw++;
        } else {
          this._ensureCanvas();
          this._draw(now, view);
          this.lastDraw = now;
          vf = new VideoFrame(this.canvas, { timestamp: ts });
          this.stats.composited++;
        }
        this.encoder.encode(vf, { keyFrame: key });
        this.stats.drawn++;
      } catch (e) {
        this.stats.errors++;
        if (this.stats.errors < 5) console.error('[rec] frame error', e);
      } finally {
        if (vf) vf.close();
      }
    }

    /** Fallback (no WebCodecs): composite every frame into the MediaRecorder track. */
    _tickLegacy(now) {
      const iv = 1000 / this.cfg.fps;
      if (now - (this.lastDraw || 0) < iv * 0.9 || this.pending >= 3) return;
      try {
        this._draw(now, this._view(now));
        this.lastDraw = now;
        this._emitFrame(now);
      } catch (e) {
        this.stats.errors++;
        if (this.stats.errors < 5) console.error('[rec] draw error', e);
      }
    }

    _draw(now, view) {
      const src = this.pipeline === 'insertable' ? this.screenFrame : this.screenVideo;
      if (!src || !view || !this.map || !this.map.fw) return;
      const ctx = this.ctx;
      const W = this.outW;
      const H = this.outH;
      const fit = fitRect(view.w, view.h, this.contentRect);
      this.map.fit = fit;

      if (this.bgCanvas) ctx.drawImage(this.bgCanvas, 0, 0);
      else if (fit.w < W - 1 || fit.h < H - 1) { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); }
      if (this.radius) {
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(fit.x, fit.y, fit.w, fit.h, this.radius);
        ctx.clip();
        ctx.drawImage(src, view.x, view.y, view.w, view.h, fit.x, fit.y, fit.w, fit.h);
        ctx.restore();
      } else {
        ctx.drawImage(src, view.x, view.y, view.w, view.h, fit.x, fit.y, fit.w, fit.h);
      }
      // effects already drawn on screen are already in the captured frame
      if (!this.cfg.fxOnScreen && this.cfg.sourceType !== 'window') this._drawCursorFx(ctx, now);
      this._drawWebcam(ctx);
      if (!this.textOnScreen) {
        this._drawKeys(ctx, now);
        this._drawWatermark(ctx);
      }
    }

    _drawCursorFx(ctx, now) {
      const fx = this.cfg.fx;
      const b = this.cfg.display.bounds;
      const k = (this.map.fit.w / this.map.view.w) * (this.map.fw / b.width); // output px per DIP
      if (fx.cursorHighlight && this.cursor) {
        const o = this._frameToOut(this._dipToFrame(this.cursor));
        const r = 26 * k;
        ctx.save();
        ctx.beginPath();
        ctx.arc(o.x, o.y, r, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 210, 0, 0.28)';
        ctx.fill();
        ctx.lineWidth = Math.max(1.5, 2 * k);
        ctx.strokeStyle = 'rgba(255, 210, 0, 0.7)';
        ctx.stroke();
        ctx.restore();
      }
      if (this.clicks.length) {
        const DUR = 650;
        this.clicks = this.clicks.filter((c) => now - c.t < DUR);
        ctx.save();
        for (const c of this.clicks) {
          const t = (now - c.t) / DUR;
          const e = 1 - Math.pow(1 - t, 3);
          const o = this._frameToOut(this._dipToFrame(c));
          const col = c.button === 'right' ? '56, 189, 248' : c.button === 'middle' ? '163, 230, 53' : '255, 72, 110';
          ctx.beginPath();
          ctx.arc(o.x, o.y, (10 + 30 * e) * k, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(${col}, ${0.22 * (1 - t)})`;
          ctx.fill();
          ctx.lineWidth = Math.max(2, 3.5 * k);
          ctx.strokeStyle = `rgba(${col}, ${0.95 * (1 - t)})`;
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    _drawWebcam(ctx) {
      const wc = this.cfg.webcam;
      const cam = this.pipeline === 'insertable' ? this.camFrame : this.camVideo;
      if (!wc || !cam) return;
      const cw = this.pipeline === 'insertable' ? cam.displayWidth : cam.videoWidth;
      const ch = this.pipeline === 'insertable' ? cam.displayHeight : cam.videoHeight;
      if (!cw || !ch) return;
      const W = this.outW;
      const H = this.outH;
      const m = Math.min(W, H);
      let d = (WEBCAM_SIZE[wc.size] || WEBCAM_SIZE.medium) * m;
      let w = d;
      let h = d;
      let radius = d / 2;
      if (wc.shape === 'rounded') { w = d * 1.333; h = d; radius = d * 0.12; }
      else if (wc.shape === 'square') { radius = d * 0.1; }
      if (w > W * 0.9) { const s = (W * 0.9) / w; w *= s; h *= s; radius *= s; d *= s; }
      const margin = m * 0.035;
      const pos = wc.position || 'bottom-right';
      const x = pos.includes('left') ? margin : W - w - margin;
      const y = pos.includes('top') ? margin : H - h - margin;
      const a = w / h;
      let sw = cw;
      let sh = ch;
      if (cw / ch > a) sw = ch * a; else sh = cw / a;
      const sx = (cw - sw) / 2;
      const sy = (ch - sh) / 2;
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.35)';
      ctx.shadowBlur = m * 0.03;
      ctx.shadowOffsetY = m * 0.008;
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, radius);
      ctx.fillStyle = '#111';
      ctx.fill();
      ctx.restore();
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, radius);
      ctx.clip();
      if (wc.mirror) {
        ctx.translate(x + w, y);
        ctx.scale(-1, 1);
        ctx.drawImage(cam, sx, sy, sw, sh, 0, 0, w, h);
      } else {
        ctx.drawImage(cam, sx, sy, sw, sh, x, y, w, h);
      }
      ctx.restore();
      if (wc.border) {
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, radius);
        ctx.lineWidth = Math.max(2, m * 0.005);
        ctx.strokeStyle = 'rgba(255,255,255,0.92)';
        ctx.stroke();
        ctx.restore();
      }
    }

    _drawKeys(ctx, now) {
      if (!this.keys.length) return;
      const SHOW = 1700;
      const FADE = 350;
      const vis = this.keys.filter((k) => now - k.t < SHOW);
      if (!vis.length) { this.keys = []; return; }
      const H = this.outH;
      const W = this.outW;
      const fs = Math.max(14, Math.round(Math.min(W, H) * 0.034));
      ctx.save();
      ctx.font = `600 ${fs}px "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif`;
      ctx.textBaseline = 'middle';
      const padX = fs * 0.7;
      const ph = fs * 1.8;
      const gap = fs * 0.45;
      const widths = vis.map((k) => ctx.measureText(k.text).width + padX * 2);
      const total = widths.reduce((s, v) => s + v, 0) + gap * (vis.length - 1);
      let x = (W - total) / 2;
      const y = H - ph - Math.min(W, H) * 0.05;
      vis.forEach((k, i) => {
        const age = now - k.t;
        const alpha = age > SHOW - FADE ? (SHOW - age) / FADE : 1;
        ctx.globalAlpha = clamp(alpha, 0, 1);
        ctx.beginPath();
        ctx.roundRect(x, y, widths[i], ph, ph * 0.28);
        ctx.fillStyle = 'rgba(16, 16, 22, 0.86)';
        ctx.fill();
        ctx.lineWidth = Math.max(1, fs * 0.06);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
        ctx.stroke();
        ctx.fillStyle = '#fff';
        ctx.fillText(k.text, x + padX, y + ph / 2 + fs * 0.03);
        x += widths[i] + gap;
      });
      ctx.restore();
    }

    _drawWatermark(ctx) {
      const text = (this.cfg.watermark || '').trim();
      if (!text) return;
      const W = this.outW;
      const H = this.outH;
      const fs = Math.max(12, Math.round(Math.min(W, H) * 0.028));
      const m = Math.min(W, H) * 0.035;
      const pos = this.cfg.watermarkPos || 'bottom-right';
      ctx.save();
      ctx.font = `700 ${fs}px "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif`;
      ctx.textBaseline = pos.includes('top') ? 'top' : 'bottom';
      ctx.textAlign = pos.includes('left') ? 'left' : 'right';
      ctx.globalAlpha = 0.78;
      ctx.shadowColor = 'rgba(0,0,0,0.55)';
      ctx.shadowBlur = fs * 0.4;
      ctx.fillStyle = '#fff';
      ctx.fillText(text, pos.includes('left') ? m : W - m, pos.includes('top') ? m : H - m);
      ctx.restore();
    }

    _emitFrame(now) {
      if (this.gen) {
        const vf = new VideoFrame(this.canvas, { timestamp: Math.round(now * 1000) });
        this.pending++;
        const done = () => { this.pending--; try { vf.close(); } catch { /* already closed */ } };
        this.writer.write(vf).then(done, done);
      } else {
        this.domCtx.drawImage(this.canvas, 0, 0);
        if (this.outVideoTrack.requestFrame) this.outVideoTrack.requestFrame();
      }
      this.stats.drawn++;
    }

    /* ------------------------------------------------------------- misc */
    levels() {
      const rms = (n) => {
        if (!n) return 0;
        n.an.getFloatTimeDomainData(n.buf);
        let s = 0;
        for (let i = 0; i < n.buf.length; i++) s += n.buf[i] * n.buf[i];
        return Math.sqrt(s / n.buf.length);
      };
      return { sys: rms(this.sysNode), mic: this.micMuted ? 0 : rms(this.micNode) };
    }

    diagnostics() {
      let settings = null;
      try { settings = this.screenTrack && this.screenTrack.getSettings(); } catch { /* ignore */ }
      return {
        mode: this.mode, pipeline: this.pipeline,
        codec: this.mode === 'webcodecs' && this.encCfg ? `${this.encCfg.codec} ${this.encCfg.hardwareAcceleration}` : this.mime,
        out: [this.outW, this.outH], videoBps: this.videoBps, src: [this.srcW, this.srcH], crop: this.crop,
        hasAudio: !!this.audioTrack, hasWebcam: !!this.camTrack,
        trackSettings: settings && { width: settings.width, height: settings.height, frameRate: settings.frameRate },
        stats: { ...this.stats }, elapsedMs: Math.round(this.elapsedMs), warnings: this.warnings.slice(), trace: this.trace,
      };
    }
  }

  window.RecorderEngine = RecorderEngine;
  window.FREESR_BACKGROUNDS = BACKGROUNDS;
})();
