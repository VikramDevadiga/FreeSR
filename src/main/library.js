'use strict';
// Recordings library: scans the output folder, caches metadata and thumbnails.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const ff = require('./ffmpeg');

const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mkv', '.gif', '.mov', '.mp3', '.png', '.jpg']);

class Library {
  constructor(cacheDir) {
    this.cacheDir = cacheDir;
    this.thumbDir = path.join(cacheDir, 'thumbs');
    this.cacheFile = path.join(cacheDir, 'library-cache.json');
    fs.mkdirSync(this.thumbDir, { recursive: true });
    try { this.cache = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')); } catch { this.cache = {}; }
    this.saveTimer = null;
  }

  key(file, st) { return `${file}|${st.size}|${Math.round(st.mtimeMs)}`; }
  hash(s) { return crypto.createHash('sha1').update(s).digest('hex').slice(0, 20); }

  persist() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      fsp.writeFile(this.cacheFile, JSON.stringify(this.cache)).catch(() => {});
    }, 500);
  }

  async meta(file, st) {
    const k = this.key(file, st);
    if (this.cache[k]) return this.cache[k];
    const info = (await ff.probe(file)) || {};
    const m = { duration: info.duration || 0, width: info.width || 0, height: info.height || 0, vcodec: info.vcodec, acodec: info.acodec };
    this.cache[k] = m;
    this.persist();
    return m;
  }

  async list(dirs) {
    const files = [];
    // recordings and screenshots may share one folder: scan it only once
    const unique = new Map(dirs.filter(Boolean).map((d) => [path.resolve(d).toLowerCase(), d]));
    for (const dir of unique.values()) {
      let names = [];
      try { names = await fsp.readdir(dir); } catch { continue; }
      for (const name of names) {
        const ext = path.extname(name).toLowerCase();
        if (!VIDEO_EXTS.has(ext) || name.startsWith('.freesr-')) continue;
        const full = path.join(dir, name);
        try {
          const st = await fsp.stat(full);
          if (!st.isFile()) continue;
          files.push({ full, st, ext });
        } catch { /* vanished */ }
      }
    }
    // probe with limited concurrency
    const out = [];
    let i = 0;
    const worker = async () => {
      while (i < files.length) {
        const f = files[i++];
        const m = await this.meta(f.full, f.st);
        out.push({
          path: f.full,
          fileUrl: pathToFileURL(f.full).href,
          name: path.basename(f.full, f.ext),
          ext: f.ext.slice(1),
          size: f.st.size,
          mtime: f.st.mtimeMs,
          ...m,
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));
    out.sort((a, b) => b.mtime - a.mtime);
    return out;
  }

  async thumb(file) {
    const st = await fsp.stat(file);
    const out = path.join(this.thumbDir, this.hash(this.key(file, st)) + '.jpg');
    if (!fs.existsSync(out)) {
      if (path.extname(file).toLowerCase() === '.mp3') return null;
      const m = await this.meta(file, st);
      const at = m.duration > 3 ? Math.min(2, m.duration / 3) : 0;
      try { await ff.thumbnail(file, out, at); } catch {
        try { await ff.thumbnail(file, out, 0); } catch { return null; }
      }
    }
    return pathToFileURL(out).href + '?v=' + Math.round(st.mtimeMs);
  }

  async filmstrip(file, count = 14) {
    const st = await fsp.stat(file);
    const out = path.join(this.thumbDir, this.hash(this.key(file, st) + '|strip' + count) + '.jpg');
    if (!fs.existsSync(out)) {
      const m = await this.meta(file, st);
      if (!m.duration) return null;
      try { await ff.filmstrip(file, out, m.duration, count); } catch { return null; }
    }
    return pathToFileURL(out).href;
  }
}

module.exports = { Library, VIDEO_EXTS };
