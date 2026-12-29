'use strict';
// ffmpeg helpers: probing, recording finalisation (remux/transcode), exports,
// thumbnails and filmstrips. Uses the static binary shipped by ffmpeg-static.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

let FFMPEG = null;
try {
  FFMPEG = require('ffmpeg-static');
  // Inside a packaged app the binary lives in app.asar.unpacked
  if (FFMPEG) FFMPEG = FFMPEG.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  if (FFMPEG && !fs.existsSync(FFMPEG)) FFMPEG = null;
} catch { FFMPEG = null; }

const available = () => !!FFMPEG;

function parseTime(h, m, s) { return (+h) * 3600 + (+m) * 60 + parseFloat(s); }

function tail(text, lines = 6) {
  return String(text || '').trim().split(/\r?\n/).slice(-lines).join('\n');
}

/**
 * Run ffmpeg. Returns { promise, cancel }.
 * opts.duration (seconds) + opts.onProgress(0..1) enable progress reporting.
 */
function run(args, opts = {}) {
  if (!FFMPEG) {
    return { promise: Promise.reject(new Error('ffmpeg binary not found')), cancel() {} };
  }
  let proc = null;
  let cancelled = false;
  const promise = new Promise((resolve, reject) => {
    proc = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-y', ...args], { windowsHide: true });
    let err = '';
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      err += s;
      if (err.length > 400000) err = err.slice(-200000);
      if (opts.onProgress && opts.duration > 0) {
        const re = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/g;
        let m, last = null;
        while ((m = re.exec(s))) last = m;
        if (last) opts.onProgress(Math.max(0, Math.min(1, parseTime(last[1], last[2], last[3]) / opts.duration)));
      }
    });
    proc.stdout.on('data', () => {});
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) {
        if (opts.onProgress) opts.onProgress(1);
        resolve({ stderr: err });
      } else {
        const e = new Error(cancelled ? 'Cancelled' : `ffmpeg failed (code ${code}):\n${tail(err)}`);
        e.cancelled = cancelled;
        e.stderr = err;
        reject(e);
      }
    });
  });
  return {
    promise,
    cancel() { cancelled = true; try { proc && proc.kill('SIGKILL'); } catch { /* ignore */ } },
  };
}

/** Lightweight probe by parsing `ffmpeg -i` output. */
function probe(file) {
  return new Promise((resolve) => {
    if (!FFMPEG) return resolve(null);
    const p = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-i', file], { windowsHide: true });
    let s = '';
    p.stderr.on('data', (d) => { s += d.toString(); });
    p.on('error', () => resolve(null));
    p.on('close', () => resolve(parseProbe(s)));
  });
}

function parseProbe(s) {
  const info = { duration: null, width: 0, height: 0, vcodec: null, acodec: null, fps: null };
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s);
  if (d) info.duration = parseTime(d[1], d[2], d[3]);
  const v = /Stream #\d+:\d+[^\n]*?: Video: (\w+)[^\n]*?, (\d{2,5})x(\d{2,5})/.exec(s);
  if (v) { info.vcodec = v[1]; info.width = +v[2]; info.height = +v[3]; }
  const fps = /Video: [^\n]*?, ([\d.]+) fps/.exec(s);
  if (fps) info.fps = parseFloat(fps[1]);
  const a = /Stream #\d+:\d+[^\n]*?: Audio: (\w+)/.exec(s);
  if (a) info.acodec = a[1];
  return info;
}

/** Duration fallback: decode quickly to find the real end time (for WebM without duration). */
async function measureDuration(file) {
  const job = run(['-i', file, '-map', '0:v:0?', '-c', 'copy', '-f', 'null', '-']);
  try {
    const { stderr } = await job.promise;
    const re = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/g;
    let m, last = null;
    while ((m = re.exec(stderr))) last = m;
    return last ? parseTime(last[1], last[2], last[3]) : null;
  } catch { return null; }
}

