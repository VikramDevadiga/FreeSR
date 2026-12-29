/* PSR - main window logic */
(() => {
  'use strict';
  const api = window.freesr;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const engine = new window.RecorderEngine();

  const S = {
    settings: null,
    info: null,
    page: 'record',
    sources: [],
    sourcesLoad: null, // the running load: { mode, promise }
    rec: 'idle',
    recInfo: null,
    recTimer: null,
    lib: [],
    libFilter: 'all',
    libSearch: '',
    schedule: null,
    micPreview: null,
    camPreview: null,
    previewToken: 0,
    camToken: 0,
    devices: { mics: [], cams: [] },
  };

  /* --------------------------------------------------------------- utils */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (n) => `<svg><use href="#i-${n}"/></svg>`;
  function fmtDuration(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  function fmtBytes(n) {
    if (!n) return '0 B';
    if (n < 1024) return `${n} B`;
    const u = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
  }
  function fmtDate(ms) {
    const d = new Date(ms);
    const now = new Date();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return `Today, ${time}`;
    const y = new Date(now); y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return `Yesterday, ${time}`;
    return `${d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined })}, ${time}`;
  }
  const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
  function setPathLocal(o, p, v) {
    const ks = p.split('.');
    let t = o;
    ks.slice(0, -1).forEach((k) => { if (typeof t[k] !== 'object' || t[k] === null) t[k] = {}; t = t[k]; });
    t[ks[ks.length - 1]] = v;
  }
  function patchFor(p, v) {
    const root = {};
    setPathLocal(root, p, v);
    return root;
  }

  /* -------------------------------------------------------------- toasts */
  function toast(text, kind = 'info', opts = {}) {
    const wrap = $('#toasts');
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    const ic = { success: 'check', error: 'x', warn: 'info', info: 'info' }[kind] || 'info';
    el.innerHTML = `<div class="t-ic">${icon(ic)}</div><div class="t-body"><div class="t-text"></div><div class="t-actions"></div></div><button class="t-close">${icon('x')}</button>`;
    $('.t-text', el).textContent = text;
    const acts = $('.t-actions', el);
    (opts.actions || []).forEach((a) => {
      const b = document.createElement('button');
      b.className = 'btn sm ghost';
      b.textContent = a.label;
      b.onclick = () => { a.fn(); close(); };
      acts.appendChild(b);
    });
    if (!acts.children.length) acts.remove();
    let timer = null;
    function close() {
      clearTimeout(timer);
      el.classList.add('out');
      setTimeout(() => el.remove(), 200);
    }
    $('.t-close', el).onclick = close;
    wrap.appendChild(el);
    const ms = opts.timeout ?? (kind === 'error' ? 8000 : opts.actions ? 7000 : 4000);
    if (ms) timer = setTimeout(close, ms);
    while (wrap.children.length > 4) wrap.firstChild.remove();
    return close;
  }

  /* -------------------------------------------------------------- dialog */
  function dialog({ title, html = '', okText = 'OK', cancelText = 'Cancel', danger = false, input = null, onOpen = null }) {
    return new Promise((resolve) => {
      const m = $('#modal');
      $('#modalTitle').textContent = title;
      const body = $('#modalBody');
      body.innerHTML = html;
      let inp = null;
      if (input) {
        inp = document.createElement('input');
        inp.type = input.type || 'text';
        inp.value = input.value || '';
        if (input.placeholder) inp.placeholder = input.placeholder;
        body.appendChild(inp);
      }
      const ok = $('#modalOk');
      const cancel = $('#modalCancel');
      ok.textContent = okText;
      ok.className = `btn ${danger ? 'danger' : 'accent'}`;
      cancel.textContent = cancelText;
      m.hidden = false;
      const finish = (v) => {
        m.hidden = true;
        ok.onclick = cancel.onclick = null;
        document.removeEventListener('keydown', onKey, true);
        resolve(v);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          if (document.activeElement === cancel) finish(null);
          else finish(inp ? inp.value : true);
        }
      };
      ok.onclick = () => finish(inp ? inp.value : true);
      cancel.onclick = () => finish(null);
      document.addEventListener('keydown', onKey, true);
      if (onOpen) onOpen(body);
      setTimeout(() => { if (inp) { inp.focus(); inp.select(); } else ok.focus(); }, 30);
    });
  }

  /* ------------------------------------------------------------ settings */
  function setSetting(p, v) {
    setPathLocal(S.settings, p, v);
    api.invoke('settings:set', patchFor(p, v)).catch((e) => console.error(e));
    onSettingChanged(p, v);
  }

  function onSettingChanged(p) {
    if (p === 'theme') applyTheme();
    if ((p === 'audio.mic' && S.settings.audio.mic) || (p === 'webcam.enabled' && S.settings.webcam.enabled)) loadDevices();
    if (p.startsWith('audio.')) refreshMicPreview();
    if (p.startsWith('webcam.')) refreshCamPreview();
    if (p === 'capture.mode') { S.sources = []; loadSources(); renderMode(); renderSources(); }
    applyConditionals();
    updateDataVals();
  }

  function bindSettings() {
    $$('[data-setting]').forEach((el) => {
      const p = el.dataset.setting;
      const isNum = el.dataset.type === 'number';
      if (el.querySelector('button[data-value]')) {
        el.addEventListener('click', (e) => {
          const b = e.target.closest('button[data-value]');
          if (!b || !el.contains(b)) return;
          const v = isNum ? Number(b.dataset.value) : b.dataset.value;
          setSetting(p, v);
          syncEl(el);
        });
      } else if (el.type === 'checkbox') {
        el.addEventListener('change', () => setSetting(p, el.checked));
      } else if (el.type === 'range') {
        el.addEventListener('input', () => setSetting(p, Number(el.value)));
      } else if (el.type === 'text') {
        el.addEventListener('input', () => setSetting(p, el.value));
      } else {
        el.addEventListener('change', () => setSetting(p, isNum ? Number(el.value) : el.value));
      }
    });
  }

  function syncEl(el) {
    const v = getPath(S.settings, el.dataset.setting);
    if (el.querySelector('button[data-value]')) {
      $$('button[data-value]', el).forEach((b) => b.classList.toggle('active', String(b.dataset.value) === String(v)));
    } else if (el.type === 'checkbox') el.checked = !!v;
    else if (el.type === 'range' || el.type === 'text') el.value = v ?? '';
    else if (el.tagName === 'SELECT') {
      const val = String(v ?? '');
      if ([...el.options].some((o) => o.value === val)) el.value = val;
    }
  }
  function syncSettingsUI() {
    $$('[data-setting]').forEach(syncEl);
    updateDataVals();
    applyConditionals();
    $('#outputDirLabel').textContent = S.settings.outputDir;
    $('#screenshotDirLabel').textContent = S.settings.screenshotDir;
    $('#camPreviewWrap').classList.toggle('mirror', !!S.settings.webcam.mirror);
    renderHotkeyHints();
  }
  function updateDataVals() {
    $$('[data-val]').forEach((el) => {
      let v = getPath(S.settings, el.dataset.val);
      if (typeof v === 'number' && !Number.isInteger(v)) v = v.toFixed(2).replace(/0$/, '');
      el.textContent = `${v}${el.dataset.suffix || ''}`;
    });
    $('#camPreviewWrap').classList.toggle('mirror', !!S.settings.webcam.mirror);
  }
  function applyConditionals() {
    $$('[data-show-if]').forEach((el) => {
      let cond = el.dataset.showIf;
      const neg = cond.startsWith('!');
      if (neg) cond = cond.slice(1);
      const [p, eq] = cond.split('=');
      const v = getPath(S.settings, p);
      let ok = eq !== undefined ? String(v) === eq : !!v;
      if (neg) ok = !ok;
      el.hidden = !ok;
    });
  }
  function applyTheme() {
    const t = S.settings.theme;
    const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    api.send('win:titlebar', dark ? { color: '#0b0c10', symbolColor: '#c8cad6' } : { color: '#f4f5f9', symbolColor: '#3e4152' });
  }

  /* ---------------------------------------------------------- navigation */
  function nav(page) {
    if (!['record', 'library', 'settings'].includes(page)) return;
    S.page = page;
    stopHotkeyCapture();
    $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
    $$('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${page}`));
    if (page === 'library') loadLibrary();
    if (page === 'record') { loadSources(true); refreshMicPreview(); refreshCamPreview(); } else { stopMicPreview(); stopCamPreview(); }
  }

  /* ------------------------------------------------------------- sources */
  function renderMode() {
    const mode = S.settings.capture.mode;
    $$('#modeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    $('#regionPanel').hidden = mode !== 'region';
    renderRegion();
    if (!S.sources.length) renderSources();
  }

  // Loads for the same mode are shared; changing the mode starts a new one right away
  // and the result of the old one is ignored.
  function loadSources(silent = false) {
    const mode = S.settings.capture.mode;
    if (!S.sourcesLoad || S.sourcesLoad.mode !== mode) {
      S.sourcesLoad = { mode };
      S.sourcesLoad.promise = fetchSources(S.sourcesLoad, silent);
    }
    return S.sourcesLoad.promise;
  }
  async function fetchSources(load, silent) {
    try {
      const list = await api.invoke('sources:get', { types: [load.mode === 'window' ? 'window' : 'screen'], thumbWidth: 480 });
      if (S.sourcesLoad !== load) return;
      S.sourcesLoad = null;
      S.sources = list.filter((s) => s.name);
      $('#sources').dataset.loaded = '1';
      renderSources();
    } catch (e) {
      if (S.sourcesLoad !== load) return;
      S.sourcesLoad = null;
      if (!silent) toast(`Could not list capture sources: ${e.message}`, 'error');
    }
  }

  function currentSource() {
    const c = S.settings.capture;
    const list = S.sources;
    if (!list.length) return null;
    if (c.mode === 'window') return list.find((s) => s.id === c.sourceId) || null;
    return list.find((s) => s.display && String(s.display.id) === String(c.displayId))
      || list.find((s) => s.id === c.sourceId)
      || list.find((s) => s.display && s.display.primary) || list[0];
  }

  function sourceTitle(s, i) {
    if (s.type === 'screen' && s.display) return s.display.label || `Display ${i + 1}`;
    return s.name;
  }

  function renderSources() {
    const grid = $('#sources');
    const mode = S.settings.capture.mode;
    const sel = currentSource();
    grid.classList.toggle('screens', mode !== 'window');
    const ids = S.sources.map((s) => s.id).join('|');
    if (grid.dataset.ids === ids && ids) {
      // same set -> update thumbnails + selection in place (no flicker)
      S.sources.forEach((s) => {
        const el = grid.querySelector(`[data-id="${CSS.escape(s.id)}"]`);
        if (!el) return;
        el.classList.toggle('selected', !!sel && sel.id === s.id);
        if (s.thumbnail) $('.thumb', el).style.backgroundImage = `url("${s.thumbnail}")`;
      });
      return;
    }
    grid.dataset.ids = ids;
    grid.innerHTML = '';
    if (!S.sources.length) {
      grid.innerHTML = `<div class="empty-note">${mode === 'window' && !S.sourcesLoad && grid.dataset.loaded ? 'No windows found' : 'Loading...'}</div>`;
      return;
    }
    S.sources.forEach((s, i) => {
      const el = document.createElement('button');
      el.className = `source${sel && sel.id === s.id ? ' selected' : ''}`;
      el.dataset.id = s.id;
      const sub = s.display
        ? `${s.display.size.width} × ${s.display.size.height}`
        : '';
      el.innerHTML = `
        <div class="thumb" ${s.thumbnail ? `style="background-image:url('${s.thumbnail}')"` : ''}>${s.thumbnail ? '' : icon(s.type === 'screen' ? 'monitor' : 'window')}</div>
        <div class="src-meta">${s.appIcon ? `<img src="${s.appIcon}" alt="">` : icon(s.type === 'screen' ? 'monitor' : 'window')}<span class="src-name"></span></div>
        ${sub ? `<div class="src-sub">${esc(sub)}</div>` : ''}
        <span class="tick">${icon('check')}</span>`;
      $('.src-name', el).textContent = sourceTitle(s, i);
      el.title = s.name;
      el.onclick = () => {
        const prevDisplay = S.settings.capture.displayId;
        setSetting('capture.sourceId', s.id);
        if (s.display) {
          setSetting('capture.displayId', s.display.id);
          if (String(prevDisplay) !== String(s.display.id) && S.settings.capture.region) setSetting('capture.region', null);
        }
        renderSources();
        renderRegion();
      };
      grid.appendChild(el);
    });
  }

  function autoRefreshSources() {
    if (S.page === 'record' && S.rec === 'idle' && document.hasFocus() && !document.hidden && $('#editor').hidden) loadSources(true);
  }

  /* -------------------------------------------------------------- region */
  function renderRegion() {
    const c = S.settings.capture;
    const r = c.region;
    const btn = $('#selectRegionBtn span');
    if (r) {
      const src = S.sources.find((s) => s.display && String(s.display.id) === String(c.displayId));
      const sf = src && src.display ? src.display.scaleFactor : 1;
      $('#regionLabel').textContent = `${Math.round(r.width * sf)} × ${Math.round(r.height * sf)} area`;
      btn.textContent = 'Reselect';
    } else {
      $('#regionLabel').textContent = 'No area selected';
      btn.textContent = 'Select area';
    }
  }

  async function selectRegion(keepMainHidden = false) {
    const src = currentSource();
    const r = await api.invoke('region:select', { displayId: src && src.display ? src.display.id : null, keepMainHidden });
    if (!r) return null;
    setSetting('capture.region', r.rect);
    setSetting('capture.displayId', r.displayId);
    const s = S.sources.find((x) => x.display && String(x.display.id) === String(r.displayId));
    if (s) setSetting('capture.sourceId', s.id);
    renderSources();
    renderRegion();
    return r;
  }

  /* ------------------------------------------------------------- devices */
  // Enumerating devices starts Chromium's video-capture service (~50 MB), so it only
  // happens once the microphone or webcam is actually turned on.
  async function loadDevices() {
    if (!S.deviceWatch) {
      S.deviceWatch = true;
      navigator.mediaDevices.addEventListener('devicechange', () => loadDevices());
    }
    let devs = [];
    try { devs = await navigator.mediaDevices.enumerateDevices(); } catch { /* ignore */ }
    const mics = devs.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
    const cams = devs.filter((d) => d.kind === 'videoinput');
    S.devices = { mics, cams };
    const micSel = $('#micSelect');
    micSel.innerHTML = '<option value="default">System default microphone</option>'
      + mics.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Microphone ${i + 1}`)}</option>`).join('');
    const camSel = $('#camSelect');
    camSel.innerHTML = cams.length
      ? cams.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Camera ${i + 1}`)}</option>`).join('')
      : '<option value="">No camera detected</option>';
    syncEl(micSel);
    syncEl(camSel);
  }

  function stopMicPreview() {
    const p = S.micPreview;
    S.micPreview = null;
    if (!p) return;
    cancelAnimationFrame(p.raf);
    p.stream.getTracks().forEach((t) => t.stop());
    p.ac.close().catch(() => {});
    $('#micMeter').style.width = '0';
  }
  async function refreshMicPreview() {
    const token = ++S.previewToken;
    stopMicPreview();
    const a = S.settings.audio;
    if (!a.mic || S.rec !== 'idle' || S.page !== 'record' || S.hidden) return;
    try {
      const audio = { noiseSuppression: !!a.noiseSuppression, echoCancellation: !!a.echoCancellation, autoGainControl: !!a.noiseSuppression };
      if (a.micDeviceId && a.micDeviceId !== 'default') audio.deviceId = { exact: a.micDeviceId };
      const stream = await navigator.mediaDevices.getUserMedia({ audio });
      if (token !== S.previewToken) { stream.getTracks().forEach((t) => t.stop()); return; }
      const ac = new AudioContext();
      const an = ac.createAnalyser();
      an.fftSize = 512;
      ac.createMediaStreamSource(stream).connect(an);
      const buf = new Float32Array(an.fftSize);
      S.micPreview = { stream, ac, raf: 0 };
      const meter = $('#micMeter');
      const loop = () => {
        if (!S.micPreview || S.micPreview.stream !== stream) return;
        an.getFloatTimeDomainData(buf);
        let s = 0;
        for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
        const lvl = Math.min(1, Math.sqrt(s / buf.length) * 5 * ((S.settings.audio.micVolume || 0) / 100));
        meter.style.width = `${Math.round(lvl * 100)}%`;
        S.micPreview.raf = requestAnimationFrame(loop);
      };
      loop();
      if (!S.devices.mics.some((d) => d.label)) loadDevices();
    } catch (e) {
      console.warn('mic preview failed', e);
    }
  }

  function stopCamPreview() {
    const p = S.camPreview;
    S.camPreview = null;
    const v = $('#camPreview');
    v.srcObject = null;
    $('#camPlaceholder').hidden = false;
    if (p) p.getTracks().forEach((t) => t.stop());
  }
  async function refreshCamPreview() {
    const token = ++S.camToken;
    const w = S.settings.webcam;
    const want = w.enabled && S.rec === 'idle' && S.page === 'record' && !S.hidden;
    const cur = S.camPreview && S.camPreview.getVideoTracks()[0];
    if (want && cur && cur.readyState === 'live' && (!w.deviceId || cur.getSettings().deviceId === w.deviceId)) return;
    stopCamPreview();
    if (!want) return;
    try {
      const video = { width: { ideal: 640 }, height: { ideal: 360 } };
      if (w.deviceId) video.deviceId = { exact: w.deviceId };
      const stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
      if (token !== S.camToken) { stream.getTracks().forEach((t) => t.stop()); return; }
      S.camPreview = stream;
      $('#camPreview').srcObject = stream;
      $('#camPlaceholder').hidden = true;
      if (!S.devices.cams.some((d) => d.label)) loadDevices();
    } catch (e) {
      $('#camPlaceholder').textContent = S.devices.cams.length ? 'Camera is busy or blocked' : 'No camera detected';
    }
  }

  /* ------------------------------------------------------------- summary */
  /* ----------------------------------------------------------- recording */
  function buildInfo(cfg) {
    return {
      sourceType: cfg.sourceType, displayId: cfg.display ? cfg.display.id : null, region: cfg.region,
      hasMic: engine.hasMic,
      fx: {
        cursorHighlight: cfg.fx.cursorHighlight, clickRipples: cfg.fx.clickRipples,
        keystrokes: cfg.fx.keystrokes, smartZoom: cfg.fx.smartZoom,
      },
      // screen/region: effects + webcam are shown on screen and captured directly
      fxOnScreen: !!cfg.fxOnScreen, watermark: cfg.watermark || '', watermarkPos: cfg.watermarkPos,
      webcam: cfg.fxOnScreen ? cfg.webcamOnScreen || null : null,
    };
  }

  function setRecState(st, extra = {}) {
    S.rec = st;
    const active = st === 'recording' || st === 'paused';
    api.send('rec:state', {
      state: st, elapsedMs: Math.round(engine.elapsedMs || 0), micMuted: engine.micMuted,
      info: active ? S.recInfo : undefined, ...extra,
    });
    clearInterval(S.recTimer);
    if (active) S.recTimer = setInterval(onRecTick, 500);
    $('#saving').hidden = st !== 'saving';
    if (st === 'saving') $('#savingFill').style.width = '0%';
    renderRecState();
  }

  function renderRecState() {
    const st = S.rec;
    const btn = $('#recBtn');
    const label = $('#recBtnLabel');
    const active = st === 'recording' || st === 'paused';
    btn.classList.toggle('recording', active);
    btn.disabled = st === 'preparing' || st === 'saving';
    const t = fmtDuration(engine.elapsedMs / 1000);
    label.textContent = st === 'preparing' ? 'Starting...' : st === 'saving' ? 'Saving...'
      : st === 'recording' ? `Stop · ${t}` : st === 'paused' ? `Paused · ${t}` : 'Start recording';
  }

  function onRecTick() {
    renderRecState();
    const lim = S.recCfg && S.recCfg.autoStopMin;
    if (S.rec === 'recording' && lim > 0 && engine.elapsedMs >= lim * 60000) {
      toast(`Auto-stopped after ${lim} min.`, 'info');
      stopRecording();
    }
  }

  async function buildConfig() {
    const s = S.settings;
    const c = s.capture;
    if (!S.sources.length) await loadSources(true);
    let src = currentSource();
    if (!src) {
      if (c.mode === 'window') throw new Error('Pick a window to record first.');
      await loadSources();
      src = currentSource();
      if (!src) throw new Error('No display available to record.');
    }
    const displays = await api.invoke('displays:get');
    const primary = displays.find((d) => d.primary) || displays[0];
    let display = src.display ? displays.find((d) => String(d.id) === String(src.display.id)) || src.display : primary;
    let region = null;
    let sourceId = src.id;
    if (c.mode === 'region') {
      if (!c.region || String(c.displayId) !== String(display.id)) {
        const r = await selectRegion(!!s.behavior.minimizeOnStart);
        if (!r) return null;
      }
      region = { ...S.settings.capture.region };
      display = displays.find((d) => String(d.id) === String(S.settings.capture.displayId)) || display;
      const s2 = S.sources.find((x) => x.display && String(x.display.id) === String(display.id));
      if (s2) sourceId = s2.id;
    }
    let audioScreenId = null;
    if (c.mode === 'window' && s.audio.system) {
      const screens = await api.invoke('sources:get', { types: ['screen'], thumbWidth: 0 });
      audioScreenId = screens[0] ? screens[0].id : null;
    }
    const maxW = Math.max(...displays.map((d) => d.size.width));
    const maxH = Math.max(...displays.map((d) => d.size.height));
    const gif = c.format === 'gif';
    const spatial = c.mode !== 'window';
    return {
      sourceType: c.mode, sourceId, display, region, audioScreenId, maxWidth: maxW, maxHeight: maxH,
      fps: c.fps, quality: c.quality, format: c.format, resolution: c.resolution, autoStopMin: c.autoStopMin,
      systemAudio: !!s.audio.system && !gif, systemVolume: s.audio.systemVolume,
      mic: !!s.audio.mic && !gif, micDeviceId: s.audio.micDeviceId, micVolume: s.audio.micVolume,
      noiseSuppression: s.audio.noiseSuppression, echoCancellation: s.audio.echoCancellation,
      // Screen/region: the webcam is a floating on-screen bubble (captured directly);
      // window capture can't see other windows, so there it is composited instead.
      fxOnScreen: spatial,
      webcam: s.webcam.enabled && !spatial ? { ...s.webcam } : null,
      webcamOnScreen: s.webcam.enabled && spatial ? { ...s.webcam } : null,
      fx: {
        cursorHighlight: spatial && !!s.effects.cursorHighlight,
        clickRipples: spatial && !!s.effects.clickRipples && !!S.info.hooks,
        keystrokes: !!s.effects.keystrokes && !!S.info.hooks,
        smartZoom: spatial && !!s.effects.smartZoom && !!S.info.hooks,
        zoomLevel: s.effects.zoomLevel,
      },
      background: s.effects.background, watermark: s.effects.watermark, watermarkPos: s.effects.watermarkPos,
    };
  }

  async function startRecording() {
    if (S.rec !== 'idle') return;
    if (S.schedule) cancelSchedule(true);
    setRecState('preparing');
    try {
      const cfg = await buildConfig();
      if (!cfg) { setRecState('idle'); return; }
      stopMicPreview();
      stopCamPreview();
      const prep = await engine.prepare(cfg);
      prep.warnings.forEach((w) => toast(w, 'warn'));
      S.recCfg = cfg;
      S.recInfo = buildInfo(cfg);
      const minimized = !!S.settings.behavior.minimizeOnStart;
      const go = await api.invoke('rec:before-start', {
        countdown: cfg.format === 'gif' && S.settings.capture.countdown > 3 ? 3 : S.settings.capture.countdown,
        displayId: cfg.display ? cfg.display.id : null, region: cfg.region, minimize: minimized, info: S.recInfo,
      });
      if (!go) {
        await engine.cancel();
        setRecState('idle', { restore: true });
        toast('Recording cancelled.', 'info');
        refreshMicPreview();
        refreshCamPreview();
        return;
      }
      await engine.start();
      setRecState('recording');
    } catch (e) {
      console.error(e);
      try { await engine.cancel(); } catch { /* ignore */ }
      setRecState('idle', { restore: 'error' });
      toast(friendlyError(e), 'error');
      refreshMicPreview();
      refreshCamPreview();
    }
  }

  function friendlyError(e) {
    const m = (e && (e.message || e.name)) || String(e);
    if (/NotReadable|Could not start video source/i.test(m)) return 'The capture device is busy or blocked. Close other apps using it and try again.';
    if (/Permission|NotAllowed/i.test(m)) return 'Windows blocked access to the screen, microphone or camera. Check Settings > Privacy & security.';
    return m;
  }

  async function stopRecording() {
    if (S.rec !== 'recording' && S.rec !== 'paused') return;
    setRecState('saving');
    try {
      const res = await engine.stop();
      setRecState('idle', { restore: true });
      onSaved(res);
    } catch (e) {
      console.error(e);
      setRecState('idle', { restore: true });
      toast(`Saving failed: ${e.message}`, 'error');
    }
    refreshMicPreview();
    refreshCamPreview();
  }

  function pauseRec() { if (S.rec === 'recording') { engine.pause(); setRecState('paused'); } }
  function resumeRec() { if (S.rec === 'paused') { engine.resume(); setRecState('recording'); } }
  async function discardRec() {
    if (S.rec !== 'recording' && S.rec !== 'paused') return;
    setRecState('saving');
    await engine.cancel();
    setRecState('idle', { restore: true });
    toast('Recording discarded.', 'info');
    refreshMicPreview();
    refreshCamPreview();
  }

  function onSaved(res) {
    if (!res) return;
    loadLibrary();
    if (res.warning) toast(res.warning, 'warn');
    const after = S.settings.behavior.afterRecording;
    if (after === 'editor' && res.ext !== 'gif') editor.open(res.path);
    else if (after === 'library' || after === 'editor') nav('library');
    else {
      toast(`Saved ${res.name}.${res.ext}`, 'success', {
        actions: [{ label: 'Show in folder', fn: () => api.invoke('library:reveal', res.path) }],
      });
    }
  }

  engine.on('source-ended', () => {
    if (S.rec === 'recording' || S.rec === 'paused') {
      toast('The captured window or screen went away, so the recording was saved.', 'warn');
      stopRecording();
    }
  });
  engine.on('error', (e) => {
    if (S.rec === 'recording' || S.rec === 'paused') {
      toast(`Recording problem: ${e.message}. Saving what was captured.`, 'error');
      stopRecording();
    }
  });

  /* ------------------------------------------------------------ schedule */
  async function openSchedule() {
    const d = new Date(Date.now() + 5 * 60000);
    const def = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const v = await dialog({
      title: 'Schedule a recording',
      html: '<p>PSR will start recording automatically at this time with your current settings. Keep the app running (it can sit in the tray).</p>',
      input: { type: 'time', value: def }, okText: 'Schedule',
    });
    if (!v) return;
    const [h, m] = v.split(':').map(Number);
    const at = new Date();
    at.setHours(h, m, 0, 0);
    if (at.getTime() <= Date.now() + 1000) at.setDate(at.getDate() + 1);
    cancelSchedule(true);
    S.schedule = {
      at: at.getTime(),
      timer: setTimeout(() => { cancelSchedule(true); startRecording(); }, at.getTime() - Date.now()),
      tick: setInterval(renderSchedule, 15000),
    };
    renderSchedule();
  }
  function renderSchedule() {
    const b = $('#scheduleBanner');
    if (!S.schedule) { b.hidden = true; return; }
    const mins = Math.max(0, Math.round((S.schedule.at - Date.now()) / 60000));
    const when = new Date(S.schedule.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    $('#scheduleText').textContent = `Recording starts automatically at ${when} (${mins < 1 ? 'in under a minute' : `in ${mins} min`}).`;
    b.hidden = false;
  }
  function cancelSchedule(silent) {
    if (!S.schedule) return;
    clearTimeout(S.schedule.timer);
    clearInterval(S.schedule.tick);
    S.schedule = null;
    renderSchedule();
  }

  /* ------------------------------------------------------------- library */
  function libType(it) {
    if (it.ext === 'png' || it.ext === 'jpg') return 'image';
    if (it.ext === 'gif') return 'gif';
    if (it.ext === 'mp3') return 'audio';
    return 'video';
  }

  async function loadLibrary() {
    try {
      S.lib = await api.invoke('library:list');
    } catch (e) {
      S.lib = [];
      toast(`Could not read your library: ${e.message}`, 'error');
    }
    renderLibrary();
  }

  const thumbObserver = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const el = en.target;
      thumbObserver.unobserve(el);
      api.invoke('library:thumb', el.dataset.path).then((url) => {
        if (!url) return;
        const img = new Image();
        img.onload = () => { el.querySelector('.ph')?.remove(); el.prepend(img); };
        img.src = url;
      });
    });
  }, { rootMargin: '200px' });

  function renderLibrary() {
    const q = S.libSearch.trim().toLowerCase();
    const items = S.lib.filter((it) => {
      const t = libType(it);
      if (S.libFilter === 'video' && !(t === 'video' || t === 'audio')) return false;
      if (S.libFilter === 'gif' && t !== 'gif') return false;
      if (S.libFilter === 'image' && t !== 'image') return false;
      return !q || it.name.toLowerCase().includes(q);
    });
    const total = S.lib.reduce((a, b) => a + b.size, 0);
    $('#libSub').textContent = S.lib.length ? `${S.lib.length} · ${fmtBytes(total)}` : '';
    const grid = $('#libGrid');
    grid.innerHTML = '';
    $('#libEmpty').hidden = items.length > 0;
    if (!items.length && S.lib.length) {
      $('#libEmpty').hidden = true;
      grid.innerHTML = '<div class="empty-note" style="grid-column:1/-1;color:var(--muted);padding:40px;text-align:center">No matches.</div>';
    }
    items.forEach((it) => {
      const t = libType(it);
      const card = document.createElement('div');
      card.className = 'lib-card';
      card.innerHTML = `
        <div class="thumb" data-path="${esc(it.path)}">
          <span class="ph">${icon(t === 'image' ? 'image' : t === 'audio' ? 'volume' : 'film')}</span>
          <span class="badge fmt">${esc(it.ext)}</span>
          ${t === 'video' || t === 'audio' ? `<span class="badge dur">${fmtDuration(it.duration)}</span>` : ''}
          <div class="play-ov"><span>${icon(t === 'image' ? 'external' : 'play')}</span></div>
        </div>
        <div class="meta">
          <div class="meta-text"><div class="name"></div><div class="info">${esc(`${fmtDate(it.mtime)} · ${fmtBytes(it.size)}`)}</div></div>
          <div class="card-actions">
          <button class="btn" data-act="reveal" title="Show in folder">${icon('folder')}</button>
          <button class="btn" data-act="rename" title="Rename">${icon('edit')}</button>
          <button class="btn del" data-act="delete" title="Delete">${icon('trash')}</button>
          </div>
        </div>`;
      $('.name', card).textContent = it.name;
      $('.name', card).title = it.path;
      const th = $('.thumb', card);
      th.querySelector('.ph').style.cssText = 'position:absolute;display:grid;place-items:center;color:var(--muted)';
      th.onclick = () => (t === 'video' ? editor.open(it.path) : api.invoke('library:open', it.path));
      card.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-act]');
        if (!b) return;
        const act = b.dataset.act;
        if (act === 'edit') editor.open(it.path);
        else if (act === 'open') api.invoke('library:open', it.path);
        else if (act === 'reveal') api.invoke('library:reveal', it.path);
        else if (act === 'rename') {
          const v = await dialog({ title: 'Rename', input: { value: it.name }, okText: 'Rename' });
          if (v && v.trim() && v.trim() !== it.name) {
            try { await api.invoke('library:rename', it.path, v.trim()); loadLibrary(); } catch (err) { toast(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error'); }
          }
        } else if (act === 'delete') {
          const ok = await dialog({ title: 'Delete this file?', html: `<p>"${esc(it.name)}.${esc(it.ext)}" will be moved to the Recycle Bin.</p>`, okText: 'Delete', danger: true });
          if (ok) {
            try { await api.invoke('library:delete', it.path); loadLibrary(); } catch (err) { toast(err.message, 'error'); }
          }
        }
      });
      grid.appendChild(card);
      thumbObserver.observe(th);
    });
  }

  /* ------------------------------------------------------------ hotkeys */
  const HK_LABELS = {
    toggleRecord: 'Start / stop recording', togglePause: 'Pause / resume', toggleDraw: 'Draw on screen',
    screenshot: 'Screenshot (full screen)', regionScreenshot: 'Screenshot (region)',
  };
  function renderHotkeyHints() {
    $$('[data-hk]').forEach((el) => { el.textContent = S.settings.hotkeys[el.dataset.hk] || '-'; });
    $('#recKbd').textContent = S.settings.hotkeys.toggleRecord || '';
  }
  function renderHotkeys(failures = []) {
    const list = $('#hotkeyList');
    list.innerHTML = '';
    Object.entries(HK_LABELS).forEach(([k, label]) => {
      const row = document.createElement('div');
      row.className = 'hotkey-row';
      const acc = S.settings.hotkeys[k];
      row.innerHTML = `<span class="hk-name">${esc(label)}</span>
        <button class="btn ghost sm hk-btn${failures.includes(k) ? ' failed' : ''}" title="${failures.includes(k) ? 'Taken by another app, choose a different combination' : 'Click to change'}">${esc(acc || 'Not set')}</button>
        <button class="btn ghost sm icon" title="Clear">${icon('x')}</button>`;
      const [btn, clear] = $$('button', row);
      btn.onclick = () => captureHotkey(k, btn);
      clear.onclick = async () => {
        stopHotkeyCapture();
        const res = await api.invoke('settings:set', { hotkeys: { [k]: '' } });
        S.settings = res.settings;
        renderHotkeys(res.hotkeyFailures);
        renderHotkeyHints();
      };
      list.appendChild(row);
    });
  }
  const CODE_KEYS = {
    Space: 'Space', Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home',
    End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    PrintScreen: 'PrintScreen', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'",
    Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Backquote: '`',
  };
  function accelFromEvent(e) {
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Super');
    const c = e.code;
    let key = null;
    if (/^Key[A-Z]$/.test(c)) key = c.slice(3);
    else if (/^Digit\d$/.test(c)) key = c.slice(5);
    else if (/^F\d{1,2}$/.test(c)) key = c;
    else if (/^Numpad\d$/.test(c)) key = `num${c.slice(6)}`;
    else key = CODE_KEYS[c] || null;
    if (!key) return { partial: mods.join(' + ') };
    if (!mods.length && !/^F\d+$/.test(key) && key !== 'PrintScreen') return { partial: '', needsModifier: true };
    return { accel: [...mods, key].join('+') };
  }
  let hkCapture = null; // only one button listens for keys at a time
  function stopHotkeyCapture() {
    if (!hkCapture || hkCapture.finishing) return;
    hkCapture.abort();
    api.invoke('hotkeys:suspend', false);
  }
  async function captureHotkey(k, btn) {
    if (hkCapture && (hkCapture.btn === btn || hkCapture.finishing)) return;
    if (hkCapture) hkCapture.abort();
    const label = btn.textContent;
    const cap = {
      btn,
      finishing: false,
      abort() {
        window.removeEventListener('keydown', onKey, true);
        btn.classList.remove('capturing');
        btn.textContent = label;
        hkCapture = null;
      },
    };
    hkCapture = cap;
    btn.classList.add('capturing');
    btn.textContent = 'Press keys... (Esc cancels)';
    await api.invoke('hotkeys:suspend', true);
    if (hkCapture !== cap) return; // another button was clicked meanwhile
    window.addEventListener('keydown', onKey, true);

    async function finish(accel) {
      cap.finishing = true;
      window.removeEventListener('keydown', onKey, true);
      btn.classList.remove('capturing');
      if (accel) {
        const res = await api.invoke('settings:set', { hotkeys: { [k]: accel } });
        S.settings = res.settings;
      }
      const failures = await api.invoke('hotkeys:suspend', false);
      hkCapture = null;
      renderHotkeys(failures || []);
      renderHotkeyHints();
      if (accel && failures && failures.includes(k)) toast(`${accel} is already used by another app. Try a different combination.`, 'warn');
    }
    function onKey(e) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey) { finish(null); return; }
      const r = accelFromEvent(e);
      if (r.accel) finish(r.accel);
      else btn.textContent = r.needsModifier ? 'Add Ctrl, Alt or Shift' : r.partial ? `${r.partial} + ...` : 'Press keys...';
    }
  }

  /* ------------------------------------------------------------- about */
  function renderAbout() {
    const i = S.info;
    const missing = [!i.ffmpeg && 'ffmpeg missing', !i.hooks && 'input hooks unavailable'].filter(Boolean);
    $('#aboutGrid').textContent = `PSR ${i.version}${missing.length ? ` · ${missing.join(', ')}` : ''}`;
  }

  /* ------------------------------------------------------------- binding */
  function bindUI() {
    $$('.nav-item').forEach((b) => { b.onclick = () => nav(b.dataset.page); });
    $$('#modeSeg button').forEach((b) => { b.onclick = () => setSetting('capture.mode', b.dataset.mode); });
    $('#refreshSources').onclick = () => loadSources();
    $('#selectRegionBtn').onclick = () => selectRegion(false);
    $('#recBtn').onclick = () => {
      if (S.rec === 'idle') startRecording();
      else if (S.rec === 'recording' || S.rec === 'paused') stopRecording();
    };
    $('#emptyRecord').onclick = () => { nav('record'); startRecording(); };
    $('#shotBtn').onclick = () => api.invoke('screenshot:take', { mode: 'region' });
    $('#scheduleBtn').onclick = openSchedule;
    $('#scheduleCancel').onclick = () => cancelSchedule(false);
    $('#libSearch').addEventListener('input', (e) => { S.libSearch = e.target.value; renderLibrary(); });
    $('#libFilter').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-value]');
      if (!b) return;
      S.libFilter = b.dataset.value;
      $$('#libFilter button').forEach((x) => x.classList.toggle('active', x === b));
      renderLibrary();
    });
    $('#libRefresh').onclick = loadLibrary;
    $('#openFolderBtn').onclick = () => api.invoke('library:open-folder', S.libFilter === 'image' ? 'screenshots' : 'recordings');
    $$('[data-pick-folder]').forEach((b) => {
      b.onclick = async () => {
        const key = b.dataset.pickFolder;
        const dir = await api.invoke('dialog:folder', S.settings[key]);
        if (dir) { setSetting(key, dir); syncSettingsUI(); loadLibrary(); }
      };
    });
    $$('[data-open-folder]').forEach((b) => { b.onclick = () => api.invoke('library:open-folder', b.dataset.openFolder); });
    $('#resetSettings').onclick = async () => {
      stopHotkeyCapture();
      const ok = await dialog({ title: 'Reset all settings?', html: '<p>Your recordings are not touched. Only preferences go back to their defaults.</p>', okText: 'Reset', danger: true });
      if (!ok) return;
      S.settings = await api.invoke('settings:reset');
      applyTheme();
      syncSettingsUI();
      renderMode();
      renderHotkeys();
      loadSources();
      toast('Settings reset.', 'success');
    };
    if (!S.info.hooks) {
      $$('[data-needs-hooks]').forEach((el) => { el.disabled = true; });
      $('#hooksHint').hidden = false;
    }
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme());
  }

  /* ----------------------------------------------------- main process IPC */
  api.on('cmd', (cmd) => {
    switch (cmd.type) {
      case 'toggleRecord':
        if (S.rec === 'idle') startRecording();
        else if (S.rec === 'recording' || S.rec === 'paused') stopRecording();
        break;
      case 'stop': stopRecording(); break;
      case 'pause': pauseRec(); break;
      case 'resume': resumeRec(); break;
      case 'togglePause': if (S.rec === 'paused') resumeRec(); else pauseRec(); break;
      case 'discard': discardRec(); break;
      case 'toggleMic':
        if (S.rec === 'recording' || S.rec === 'paused') { engine.setMicMuted(!engine.micMuted); setRecState(S.rec); }
        break;
      default: break;
    }
  });
  api.on('fx', (m) => engine.handleFx(m));
  api.on('rec:finalize-progress', (p) => { $('#savingFill').style.width = `${Math.round(p * 100)}%`; });
  api.on('screenshot:taken', (r) => {
    toast(`Screenshot saved${r.copied ? ' and copied to clipboard' : ''}.`, 'success', {
      actions: [{ label: 'Open', fn: () => api.invoke('library:open', r.path) }, { label: 'Show in folder', fn: () => api.invoke('library:reveal', r.path) }],
    });
    if (S.page === 'library') loadLibrary();
  });
  api.on('toast', (t) => toast(t.text, t.kind || 'info'));
  api.on('open-editor', (p) => editor.open(p));
  // Previews only run while the window is visible: a hidden <video> doesn't consume
  // camera frames ("Failed to reserve output capture buffer") and wastes memory/CPU.
  api.on('win:visible', (v) => {
    S.hidden = !v;
    if (S.hidden) { stopMicPreview(); stopCamPreview(); }
    else if (S.page === 'record') { refreshMicPreview(); refreshCamPreview(); }
  });

  /* ------------------------------------------------------------ self-test */
  api.on('selftest:nav', (page) => { if (!$('#editor').hidden) editor.close(); nav(page); });
  api.on('selftest:record', async (id, t) => {
    try {
      const screens = await api.invoke('sources:get', { types: ['screen'], thumbWidth: 0 });
      const src = screens.find((s) => s.display && s.display.primary) || screens[0];
      const display = src.display;
      const region = t.mode === 'region'
        ? { x: Math.round(display.bounds.width * 0.15), y: Math.round(display.bounds.height * 0.15), width: 640, height: 360 }
        : null;
      const cfg = {
        sourceType: t.mode, sourceId: src.id, display, region, fps: t.fps || 30, quality: 'high', format: t.format, resolution: 0, fxOnScreen: t.mode !== 'window',
        webcamOnScreen: t.fakeCam ? { deviceId: 'selftest-no-such-camera', shape: 'circle', size: 'small', position: 'bottom-right', mirror: true, border: true } : null,
        systemAudio: t.format !== 'gif', systemVolume: 100, mic: false, webcam: null,
        fx: t.ripplesOnly ? { cursorHighlight: false, clickRipples: true, keystrokes: false, smartZoom: false, zoomLevel: 2 } : { cursorHighlight: t.fx, clickRipples: t.fx, keystrokes: t.fx, smartZoom: t.fx, zoomLevel: 2 },
        background: t.background || 'none', watermark: t.fx && !t.ripplesOnly ? 'PSR self-test' : '', watermarkPos: 'top-right', trace: true,
      };
      const prep = await engine.prepare(cfg);
      S.recCfg = cfg;
      S.recInfo = buildInfo(cfg);
      await api.invoke('rec:before-start', { countdown: 0, displayId: display.id, region, minimize: true, info: S.recInfo });
      await engine.start();
      setRecState('recording');
      const b = display.bounds;
      const cx = b.x + (region ? region.x + region.width / 2 : b.width / 2);
      const cy = b.y + (region ? region.y + region.height / 2 : b.height / 2);
      let i = 0;
      const iv = setInterval(() => {
        i++;
        const fx = (m) => api.send('fx:inject', m);
        fx({ t: 'move', x: Math.round(cx + Math.sin(i / 6) * 120), y: Math.round(cy + Math.cos(i / 6) * 70) });
        if (i % 45 === 10) fx({ t: 'click', x: Math.round(cx + Math.sin(i / 6) * 120), y: Math.round(cy + Math.cos(i / 6) * 70), button: 'left' });
        if (i % 40 === 20) fx({ t: 'key', typed: null, label: 'Ctrl + S' });
        if (i % 10 === 3) fx({ t: 'key', typed: 'abcdefgh'[i % 8], label: 'A' });
      }, 16);
      if (t.seconds > 2.5) {
        await sleep(1200);
        pauseRec();
        await sleep(500);
        resumeRec();
        await sleep(t.seconds * 1000 - 1200);
      } else {
        await sleep(t.seconds * 1000);
      }
      clearInterval(iv);
      const diag = engine.diagnostics();
      setRecState('saving');
      const file = await engine.stop();
      setRecState('idle', { restore: true });
      api.send('selftest:reply', id, { ok: true, prep, diag, file });
    } catch (e) {
      try { await engine.cancel(); } catch { /* ignore */ }
      setRecState('idle');
      api.send('selftest:reply', id, { ok: false, error: String((e && e.stack) || e) });
    }
  });

  /* ---------------------------------------------------------------- boot */
  let editor = null;
  async function init() {
    S.settings = await api.invoke('settings:get');
    S.info = await api.invoke('app:info');
    applyTheme();
    editor = new window.FreeSREditor({ toast, dialog, fmtBytes, fmtDuration, onExported: loadLibrary, getSettings: () => S.settings });
    bindSettings();
    bindUI();
    syncSettingsUI();
    renderMode();
    renderHotkeys(S.info.hotkeyFailures || []);
    renderAbout();
    renderRecState();
    if (S.settings.audio.mic || S.settings.webcam.enabled) await loadDevices();
    await loadSources(true);
    refreshMicPreview();
    refreshCamPreview();
    loadLibrary();
    setInterval(autoRefreshSources, 5000);
    if (S.info.hotkeyFailures && S.info.hotkeyFailures.length) {
      toast(`Some shortcuts are taken by other apps (${S.info.hotkeyFailures.map((k) => HK_LABELS[k]).join(', ')}). Change them in Settings.`, 'warn');
    }
  }
  init().catch((e) => { console.error(e); toast(`Startup problem: ${e.message}`, 'error'); });
})();
