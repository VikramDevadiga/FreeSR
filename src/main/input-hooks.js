'use strict';
// Global mouse-click + keystroke hooks (used for click ripples, keystroke
// overlay and smart zoom). Optional: the app works without uiohook-napi.
let uio = null;
let loadTried = false;
let running = false;
let handlers = null;
let codeToName = null;

function load() {
  if (loadTried) return uio;
  loadTried = true;
  try {
    uio = require('uiohook-napi');
    codeToName = {};
    for (const [name, code] of Object.entries(uio.UiohookKey)) codeToName[code] = name;
  } catch (e) {
    console.warn('[hooks] uiohook-napi unavailable:', e.message);
    uio = null;
  }
  return uio;
}

const LABELS = {
  Space: 'Space', Enter: 'Enter', NumpadEnter: 'Enter', Backspace: 'Backspace', Tab: 'Tab', Escape: 'Esc',
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Delete: 'Del', Insert: 'Ins',
  Home: 'Home', End: 'End', PageUp: 'PgUp', PageDown: 'PgDn', CapsLock: 'Caps Lock', PrintScreen: 'PrtSc',
  NumLock: 'Num Lock', ScrollLock: 'Scroll Lock',
};
const CHARS = {
  Semicolon: ';', Equal: '=', Comma: ',', Minus: '-', Period: '.', Slash: '/', Backquote: '`',
  BracketLeft: '[', Backslash: '\\', BracketRight: ']', Quote: "'",
  NumpadMultiply: '*', NumpadAdd: '+', NumpadSubtract: '-', NumpadDecimal: '.', NumpadDivide: '/',
};
const SHIFTED = {
  1: '!', 2: '@', 3: '#', 4: '$', 5: '%', 6: '^', 7: '&', 8: '*', 9: '(', 0: ')',
  ';': ':', '=': '+', ',': '<', '-': '_', '.': '>', '/': '?', '`': '~', '[': '{', '\\': '|', ']': '}', "'": '"',
};
const MODIFIERS = new Set(['Ctrl', 'CtrlRight', 'Alt', 'AltRight', 'Shift', 'ShiftRight', 'Meta', 'MetaRight']);

function describeKey(e) {
  const name = codeToName[e.keycode];
  if (!name || MODIFIERS.has(name)) return null;
  const mods = { ctrl: !!e.ctrlKey, alt: !!e.altKey, shift: !!e.shiftKey, meta: !!e.metaKey };
  let char = null;
  if (/^[A-Z]$/.test(name)) char = mods.shift ? name : name.toLowerCase();
  else if (/^\d$/.test(name)) char = mods.shift ? SHIFTED[name] : name;
  else if (/^Numpad\d$/.test(name)) char = name.slice(-1);
  else if (CHARS[name]) char = mods.shift && SHIFTED[CHARS[name]] ? SHIFTED[CHARS[name]] : CHARS[name];
  else if (name === 'Space') char = ' ';

  const combo = mods.ctrl || mods.alt || mods.meta;
  let label = LABELS[name] || (/^F\d+$/.test(name) ? name : null) || (char ? char.toUpperCase() : name);
  if (/^[A-Z]$/.test(name)) label = name;
  const parts = [];
  if (mods.ctrl) parts.push('Ctrl');
  if (mods.alt) parts.push('Alt');
  if (mods.shift && (combo || !char)) parts.push('Shift');
  if (mods.meta) parts.push('Win');
  parts.push(label);
  return {
    typed: !combo && char !== null ? char : null, // plain typing -> appended to a running string
    label: parts.join(' + '),
  };
}

function available() { return !!load(); }

function start(h) {
  if (!load()) return false;
  handlers = h;
  if (running) return true;
  uio.uIOhook.on('mousedown', (e) => {
    if (handlers && handlers.onClick) handlers.onClick(e.button === 2 ? 'right' : e.button === 3 ? 'middle' : 'left');
  });
  uio.uIOhook.on('keydown', (e) => {
    if (!handlers || !handlers.onKey) return;
    const k = describeKey(e);
    if (k) handlers.onKey(k);
  });
  try {
    uio.uIOhook.start();
    running = true;
  } catch (e) {
    console.warn('[hooks] start failed', e);
    uio.uIOhook.removeAllListeners('mousedown');
    uio.uIOhook.removeAllListeners('keydown');
    return false;
  }
  return true;
}

function stop() {
  handlers = null;
  if (!running || !uio) return;
  uio.uIOhook.removeAllListeners('mousedown');
  uio.uIOhook.removeAllListeners('keydown');
  try { uio.uIOhook.stop(); } catch { /* ignore */ }
  running = false;
}

module.exports = { available, start, stop };