function gifFilter(fps, width) {
  const w = width && width > 0 ? `scale=${Math.round(width)}:-1:flags=lanczos,` : '';
  return `fps=${fps},${w}split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;
}

function atempoChain(speed) {
  // atempo supports 0.5..2.0 per instance; chain for other values
  const parts = [];
  let s = speed;
  while (s > 2.0) { parts.push('atempo=2.0'); s /= 2.0; }
  while (s < 0.5) { parts.push('atempo=0.5'); s /= 0.5; }
  parts.push(`atempo=${s.toFixed(4)}`);
  return parts;
}

const X264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];
const VP9 = ['-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '5', '-pix_fmt', 'yuv420p'];

/**
 * Turn the raw MediaRecorder output (fragmented MP4 / WebM without cues) into a
 * proper, seekable file in the requested container. Copies streams whenever the
 * codec already matches, so this is usually near-instant.
 */
async function finalizeRecording(parts, finalPath, { format, durationMs, gif = {} } = {}, onProgress) {
  const vIn = parts.video || parts.main;
  let aIn = parts.audio || null;
  const vInfo = (await probe(vIn)) || {};
  const aInfo = aIn ? (await probe(aIn)) || {} : null;
  // A stream that holds only its header (no sound ever arrived) must not fail the whole save.
  // Anything bigger that can't be read still fails, so the raw files are kept.
  if (aIn && !aInfo.acodec && fs.statSync(aIn).size < 1024) aIn = null;
  const v = (vInfo.vcodec || '').toLowerCase();
  const a = ((aIn ? aInfo.acodec : vInfo.acodec) || '').toLowerCase();
  const hasAudio = !!a;
  const duration = (durationMs ? durationMs / 1000 : 0) || vInfo.duration || 0;
  const inputs = ['-fflags', '+genpts', '-i', vIn, ...(aIn ? ['-i', aIn] : [])];
  const maps = aIn ? ['-map', '0:v:0', '-map', '1:a:0'] : ['-map', '0:v:0', ...(hasAudio ? ['-map', '0:a:0'] : [])];
  let args;
  switch (format) {
    case 'webm':
      args = [...inputs, ...maps,
        ...(v === 'vp9' || v === 'vp8' ? ['-c:v', 'copy'] : VP9),
        ...(hasAudio ? (a === 'opus' || a === 'vorbis' ? ['-c:a', 'copy'] : ['-c:a', 'libopus', '-b:a', '160k']) : []),
        finalPath];
      break;
    case 'mkv':
      args = [...inputs, ...maps, '-c', 'copy', finalPath];
      break;
    case 'gif':
      args = ['-i', vIn, '-an', '-vf', gifFilter(gif.fps || 15, gif.width || 960), '-loop', '0', finalPath];
      break;
    case 'mp4':
    default:
      args = [...inputs, ...maps,
        ...(v === 'h264' ? ['-c:v', 'copy'] : X264),
        ...(hasAudio ? (a === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']) : []),
        '-movflags', '+faststart', finalPath];
  }
  await run(args, { duration, onProgress }).promise;
  return { sourceVideoCodec: v, sourceAudioCodec: a };
}

function thumbnail(file, outJpg, atSec = 0.5) {
  return run(['-ss', String(Math.max(0, atSec)), '-i', file, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', outJpg]).promise;
}

function filmstrip(file, outJpg, duration, count = 14, height = 64) {
  const rate = Math.max(0.01, count / Math.max(0.5, duration));
  return run(['-i', file, '-an', '-vf', `fps=${rate.toFixed(5)},scale=-2:${height},tile=${count}x1`, '-frames:v', '1', '-q:v', '5', outJpg]).promise;
}

/**
 * Export / edit a video: trim, speed, resize, mute, convert (mp4/webm/gif/mp3).
 * Returns { promise, cancel }.
 */
function exportVideo(input, output, o, onProgress) {
  const start = Math.max(0, +o.start || 0);
  const end = +o.end > start ? +o.end : null;
  const speed = Math.min(4, Math.max(0.25, +o.speed || 1));
  const format = o.format || 'mp4';
  const args = [];
  if (start > 0) args.push('-ss', start.toFixed(3));
  // -t before -i limits how much *input* is read, so speed changes keep the trimmed range
  if (end) args.push('-t', (end - start).toFixed(3));
  args.push('-i', input);

  const vf = [];
  const af = [];
  if (speed !== 1) { vf.push(`setpts=PTS/${speed}`); af.push(...atempoChain(speed)); }

  if (format === 'mp3') {
    args.push('-vn', ...(af.length ? ['-af', af.join(',')] : []), '-c:a', 'libmp3lame', '-q:a', '2', output);
  } else if (format === 'gif') {
    const g = gifFilter(o.gifFps || 15, o.gifWidth || 960);
    args.push('-an', '-vf', (vf.length ? vf.join(',') + ',' : '') + g, '-loop', '0', output);
  } else {
    if (o.height > 0) vf.push(`scale=-2:${Math.round(o.height)}:flags=lanczos`);
    if (vf.length) args.push('-vf', vf.join(','));
    if (o.mute) args.push('-an');
    else if (af.length) args.push('-af', af.join(','));
    if (format === 'webm') args.push(...VP9, ...(o.mute ? [] : ['-c:a', 'libopus', '-b:a', '160k']));
    else args.push(...X264, ...(o.mute ? [] : ['-c:a', 'aac', '-b:a', '192k']), '-movflags', '+faststart');
    args.push(output);
  }
  const duration = ((end || o.duration || 0) - start) / speed;
  return run(args, { duration, onProgress });
}

module.exports = {
  available, probe, parseProbe, measureDuration, finalizeRecording, thumbnail, filmstrip, exportVideo, run,
  get path() { return FFMPEG; },
};
