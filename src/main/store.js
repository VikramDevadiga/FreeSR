'use strict';
// Tiny JSON settings store with deep-merge + atomic, debounced writes.
const fs = require('fs');
const path = require('path');

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function deepMerge(base, patch) {
  if (!isObj(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isObj(v) && isObj(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

class Store {
  constructor(file, defaults) {
    this.file = file;
    this.defaults = defaults;
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
    this.data = deepMerge(structuredClone(defaults), saved);
    this.timer = null;
  }
  get() { return this.data; }
  set(patch) {
    this.data = deepMerge(this.data, patch);
    this.scheduleSave();
    return this.data;
  }
  reset() {
    this.data = structuredClone(this.defaults);
    this.scheduleSave();
    return this.data;
  }
  scheduleSave() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.saveNow(), 250);
  }
  saveNow() {
    clearTimeout(this.timer);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error('[store] save failed', e);
    }
  }
}

module.exports = { Store, deepMerge };
