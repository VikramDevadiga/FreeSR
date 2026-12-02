'use strict';
// Secure bridge between renderer windows and the main process (whitelisted channels only).
const { contextBridge, ipcRenderer } = require('electron');

const INVOKE = new Set([
  'sources:get', 'displays:get', 'capture:set-pending', 'region:select', 'rec:before-start', 'rec:open',
  'rec:chunk', 'rec:finish', 'rec:discard', 'screenshot:take', 'library:list', 'library:thumb',
  'library:filmstrip', 'library:probe', 'library:rename', 'library:delete', 'library:reveal', 'library:open',
  'library:open-folder', 'export:run', 'export:cancel', 'frame:save', 'settings:get', 'settings:set',
  'settings:reset', 'hotkeys:suspend', 'dialog:folder', 'app:info',
]);
const SEND = new Set([
  'rec:state', 'bar:action', 'region:result', 'countdown:cancel', 'draw:exit', 'win:titlebar', 'win:show',
  'selftest:reply', 'fx:inject',
]);
const ON = new Set([
  'cmd', 'fx', 'fx:config', 'win:visible', 'rec:finalize-progress', 'export:progress', 'screenshot:taken', 'toast', 'open-editor',
  'selftest:nav', 'selftest:record', 'bar:state', 'region:init', 'countdown:init', 'draw:mode', 'draw:cmd',
]);

contextBridge.exposeInMainWorld('freesr', {
  platform: process.platform,
  invoke: (ch, ...args) => (INVOKE.has(ch) ? ipcRenderer.invoke(ch, ...args) : Promise.reject(new Error(`Blocked channel: ${ch}`))),
  send: (ch, ...args) => { if (SEND.has(ch)) ipcRenderer.send(ch, ...args); },
  on: (ch, fn) => {
    if (!ON.has(ch)) return () => {};
    const h = (_e, ...a) => fn(...a);
    ipcRenderer.on(ch, h);
    return () => ipcRenderer.removeListener(ch, h);
  },
});
