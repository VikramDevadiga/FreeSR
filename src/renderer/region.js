/* FreeSR - region selector (recording area + screenshot snipping) */
(() => {
  'use strict';
  const api = window.freesr;
  const $ = (s) => document.querySelector(s);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  let W = window.innerWidth;
  let H = window.innerHeight;
  let sf = 1;
  let mode = 'record';
  let rect = null; // {x,y,w,h} in DIP
  let drag = null;
  let aspect = 0;
  const MIN = 24;

  const sel = $('#sel');
  const tb = $('#toolbar');

  api.on('region:init', (d) => {
    W = d.width || window.innerWidth;
    H = d.height || window.innerHeight;
    sf = d.scaleFactor || 1;
    mode = d.mode;
    if (d.imageDataUrl) document.body.style.backgroundImage = `url("${d.imageDataUrl}")`;
    if (mode === 'screenshot') {
      $('#ok').textContent = 'Capture';
      tb.classList.add('shot');
      $('#hintTitle').textContent = 'Drag to select what to capture';
      $('#full').textContent = 'Whole screen';
    }
    if (d.last && mode === 'record') {
      rect = fit({ x: d.last.x, y: d.last.y, w: d.last.width, h: d.last.height });
    }
    render();
  });

  function fit(r) {
    const w = clamp(r.w, MIN, W);
    const h = clamp(r.h, MIN, H);
    return { x: clamp(r.x, 0, W - w), y: clamp(r.y, 0, H - h), w, h };
  }

  function render() {
    const has = !!rect;
    $('#shade').style.display = has ? 'none' : 'block';
    $('#hint').style.display = has || drag ? 'none' : 'block';
    sel.style.display = has ? 'block' : 'none';
    tb.style.display = has && !drag ? 'flex' : 'none';
    if (!has) return;
    sel.style.left = `${rect.x}px`;
    sel.style.top = `${rect.y}px`;
    sel.style.width = `${rect.w}px`;
    sel.style.height = `${rect.h}px`;
    const dims = $('#dims');
    dims.textContent = `${Math.round(rect.w * sf)} × ${Math.round(rect.h * sf)}`;
    dims.style.top = rect.y < 34 ? '6px' : '-30px';
    dims.style.left = rect.y < 34 ? '6px' : '0';
    if (tb.style.display !== 'none') {
      const tw = tb.offsetWidth;
      const th = tb.offsetHeight;
      let tx = clamp(rect.x + rect.w - tw, 8, W - tw - 8);
      let ty = rect.y + rect.h + 10;
      if (ty + th > H - 8) ty = rect.y - th - 10;
      if (ty < 8) { ty = rect.y + rect.h - th - 10; tx = clamp(rect.x + rect.w - tw - 10, 8, W - tw - 8); }
      tb.style.left = `${tx}px`;
      tb.style.top = `${ty}px`;
    }
  }

  function guides(x, y) {
    const show = !rect || drag;
    $('#gx').style.display = $('#gy').style.display = show ? 'block' : 'none';
    if (!show) return;
    $('#gx').style.left = `${x}px`;
    $('#gy').style.top = `${y}px`;
  }

  function applyAspect(r, anchor) {
    if (!aspect) return r;
    const out = { ...r };
    if (anchor === 'n' || anchor === 's') out.w = out.h * aspect;
    else out.h = out.w / aspect;
    if (anchor && anchor.includes('n')) out.y = r.y + r.h - out.h;
    if (anchor && anchor.includes('w')) out.x = r.x + r.w - out.w;
    return out;
  }

  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || tb.contains(e.target)) return;
    const p = { x: e.clientX, y: e.clientY };
    const handle = e.target.closest('.h');
    document.body.setPointerCapture(e.pointerId);
    if (handle && rect) drag = { type: 'resize', h: handle.dataset.h, p, r: { ...rect } };
    else if (rect && e.target.closest('#sel')) drag = { type: 'move', p, r: { ...rect } };
    else { drag = { type: 'new', p }; rect = { x: p.x, y: p.y, w: 0, h: 0 }; }
    render();
  });

  document.addEventListener('pointermove', (e) => {
    guides(e.clientX, e.clientY);
    if (!drag) return;
    const dx = e.clientX - drag.p.x;
    const dy = e.clientY - drag.p.y;
    if (drag.type === 'new') {
      let w = Math.abs(dx);
      let h = Math.abs(dy);
      if (aspect) h = w / aspect;
      rect = {
        x: dx < 0 ? drag.p.x - w : drag.p.x,
        y: (aspect ? (dy < 0 ? -1 : 1) : Math.sign(dy) || 1) < 0 ? drag.p.y - h : drag.p.y,
        w, h,
      };
      rect.x = clamp(rect.x, 0, W);
      rect.y = clamp(rect.y, 0, H);
      rect.w = Math.min(rect.w, W - rect.x);
      rect.h = Math.min(rect.h, H - rect.y);
    } else if (drag.type === 'move') {
      rect = { ...drag.r, x: clamp(drag.r.x + dx, 0, W - drag.r.w), y: clamp(drag.r.y + dy, 0, H - drag.r.h) };
    } else {
      const r = { ...drag.r };
      const h = drag.h;
      if (h.includes('e')) r.w = Math.max(MIN, drag.r.w + dx);
      if (h.includes('s')) r.h = Math.max(MIN, drag.r.h + dy);
      if (h.includes('w')) { r.w = Math.max(MIN, drag.r.w - dx); r.x = drag.r.x + drag.r.w - r.w; }
      if (h.includes('n')) { r.h = Math.max(MIN, drag.r.h - dy); r.y = drag.r.y + drag.r.h - r.h; }
      rect = applyAspect(r, h);
      rect.x = Math.max(0, rect.x);
      rect.y = Math.max(0, rect.y);
      rect.w = Math.min(rect.w, W - rect.x);
      rect.h = Math.min(rect.h, H - rect.y);
    }
    render();
  });

  document.addEventListener('pointerup', () => {
    if (!drag) return;
    const wasNew = drag.type === 'new';
    drag = null;
    guides(0, 0);
    if (rect && (rect.w < 6 || rect.h < 6)) {
      // a click without dragging: in screenshot mode capture the whole screen
      rect = null;
      if (wasNew && mode === 'screenshot') { confirm({ x: 0, y: 0, w: W, h: H }); return; }
    } else if (rect) {
      rect = fit(rect);
    }
    render();
  });

  sel.addEventListener('dblclick', () => confirm());

  function confirm(r = rect) {
    if (!r) r = { x: 0, y: 0, w: W, h: H };
    r = fit(r);
    api.send('region:result', { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.w), height: Math.round(r.h) });
  }
  function cancel() { api.send('region:result', null); }

  $('#ok').onclick = () => confirm();
  $('#cancel').onclick = cancel;
  $('#full').onclick = () => confirm({ x: 0, y: 0, w: W, h: H });
  $('#aspect').addEventListener('change', (e) => {
    const v = e.target.value;
    if (v.startsWith('fix:')) {
      const [pw, ph] = v.slice(4).split('x').map(Number);
      aspect = 0;
      let w = pw / sf;
      let h = ph / sf;
      if (w > W || h > H) { const k = Math.min(W / w, H / h); w *= k; h *= k; }
      const cx = rect ? rect.x + rect.w / 2 : W / 2;
      const cy = rect ? rect.y + rect.h / 2 : H / 2;
      rect = fit({ x: cx - w / 2, y: cy - h / 2, w, h });
    } else if (v === 'free') {
      aspect = 0;
    } else {
      const [a, b] = v.split(':').map(Number);
      aspect = a / b;
      if (rect) {
        const cx = rect.x + rect.w / 2;
        const cy = rect.y + rect.h / 2;
        let w = rect.w;
        let h = w / aspect;
        if (h > H) { h = H * 0.9; w = h * aspect; }
        if (w > W) { w = W * 0.9; h = w / aspect; }
        rect = fit({ x: cx - w / 2, y: cy - h / 2, w, h });
      }
    }
    render();
    e.target.blur();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    else if (e.key === 'Enter') { e.preventDefault(); confirm(); }
    else if (rect && e.key.startsWith('Arrow')) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (e.ctrlKey) rect = fit({ ...rect, w: rect.w + d[0], h: rect.h + d[1] });
      else rect = fit({ ...rect, x: rect.x + d[0], y: rect.y + d[1] });
      render();
    }
  });

  render();
})();
