/* FreeSR - live screen annotation overlay (captured into the recording) */
(() => {
  'use strict';
  const api = window.freesr;
  const cv = document.getElementById('c');
  const ctx = cv.getContext('2d');
  const FADE_HOLD = 2300;
  const FADE_OUT = 700;

  let enabled = false;
  let cfg = { tool: 'pen', color: '#ff3b5c', size: 6, fade: false };
  let strokes = [];
  let cur = null;
  let textBox = null;
  let raf = 0;
  let dpr = window.devicePixelRatio || 1;

  function resize() {
    dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(window.innerWidth * dpr);
    cv.height = Math.round(window.innerHeight * dpr);
    redraw();
  }
  window.addEventListener('resize', resize);

  function requestDraw() {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; redraw(); });
  }

  function textSize(s) { return Math.round(16 + s * 2.6); }

  function drawStroke(s, now) {
    let alpha = 1;
    if (s.fade && s.done) {
      const age = now - s.done;
      if (age > FADE_HOLD) alpha = Math.max(0, 1 - (age - FADE_HOLD) / FADE_OUT);
    }
    if (alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha * (s.tool === 'highlighter' ? 0.38 : 1);
    ctx.strokeStyle = s.color;
    ctx.fillStyle = s.color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const w = s.tool === 'highlighter' ? s.size * 3.4 : s.size;
    ctx.lineWidth = w;
    if (s.tool !== 'highlighter' && s.tool !== 'text') {
      ctx.shadowColor = 'rgba(0,0,0,0.35)';
      ctx.shadowBlur = 3;
    }
    if (s.tool === 'pen' || s.tool === 'highlighter') {
      const p = s.points;
      ctx.beginPath();
      if (p.length === 1) {
        ctx.arc(p[0].x, p[0].y, w / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.moveTo(p[0].x, p[0].y);
        for (let i = 1; i < p.length - 1; i++) {
          const mx = (p[i].x + p[i + 1].x) / 2;
          const my = (p[i].y + p[i + 1].y) / 2;
          ctx.quadraticCurveTo(p[i].x, p[i].y, mx, my);
        }
        const last = p[p.length - 1];
        ctx.lineTo(last.x, last.y);
        ctx.stroke();
      }
    } else if (s.tool === 'arrow') {
      const { a, b } = s;
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      const head = Math.max(14, s.size * 3.4);
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      const shaftEnd = len > head ? { x: b.x - Math.cos(ang) * head * 0.6, y: b.y - Math.sin(ang) * head * 0.6 } : b;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(shaftEnd.x, shaftEnd.y);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - head * Math.cos(ang - 0.45), b.y - head * Math.sin(ang - 0.45));
      ctx.lineTo(b.x - head * Math.cos(ang + 0.45), b.y - head * Math.sin(ang + 0.45));
      ctx.closePath();
      ctx.fill();
    } else if (s.tool === 'rect') {
      const r = norm(s.a, s.b);
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, Math.min(8, r.w / 4, r.h / 4));
      ctx.stroke();
    } else if (s.tool === 'ellipse') {
      const r = norm(s.a, s.b);
      ctx.beginPath();
      ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, Math.max(1, r.w / 2), Math.max(1, r.h / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (s.tool === 'text') {
      const fs = textSize(s.size);
      ctx.font = `700 ${fs}px "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif`;
      ctx.textBaseline = 'top';
      ctx.lineWidth = Math.max(3, fs / 7);
      ctx.strokeStyle = s.color === '#ffffff' ? 'rgba(0,0,0,0.85)' : 'rgba(255,255,255,0.95)';
      s.text.split('\n').forEach((line, i) => {
        ctx.strokeText(line, s.x, s.y + i * fs * 1.15);
        ctx.fillText(line, s.x, s.y + i * fs * 1.15);
      });
    }
    ctx.restore();
  }

  function norm(a, b) {
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
  }

  function redraw() {
    const now = performance.now();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    strokes = strokes.filter((s) => !(s.fade && s.done && now - s.done > FADE_HOLD + FADE_OUT));
    strokes.forEach((s) => drawStroke(s, now));
    if (cur) drawStroke(cur, now);
    if (strokes.some((s) => s.fade)) requestDraw();
  }

  function constrain(a, b, tool, shift) {
    if (!shift) return b;
    if (tool === 'rect' || tool === 'ellipse') {
      const d = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      return { x: a.x + Math.sign(b.x - a.x || 1) * d, y: a.y + Math.sign(b.y - a.y || 1) * d };
    }
    if (tool === 'arrow') {
      const ang = Math.round(Math.atan2(b.y - a.y, b.x - a.x) / (Math.PI / 4)) * (Math.PI / 4);
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      return { x: a.x + Math.cos(ang) * len, y: a.y + Math.sin(ang) * len };
    }
    return b;
  }

  function commitText() {
    if (!textBox) return;
    const el = textBox.el;
    const text = el.innerText.replace(/\s+$/, '');
    if (text) strokes.push({ tool: 'text', x: textBox.x + 7, y: textBox.y + 3, text, color: textBox.color, size: textBox.size, fade: textBox.fade, done: performance.now() });
    el.remove();
    textBox = null;
    requestDraw();
  }

  function startText(x, y) {
    commitText();
    const el = document.createElement('div');
    el.className = 'txt';
    el.contentEditable = 'true';
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.color = cfg.color;
    el.style.fontSize = `${textSize(cfg.size)}px`;
    document.body.appendChild(el);
    textBox = { el, x, y, color: cfg.color, size: cfg.size, fade: cfg.fade };
    el.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitText(); }
      if (e.key === 'Escape') { e.preventDefault(); el.remove(); textBox = null; }
    });
    el.addEventListener('blur', () => setTimeout(commitText, 0));
    setTimeout(() => el.focus(), 0);
  }

  cv.addEventListener('pointerdown', (e) => {
    if (!enabled || e.button !== 0) return;
    const p = { x: e.clientX, y: e.clientY };
    if (cfg.tool === 'text') { startText(p.x, p.y - textSize(cfg.size) / 2); return; }
    commitText();
    cv.setPointerCapture(e.pointerId);
    cur = { tool: cfg.tool, color: cfg.color, size: cfg.size, fade: cfg.fade };
    if (cfg.tool === 'pen' || cfg.tool === 'highlighter') cur.points = [p];
    else { cur.a = p; cur.b = p; }
    requestDraw();
  });
  cv.addEventListener('pointermove', (e) => {
    if (!cur) return;
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    if (cur.points) {
      evs.forEach((ev) => {
        const last = cur.points[cur.points.length - 1];
        if (Math.hypot(ev.clientX - last.x, ev.clientY - last.y) >= 1.5) cur.points.push({ x: ev.clientX, y: ev.clientY });
      });
    } else {
      cur.b = constrain(cur.a, { x: e.clientX, y: e.clientY }, cur.tool, e.shiftKey);
    }
    requestDraw();
  });
  const finish = () => {
    if (!cur) return;
    const tiny = cur.a && Math.hypot(cur.b.x - cur.a.x, cur.b.y - cur.a.y) < 4;
    if (!tiny) { cur.done = performance.now(); strokes.push(cur); }
    cur = null;
    requestDraw();
  };
  cv.addEventListener('pointerup', finish);
  cv.addEventListener('pointercancel', finish);
  cv.addEventListener('wheel', (e) => {
    if (!enabled) return;
    cfg.size = Math.max(2, Math.min(30, cfg.size + (e.deltaY < 0 ? 1 : -1)));
  }, { passive: true });

  window.addEventListener('keydown', (e) => {
    if (textBox) return;
    if (e.key === 'Escape') api.send('draw:exit');
    else if (e.ctrlKey && (e.key === 'z' || e.key === 'Z')) { strokes.pop(); requestDraw(); }
    else if (e.key === 'Delete') { strokes = []; requestDraw(); }
  });

  api.on('draw:mode', ({ enabled: on }) => {
    enabled = !!on;
    document.body.classList.toggle('on', enabled);
    if (!enabled) { commitText(); finish(); }
  });
  api.on('draw:cmd', (c) => {
    if (!c) return;
    if (c.type === 'set') {
      cfg = { tool: c.tool || cfg.tool, color: c.color || cfg.color, size: c.size || cfg.size, fade: !!c.fade };
      document.body.classList.toggle('text', cfg.tool === 'text');
    } else if (c.type === 'undo') strokes.pop();
    else if (c.type === 'clear') { strokes = []; commitText(); }
    requestDraw();
  });

  /* ---------------------------------------------------------------------------
   * Live effects layer: click ripples, cursor spotlight, keystrokes, watermark.
   * Drawn on screen so the screen capture records them directly: the recorder
   * then never has to re-draw the video frame, keeping memory and CPU/GPU low.
   * ------------------------------------------------------------------------- */
  const fxCv = document.getElementById('fx');
  const fctx = fxCv.getContext('2d');
  let fx = { clickRipples: false, cursorHighlight: false, keystrokes: false, watermark: '', watermarkPos: 'bottom-right', originX: 0, originY: 0 };
  let cursor = null;
  let clicks = [];
  let keys = [];
  let fxRaf = 0;
  const RIPPLE_MS = 650;
  const KEY_SHOW = 1700;
  const KEY_FADE = 350;

  function sizeFx() {
    fxCv.width = Math.round(window.innerWidth * dpr);
    fxCv.height = Math.round(window.innerHeight * dpr);
    requestFx();
  }
  window.addEventListener('resize', sizeFx);

  function requestFx() {
    if (!fxRaf) fxRaf = requestAnimationFrame(drawFx);
  }

  function pushKey(k, now) {
    const last = keys[keys.length - 1];
    const fresh = last && now - last.t < 1600;
    if (k.typed !== null && k.typed !== undefined) {
      if (fresh && last.typing) { last.text = (last.text + k.typed).slice(-30); last.t = now; return; }
      keys.push(k.typed === ' ' ? { text: 'Space', typing: false, t: now } : { text: k.typed, typing: true, t: now });
    } else if (k.label === 'Backspace' && fresh && last.typing && last.text.length > 1) {
      last.text = last.text.slice(0, -1);
      last.t = now;
      return;
    } else {
      keys.push({ text: k.label, typing: false, t: now });
    }
    while (keys.length > 4) keys.shift();
  }

  function drawFx() {
    fxRaf = 0;
    const now = performance.now();
    const W = window.innerWidth;
    const H = window.innerHeight;
    const m = Math.min(W, H);
    fctx.setTransform(1, 0, 0, 1, 0, 0);
    fctx.clearRect(0, 0, fxCv.width, fxCv.height);
    fctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    let animating = false;

    if (fx.cursorHighlight && cursor) {
      fctx.beginPath();
      fctx.arc(cursor.x, cursor.y, 26, 0, Math.PI * 2);
      fctx.fillStyle = 'rgba(255, 210, 0, 0.28)';
      fctx.fill();
      fctx.lineWidth = 2;
      fctx.strokeStyle = 'rgba(255, 210, 0, 0.7)';
      fctx.stroke();
    }

    clicks = clicks.filter((c) => now - c.t < RIPPLE_MS);
    for (const c of clicks) {
      const t = (now - c.t) / RIPPLE_MS;
      const e = 1 - Math.pow(1 - t, 3);
      const col = c.button === 'right' ? '56, 189, 248' : c.button === 'middle' ? '163, 230, 53' : '255, 72, 110';
      fctx.beginPath();
      fctx.arc(c.x, c.y, 10 + 30 * e, 0, Math.PI * 2);
      fctx.fillStyle = `rgba(${col}, ${0.22 * (1 - t)})`;
      fctx.fill();
      fctx.lineWidth = 3.5;
      fctx.strokeStyle = `rgba(${col}, ${0.95 * (1 - t)})`;
      fctx.stroke();
      animating = true;
    }

    const vis = keys.filter((k) => now - k.t < KEY_SHOW);
    if (vis.length) {
      const fs = Math.max(14, Math.round(m * 0.034));
      fctx.save();
      fctx.font = `600 ${fs}px "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif`;
      fctx.textBaseline = 'middle';
      const padX = fs * 0.7;
      const ph = fs * 1.8;
      const gap = fs * 0.45;
      const widths = vis.map((k) => fctx.measureText(k.text).width + padX * 2);
      let x = (W - (widths.reduce((a, b) => a + b, 0) + gap * (vis.length - 1))) / 2;
      const y = H - ph - m * 0.05;
      vis.forEach((k, i) => {
        const age = now - k.t;
        fctx.globalAlpha = Math.max(0, Math.min(1, age > KEY_SHOW - KEY_FADE ? (KEY_SHOW - age) / KEY_FADE : 1));
        fctx.beginPath();
        fctx.roundRect(x, y, widths[i], ph, ph * 0.28);
        fctx.fillStyle = 'rgba(16, 16, 22, 0.86)';
        fctx.fill();
        fctx.lineWidth = Math.max(1, fs * 0.06);
        fctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
        fctx.stroke();
        fctx.fillStyle = '#fff';
        fctx.fillText(k.text, x + padX, y + ph / 2 + fs * 0.03);
        x += widths[i] + gap;
      });
      fctx.restore();
      animating = true;
    } else if (keys.length) {
      keys = [];
    }

    const wm = (fx.watermark || '').trim();
    if (wm) {
      const fs = Math.max(12, Math.round(m * 0.028));
      const pad = m * 0.035;
      const pos = fx.watermarkPos || 'bottom-right';
      fctx.save();
      fctx.font = `700 ${fs}px "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif`;
      fctx.textBaseline = pos.includes('top') ? 'top' : 'bottom';
      fctx.textAlign = pos.includes('left') ? 'left' : 'right';
      fctx.globalAlpha = 0.78;
      fctx.shadowColor = 'rgba(0,0,0,0.55)';
      fctx.shadowBlur = fs * 0.4;
      fctx.fillStyle = '#fff';
      fctx.fillText(wm, pos.includes('left') ? pad : W - pad, pos.includes('top') ? pad : H - pad);
      fctx.restore();
    }

    if (animating) requestFx();
  }

  api.on('fx:config', (c) => {
    fx = { ...fx, ...c };
    requestFx();
  });
  api.on('fx', (e) => {
    const now = performance.now();
    const p = { x: e.x - fx.originX, y: e.y - fx.originY };
    if (e.t === 'move') {
      cursor = p;
      if (fx.cursorHighlight) requestFx();
    } else if (e.t === 'click') {
      cursor = p;
      if (fx.clickRipples) { clicks.push({ ...p, t: now, button: e.button }); requestFx(); }
    } else if (e.t === 'key' && fx.keystrokes) {
      pushKey(e, now);
      requestFx();
    }
  });

  resize();
  sizeFx();
})();
