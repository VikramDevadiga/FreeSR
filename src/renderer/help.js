/* FreeSR - "?" help tips with small animated previews of what a feature does.
 *
 * Markup: <button type="button" class="help" data-help="smartZoom">?</button>
 * Hover or focus the button to show the preview; Esc, scrolling or leaving hides it.
 * Previews are pure CSS animations (see "help tips" in styles.css) and read a few
 * live values from the settings UI, e.g. the zoom level or the watermark text.
 */
(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const val = (sel) => { const el = $(sel); return el ? el.value : ''; };
  const pad = (n) => String(n).padStart(2, '0');

  /* ------------------------------------------------------------ building blocks */
  // A small fake desktop: one app window with placeholder content, plus a taskbar.
  const DESK = `
    <div class="hp-desk">
      <div class="hp-win">
        <div class="hp-tb"><i></i><i></i><i class="x"></i></div>
        <div class="hp-body">
          <div class="hp-side"><b></b><b></b><b></b></div>
          <div class="hp-main"><b style="width:62%"></b><b style="width:88%"></b><b style="width:74%"></b><b style="width:46%"></b><em></em></div>
        </div>
      </div>
      <div class="hp-task"><span class="hp-tray"><i></i><i></i><i class="app"></i></span></div>
    </div>`;
  // Mouse pointer; its top-left corner is the tip, so left/top place the tip exactly.
  const CUR = (inner = '') => `<span class="hp-cur">${inner}<svg viewBox="0 0 24 24"><path d="M3 2v16.5l4.4-4.1 3.1 6.9 2.9-1.3-3.1-6.8h6.2z"/></svg></span>`;
  const WINDOW_NOTE = 'Shown in full-screen and region recordings, not when recording a single window.';

  /* --------------------------------------------------------------------- scenes */
  const SCENES = {
    zoom() {
      const z = Math.min(4, Math.max(1.1, Number(val('[data-setting="effects.zoomLevel"]')) || 1.8));
      return `<div class="hp-stage sc-zoom" style="--z:${z}">
        <div class="hp-cam">${DESK}<span class="hp-click"></span>${CUR()}</div>
        <span class="hp-tag">${+z.toFixed(2)}×</span>
      </div>`;
    },
    ripple: () => `<div class="hp-stage sc-ripple">${DESK}<span class="hp-ring r1"></span><span class="hp-ring r2"></span>${CUR()}</div>`,
    spot: () => `<div class="hp-stage sc-spot">${DESK}${CUR('<i class="hp-glow"></i>')}</div>`,
    keys: () => `<div class="hp-stage sc-keys">${DESK}
      <div class="hp-keys"><span class="k1">Ctrl + S</span><span class="k2">Hello</span><span class="k3">Enter</span></div>
    </div>`,
    bg() {
      const b = $('[data-setting="effects.background"] button.active');
      let vars = '--a:#7c5cff;--b:#ff4d8d;--c:#ffb86b'; // Aurora when none is picked
      if (b && b.dataset.value !== 'none') {
        const s = b.style;
        vars = `--a:${s.getPropertyValue('--a')};--b:${s.getPropertyValue('--b')};--c:${s.getPropertyValue('--c')}`;
      }
      return `<div class="hp-stage sc-bg" style="${esc(vars)}"><div class="hp-grad"></div><div class="hp-shot">${DESK}</div></div>`;
    },
    wm() {
      const text = val('[data-setting="effects.watermark"]').trim() || '@yourchannel';
      const pos = val('[data-setting="effects.watermarkPos"]') || 'bottom-right';
      return `<div class="hp-stage sc-wm">${DESK}<span class="hp-wm ${esc(pos)}">${esc(text)}</span></div>`;
    },
    noise() {
      // n = background noise, v = voice; heights in px
      const bars = [
        ['n', 4], ['n', 7], ['n', 3], ['n', 6], ['n', 5], ['v', 12], ['v', 20], ['v', 27], ['v', 18], ['v', 24], ['v', 14],
        ['n', 5], ['n', 3], ['n', 7], ['n', 4], ['v', 10], ['v', 22], ['v', 30], ['v', 25], ['v', 16], ['v', 9],
        ['n', 6], ['n', 3], ['n', 5], ['n', 4], ['n', 6],
      ];
      const lane = (on) => bars.map(([k, h], i) =>
        `<i class="${k}" style="height:${on && k === 'n' ? 2 : h}px;animation-delay:-${(i * 0.13).toFixed(2)}s"></i>`).join('');
      return `<div class="hp-stage sc-wave">
        <div class="hp-lane"><span>Off</span><div class="hp-bars">${lane(false)}</div></div>
        <div class="hp-lane"><span>On</span><div class="hp-bars on">${lane(true)}</div></div>
      </div>`;
    },
    echo: () => `<div class="hp-stage sc-echo">
      <div class="hp-node"><span><svg><use href="#i-volume"/></svg></span><small>Speakers</small></div>
      <div class="hp-flow"><i></i><i></i><i></i><b></b></div>
      <div class="hp-node"><span><svg><use href="#i-mic"/></svg></span><small>Mic</small></div>
    </div>`,
    hideUi: () => `<div class="hp-stage sc-split">
      <figure><div class="hp-mini"><div class="hp-scale">${DESK}<div class="hp-ctl"><i></i>00:12<b></b></div></div></div><figcaption>On your screen</figcaption></figure>
      <figure><div class="hp-mini"><div class="hp-scale">${DESK}</div></div><figcaption>In the recording</figcaption></figure>
    </div>`,
    tray: () => `<div class="hp-stage sc-tray">${DESK}${CUR()}</div>`,
    file() {
      const d = new Date();
      const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
      // same substitution and clean-up as makeBaseName() in main.js
      const name = val('[data-setting="fileNameTemplate"]').replace(/\{date\}/g, date).replace(/\{time\}/g, time)
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 180) || `FreeSR ${date} ${time}`;
      const fmt = $('[data-setting="capture.format"] button.active');
      const ext = fmt ? fmt.dataset.value : 'mp4';
      return `<div class="hp-file"><span class="hp-file-ic"><svg><use href="#i-film"/></svg></span><span class="hp-file-name">${esc(name)}.${esc(ext)}</span></div>
        <div class="hp-tokens"><code>{date}</code><span>${date}</span><code>{time}</code><span>${time}</span></div>`;
    },
  };

  /* ---------------------------------------------------------------- help texts */
  const HELP = {
    smartZoom: {
      title: 'Smart zoom', scene: 'zoom',
      text: 'When you left-click, the video zooms in on that spot and follows your cursor. It zooms back out after about 3 seconds without clicks or typing. The slider sets how far it zooms.',
      note: WINDOW_NOTE,
    },
    clickRipples: {
      title: 'Click ripples', scene: 'ripple',
      text: 'Each click shows a ring that grows and fades at the cursor. Left clicks are pink, right clicks blue and middle clicks green.',
      note: WINDOW_NOTE,
    },
    cursorHighlight: {
      title: 'Cursor spotlight', scene: 'spot',
      text: 'Puts a soft yellow circle around your cursor so viewers can follow it on a busy screen.',
      note: WINDOW_NOTE,
    },
    keystrokes: {
      title: 'Show keystrokes', scene: 'keys',
      text: 'Shows the keys you press as labels at the bottom of the video. Shortcuts appear as "Ctrl + S" and typed letters are grouped into words.',
      note: 'Everything you type is shown, including passwords. Turn this off before signing in to anything.', warn: true,
    },
    background: {
      title: 'Background', scene: 'bg',
      text: 'Places your recording on a gradient backdrop with rounded corners and a soft shadow. The preview uses the color you picked.',
    },
    watermark: {
      title: 'Watermark', scene: 'wm',
      text: 'Stamps your text, like a name or link, in a corner of every frame. Pick the corner from the menu. Leave the text empty for no watermark.',
    },
    noiseSuppression: {
      title: 'Noise suppression', scene: 'noise',
      text: 'Filters steady background noise, like fans, hum and hiss, out of your microphone. It also evens out your mic volume.',
    },
    echoCancellation: {
      title: 'Echo cancellation', scene: 'echo',
      text: 'Tries to remove sound from your speakers that your mic picks back up, so it isn\'t recorded twice. Headphones avoid the problem entirely.',
    },
    hideUi: {
      title: 'Hide controls from recordings', scene: 'hideUi',
      text: 'FreeSR\'s control bar and window stay visible to you but are left out of the recording.',
      note: 'While you record, other screen capture and screen sharing apps can\'t see them either.',
    },
    closeToTray: {
      title: 'Keep running in tray', scene: 'tray',
      text: 'Closing the window keeps FreeSR running in the system tray, so your hotkeys keep working. Click the tray icon to bring it back, or right-click it to quit.',
    },
    fileName: {
      title: 'File name', scene: 'file',
      text: '{date} and {time} are filled in when the recording is saved. This is how your next recording will be named:',
      note: 'Screenshots are always named "Screenshot {date} {time}".',
    },
  };

  /* ------------------------------------------------------------------- popover */
  const pop = document.createElement('div');
  pop.className = 'help-pop';
  pop.id = 'helpPop';
  pop.setAttribute('role', 'tooltip');
  document.body.appendChild(pop);

  let current = null;
  let showTimer = 0;
  let hideTimer = 0;

  function open(btn) {
    const h = HELP[btn.dataset.help];
    if (!h) return;
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    if (current === btn && pop.classList.contains('show')) return;
    if (current) current.classList.remove('open');
    current = btn;
    btn.classList.add('open');
    const preview = SCENES[h.scene] ? SCENES[h.scene]() : '';
    const note = h.note ? `<p class="hp-note${h.warn ? ' warn' : ''}"><svg><use href="#i-info"/></svg><span>${esc(h.note)}</span></p>` : '';
    // the file-name preview reads best under its sentence, the animated stages above the text
    pop.innerHTML = h.scene === 'file'
      ? `<h4>${esc(h.title)}</h4><p>${esc(h.text)}</p>${preview}${note}`
      : `${preview}<h4>${esc(h.title)}</h4><p>${esc(h.text)}</p>${note}`;
    place(btn);
    pop.classList.add('show');
  }

  function close() {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    pop.classList.remove('show');
    if (current) current.classList.remove('open');
    current = null;
  }

  function place(btn) {
    const r = btn.getBoundingClientRect();
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    const gap = 8;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    let x = r.left + r.width / 2 - w / 2;
    x = Math.max(gap, Math.min(x, vw - w - gap));
    let y = r.bottom + gap;
    let below = true;
    if (y + h > vh - gap && r.top - gap - h >= gap) { y = r.top - gap - h; below = false; }
    y = Math.max(gap, Math.min(y, vh - h - gap));
    pop.style.left = `${Math.round(x)}px`;
    pop.style.top = `${Math.round(y)}px`;
    pop.classList.toggle('above', !below);
  }

  /* -------------------------------------------------------------------- wiring */
  for (const btn of document.querySelectorAll('.help[data-help]')) {
    const h = HELP[btn.dataset.help];
    if (!h) continue;
    btn.type = 'button';
    btn.setAttribute('aria-label', `About ${h.title}`);
    btn.setAttribute('aria-describedby', 'helpPop');
  }

  document.addEventListener('mouseover', (e) => {
    const btn = e.target.closest && e.target.closest('.help[data-help]');
    if (!btn) return;
    clearTimeout(hideTimer);
    if (btn === current) return;
    clearTimeout(showTimer);
    // short delay so sweeping the mouse across the card doesn't flash popovers
    showTimer = setTimeout(() => open(btn), current ? 0 : 150);
  });
  document.addEventListener('mouseout', (e) => {
    const btn = e.target.closest && e.target.closest('.help[data-help]');
    if (!btn || btn.contains(e.relatedTarget)) return;
    clearTimeout(showTimer);
    // stays open while the button has keyboard focus; a mouse click's focus doesn't pin it
    if (btn === current && !btn.matches(':focus-visible')) hideTimer = setTimeout(close, 120);
  });
  document.addEventListener('focusin', (e) => {
    const btn = e.target.closest && e.target.closest('.help[data-help]');
    if (btn && btn.matches(':focus-visible')) open(btn);
  });
  document.addEventListener('focusout', (e) => {
    if (e.target === current) close();
  });
  // Clicking "?" must not toggle the checkbox of a surrounding <label>, nor bubble to row handlers.
  document.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('.help[data-help]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    open(btn);
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && current) close(); }, true);
  window.addEventListener('scroll', () => { if (current) close(); }, true);
  window.addEventListener('resize', () => { if (current) close(); });
  window.addEventListener('blur', () => { if (current) close(); });
})();
