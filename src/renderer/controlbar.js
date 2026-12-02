/* FreeSR - floating recording control bar */
(() => {
  'use strict';
  const api = window.freesr;
  const $ = (s) => document.querySelector(s);
  const COLORS = ['#ff3b5c', '#ffd60a', '#32d74b', '#0a84ff', '#ffffff'];
  const SIZES = { s: 3, m: 6, l: 12 };

  let st = { state: 'recording', elapsedMs: 0, since: Date.now(), drawing: false };
  let draw = { tool: 'pen', color: COLORS[0], size: 'm', fade: false };
  try { draw = { ...draw, ...JSON.parse(localStorage.getItem('freesr-draw') || '{}') }; } catch { /* ignore */ }

  const act = (type, extra = {}) => api.send('bar:action', { type, ...extra });
  const pad = (n) => String(n).padStart(2, '0');
  function fmt(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    return h ? `${h}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
  }

  function sendDraw() {
    try { localStorage.setItem('freesr-draw', JSON.stringify(draw)); } catch { /* ignore */ }
    act('draw', { payload: { type: 'set', tool: draw.tool, color: draw.color, size: SIZES[draw.size], fade: draw.fade } });
    renderTools();
  }

  function renderTools() {
    document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === draw.tool));
    document.querySelectorAll('.color').forEach((b) => b.classList.toggle('active', b.dataset.c === draw.color));
    document.querySelectorAll('.size').forEach((b) => b.classList.toggle('active', b.dataset.s === draw.size));
    $('#fadeBtn').classList.toggle('on', draw.fade);
  }

  function hk(name) { return st.hotkeys && st.hotkeys[name] ? ` (${st.hotkeys[name]})` : ''; }

  function render() {
    const paused = st.state === 'paused';
    $('#status').classList.toggle('paused', paused);
    $('#pause').innerHTML = `<svg><use href="#i-${paused ? 'play' : 'pause'}"/></svg>`;
    $('#pause').title = (paused ? 'Resume' : 'Pause') + hk('togglePause');
    $('#stop').title = `Stop and save${hk('toggleRecord')}`;
    $('#draw').title = `Draw on screen${hk('toggleDraw')}`;
    $('#draw').classList.toggle('on', !!st.drawing);
    $('#draw').disabled = !st.canDraw;
    $('#mic').hidden = !st.hasMic;
    $('#mic').classList.toggle('muted', !!st.micMuted);
    $('#mic').innerHTML = `<svg><use href="#i-${st.micMuted ? 'micoff' : 'mic'}"/></svg>`;
    $('#mic').title = st.micMuted ? 'Unmute microphone' : 'Mute microphone';
    $('#tools').hidden = !st.drawing;
    $('#wrap').classList.toggle('up', !!st.anchorBottom);
    tick();
  }

  function tick() {
    const ms = st.elapsedMs + (st.state === 'recording' ? Date.now() - st.since : 0);
    $('#time').textContent = fmt(Math.max(0, ms));
  }

  // build colour + size pickers
  COLORS.forEach((c) => {
    const b = document.createElement('button');
    b.className = 'color';
    b.dataset.c = c;
    b.style.background = c;
    b.style.setProperty('--c', c);
    b.onclick = () => { draw.color = c; sendDraw(); };
    $('#colors').appendChild(b);
  });
  Object.entries({ s: 5, m: 9, l: 14 }).forEach(([k, px]) => {
    const b = document.createElement('button');
    b.className = 'size';
    b.dataset.s = k;
    b.title = { s: 'Thin', m: 'Medium', l: 'Thick' }[k];
    b.innerHTML = `<span style="width:${px}px;height:${px}px"></span>`;
    b.onclick = () => { draw.size = k; sendDraw(); };
    $('#sizes').appendChild(b);
  });
  document.querySelectorAll('[data-tool]').forEach((b) => { b.onclick = () => { draw.tool = b.dataset.tool; sendDraw(); }; });
  $('#fadeBtn').onclick = () => { draw.fade = !draw.fade; sendDraw(); };
  $('#undoBtn').onclick = () => act('draw', { payload: { type: 'undo' } });
  $('#clearBtn').onclick = () => act('draw', { payload: { type: 'clear' } });

  $('#pause').onclick = () => act(st.state === 'paused' ? 'resume' : 'pause');
  $('#stop').onclick = () => act('stop');
  $('#draw').onclick = () => act('toggleDraw');
  $('#mic').onclick = () => act('toggleMic');
  let confirmTimer = null;
  $('#discard').onclick = () => {
    const b = $('#discard');
    if (b.classList.contains('confirm')) {
      clearTimeout(confirmTimer);
      act('discard');
      return;
    }
    b.classList.add('confirm');
    b.innerHTML = '<span>Discard?</span>';
    confirmTimer = setTimeout(() => {
      b.classList.remove('confirm');
      b.innerHTML = '<svg><use href="#i-trash"/></svg>';
    }, 3000);
  };

  api.on('bar:state', (s) => {
    const wasDrawing = !!st.drawing;
    st = s;
    if (!!s.drawing !== wasDrawing) {
      act('expand', { expanded: !!s.drawing });
      if (s.drawing) sendDraw();
    }
    render();
  });

  renderTools();
  render();
  setInterval(tick, 250);
})();
