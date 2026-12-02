// Generates FreeSR PNG icons with a tiny pure-Node PNG encoder (no deps).
// Output: assets/icon.png (256), assets/tray.png (32), assets/tray-rec.png (32)
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', 'assets');
fs.mkdirSync(OUT, { recursive: true });

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePNG(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const mix = (a, b, t) => a + (b - a) * t;
// Signed distance to a rounded box centred at 0
function sdRoundBox(px, py, hw, hh, r) {
  const qx = Math.abs(px) - hw + r, qy = Math.abs(py) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
// Composite src (premultiplied-ish simple over) onto dst pixel
function over(dst, i, r, g, b, a) {
  const da = dst[i + 3] / 255;
  const oa = a + da * (1 - a);
  if (oa <= 0) return;
  dst[i] = (r * a + dst[i] * da * (1 - a)) / oa;
  dst[i + 1] = (g * a + dst[i + 1] * da * (1 - a)) / oa;
  dst[i + 2] = (b * a + dst[i + 2] * da * (1 - a)) / oa;
  dst[i + 3] = oa * 255;
}

function drawIcon(size, { recording = false, tray = false } = {}) {
  const buf = Buffer.alloc(size * size * 4);
  const S = 4; // supersampling
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      // accumulate coverage for each layer
      let bgCov = 0, ringCov = 0, dotCov = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const u = (x + (sx + 0.5) / S) / size * 2 - 1;
        const v = (y + (sy + 0.5) / S) / size * 2 - 1;
        if (!tray && sdRoundBox(u, v, 0.94, 0.94, 0.42) <= 0) bgCov++;
        const d = Math.hypot(u, v);
        const ringR = tray ? 0.78 : 0.56, ringW = tray ? 0.13 : 0.085;
        if (Math.abs(d - ringR) <= ringW) ringCov++;
        if (d <= (tray ? 0.42 : 0.3)) dotCov++;
      }
      const n = S * S;
      const ty = y / size;
      if (bgCov) {
        // deep indigo -> near black vertical gradient
        over(buf, i, mix(36, 14, ty), mix(30, 14, ty), mix(66, 22, ty), bgCov / n);
      }
      if (ringCov) {
        const tx = x / size;
        // ring gradient violet -> coral
        const r = recording ? 255 : mix(124, 255, tx), g = recording ? 70 : mix(92, 77, tx), b = recording ? 90 : mix(255, 120, tx);
        over(buf, i, r, g, b, ringCov / n);
      }
      if (dotCov) {
        over(buf, i, 255, recording ? 40 : 59, recording ? 60 : 92, dotCov / n);
      }
    }
  }
  return encodePNG(size, size, buf);
}

fs.writeFileSync(path.join(OUT, 'icon.png'), drawIcon(256));
fs.writeFileSync(path.join(OUT, 'icon-64.png'), drawIcon(64));
fs.writeFileSync(path.join(OUT, 'tray.png'), drawIcon(32, { tray: true }));
fs.writeFileSync(path.join(OUT, 'tray-rec.png'), drawIcon(32, { tray: true, recording: true }));
console.log('Icons written to', OUT);
