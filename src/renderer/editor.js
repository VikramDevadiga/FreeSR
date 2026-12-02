/* FreeSR - built-in editor: trim, speed, resize, mute, convert, frame snapshots */
(function () {
  'use strict';
  const api = window.freesr;
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const fmt = (t) => {
    if (!Number.isFinite(t) || t < 0) t = 0;
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`;
  };
  const MIN_GAP = 0.1;

  class Editor {
    constructor(ui) {
      this.ui = ui;
      this.el = $('#editor');
      this.video = $('#edVideo');
      this.timeline = $('#timeline');
      this.item = null;
      this.dur = 0;
      this.inT = 0;
      this.outT = 0;
      this.format = 'mp4';
      this.speed = 1;
      this.exporting = false;
      this.raf = 0;
      this.bind();
    }

    bind() {
      $('#edClose').onclick = () => this.close();
      $('#edReveal').onclick = () => this.item && api.invoke('library:reveal', this.item.path);
      $('#edOpenExt').onclick = () => this.item && api.invoke('library:open', this.item.path);
      $('#edPlay').onclick = () => this.togglePlay();
      $('#edSetIn').onclick = () => this.setIn(this.video.currentTime);
      $('#edSetOut').onclick = () => this.setOut(this.video.currentTime);
      $('#edResetTrim').onclick = () => { this.inT = 0; this.outT = this.dur; this.render(); };
      $('#edSnapshot').onclick = () => this.snapshot();
      $('#edMute').onclick = () => {
        this.video.muted = !this.video.muted;
        $('#edMute').innerHTML = `<svg><use href="#i-${this.video.muted ? 'volume-x' : 'volume'}"/></svg>`;
      };
      this.video.addEventListener('loadedmetadata', () => {
        const d = this.video.duration;
        if ((!this.dur || this.dur <= 0) && Number.isFinite(d) && d > 0) { this.dur = d; this.outT = d; }
        this.render();
      });
      this.video.addEventListener('play', () => { this.setPlayIcon(true); this.loop(); });
      this.video.addEventListener('pause', () => { this.setPlayIcon(false); cancelAnimationFrame(this.raf); this.render(); });
      this.video.addEventListener('timeupdate', () => this.render());
      this.video.addEventListener('ended', () => this.setPlayIcon(false));

      // timeline seek + trim handles
      this.timeline.addEventListener('pointerdown', (e) => {
        if (!this.dur) return;
        const handle = e.target.closest('.handle');
        this.timeline.setPointerCapture(e.pointerId);
        const which = handle ? (handle.id === 'hIn' ? 'in' : 'out') : 'seek';
        const move = (ev) => {
          const t = this.pxToTime(ev.clientX);
          if (which === 'in') this.setIn(t, true);
          else if (which === 'out') this.setOut(t, true);
          else this.seek(t);
        };
        const up = () => {
          this.timeline.removeEventListener('pointermove', move);
          this.timeline.removeEventListener('pointerup', up);
          this.timeline.removeEventListener('pointercancel', up);
        };
        move(e);
        this.timeline.addEventListener('pointermove', move);
        this.timeline.addEventListener('pointerup', up);
        this.timeline.addEventListener('pointercancel', up);
      });

      // export options
      $('#exFormat').addEventListener('click', (e) => {
        const b = e.target.closest('button[data-value]');
        if (!b) return;
        this.format = b.dataset.value;
        this.renderOptions();
      });
      $('#exSpeed').addEventListener('click', (e) => {
        const b = e.target.closest('button[data-value]');
        if (!b) return;
        this.speed = Number(b.dataset.value);
        this.video.playbackRate = this.speed;
        this.renderOptions();
      });
      ['#exRes', '#exMute', '#exGifFps', '#exGifWidth'].forEach((s) => $(s).addEventListener('change', () => this.renderOptions()));
      $('#exRun').onclick = () => this.export();
      $('#exCancel').onclick = () => api.invoke('export:cancel');
      api.on('export:progress', (p) => {
        $('#exFill').style.width = `${Math.round(p * 100)}%`;
        $('#exPct').textContent = `${Math.round(p * 100)}%`;
      });

      document.addEventListener('keydown', (e) => {
        if (this.el.hidden || !$('#modal').hidden) return;
        if (e.target.matches('input, select, textarea')) return;
        const k = e.key;
        if (k === ' ') { e.preventDefault(); this.togglePlay(); }
        else if (k === 'i' || k === 'I') this.setIn(this.video.currentTime);
        else if (k === 'o' || k === 'O') this.setOut(this.video.currentTime);
        else if (k === 'ArrowLeft') { e.preventDefault(); this.seek(this.video.currentTime - (e.shiftKey ? 1 : 1 / 30)); }
        else if (k === 'ArrowRight') { e.preventDefault(); this.seek(this.video.currentTime + (e.shiftKey ? 1 : 1 / 30)); }
        else if (k === 'Home') this.seek(this.inT);
        else if (k === 'End') this.seek(this.outT);
        else if (k === 'Escape') this.close();
      });
      window.addEventListener('resize', () => this.render());
    }

    async open(path) {
      let item;
      try {
        item = await api.invoke('library:probe', path);
      } catch (e) {
        this.ui.toast(`Could not open the file: ${e.message}`, 'error');
        return;
      }
      if (['gif', 'png', 'jpg', 'mp3'].includes(item.ext)) { api.invoke('library:open', path); return; }
      this.item = item;
      this.dur = item.duration || 0;
      this.inT = 0;
      this.outT = this.dur;
      this.speed = 1;
      this.format = 'mp4';
      this.video.playbackRate = 1;
      this.el.hidden = false;
      $('#edName').textContent = item.name;
      $('#edMeta').textContent = [item.ext.toUpperCase(), item.width ? `${item.width}×${item.height}` : '', this.ui.fmtBytes(item.size), this.dur ? this.ui.fmtDuration(this.dur) : '']
        .filter(Boolean).join(' · ');
      this.video.src = `${item.fileUrl}?t=${Math.round(item.mtime || Date.now())}`;
      this.video.currentTime = 0;
      $('#filmstrip').style.backgroundImage = '';
      api.invoke('library:filmstrip', path, 16).then((url) => {
        if (url && this.item && this.item.path === path) $('#filmstrip').style.backgroundImage = `url("${url}")`;
      });
      const h = item.height || 0;
      const opts = [`<option value="0">Original${h ? ` (${h}p)` : ''}</option>`]
        .concat([2160, 1440, 1080, 720, 480, 360].filter((x) => !h || x < h).map((x) => `<option value="${x}">${x}p</option>`));
      $('#exRes').innerHTML = opts.join('');
      $('#exMute').checked = false;
      const g = this.ui.getSettings().gif || {};
      $('#exGifFps').value = String(g.fps || 15);
      $('#exGifWidth').value = String(g.width ?? 960);
      $('#exName').value = `${item.name} (edited)`;
      $('#exResult').hidden = true;
      if (!this.exporting) $('#exProgress').hidden = true;
      this.renderOptions();
      this.render();
    }

    close() {
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
      this.el.hidden = true;
      this.item = null;
    }

    pxToTime(x) {
      const r = this.timeline.getBoundingClientRect();
      return clamp((x - r.left) / r.width, 0, 1) * this.dur;
    }
    seek(t) {
      if (!this.dur) return;
      this.video.currentTime = clamp(t, 0, this.dur);
      this.render();
    }
    setIn(t, preview) {
      this.inT = clamp(t, 0, Math.max(0, this.outT - MIN_GAP));
      if (preview || this.video.currentTime < this.inT) this.video.currentTime = this.inT;
      this.render();
    }
    setOut(t, preview) {
      this.outT = clamp(t, Math.min(this.dur, this.inT + MIN_GAP), this.dur);
      if (preview) this.video.currentTime = this.outT;
      this.render();
    }
    togglePlay() {
      if (!this.video.src) return;
      if (this.video.paused) {
        if (this.video.currentTime >= this.outT - 0.05 || this.video.currentTime < this.inT) this.video.currentTime = this.inT;
        this.video.play().catch(() => {});
      } else {
        this.video.pause();
      }
    }
    setPlayIcon(playing) {
      $('#edPlay').innerHTML = `<svg><use href="#i-${playing ? 'pause' : 'play'}"/></svg>`;
    }
    loop() {
      cancelAnimationFrame(this.raf);
      const step = () => {
        if (this.video.paused) return;
        if (this.video.currentTime >= this.outT) {
          this.video.pause();
          this.video.currentTime = this.outT;
        }
        this.render();
        this.raf = requestAnimationFrame(step);
      };
      this.raf = requestAnimationFrame(step);
    }

    render() {
      if (!this.dur) {
        $('#edTime').textContent = `${fmt(this.video.currentTime)} / --:--`;
        return;
      }
      const pIn = (this.inT / this.dur) * 100;
      const pOut = (this.outT / this.dur) * 100;
      $('#shadeL').style.width = `${pIn}%`;
      $('#shadeR').style.width = `${100 - pOut}%`;
      const tr = $('#trimRange');
      tr.style.left = `${pIn}%`;
      tr.style.width = `${pOut - pIn}%`;
      $('#playhead').style.left = `calc(${(this.video.currentTime / this.dur) * 100}% - 1px)`;
      $('#edTime').textContent = `${fmt(this.video.currentTime)} / ${fmt(this.dur)}`;
      const len = (this.outT - this.inT) / this.speed;
      $('#edTrimInfo').innerHTML = `<span>Start <b>${fmt(this.inT)}</b></span><span>End <b>${fmt(this.outT)}</b></span><span>Clip <b>${fmt(this.outT - this.inT)}</b></span>${this.speed !== 1 ? `<span>Output <b>${fmt(len)}</b> at ${this.speed}×</span>` : ''}`;
    }

    renderOptions() {
      $$('#exFormat button').forEach((b) => b.classList.toggle('active', b.dataset.value === this.format));
      $$('#exSpeed button').forEach((b) => b.classList.toggle('active', Number(b.dataset.value) === this.speed));
      const gif = this.format === 'gif';
      const mp3 = this.format === 'mp3';
      $('#exGifOpts').hidden = !gif;
      $('#exResRow').hidden = gif || mp3;
      $('#exMuteRow').hidden = gif || mp3;
      $('#exRun span').textContent = `Export ${this.format.toUpperCase()}`;
      this.render();
    }


    async export() {
      if (!this.item || this.exporting) return;
      this.exporting = true;
      const item = this.item;
      $('#exRun').disabled = true;
      $('#exProgress').hidden = false;
      $('#exResult').hidden = true;
      $('#exFill').style.width = '0%';
      $('#exPct').textContent = '0%';
      const o = {
        input: item.path, start: this.inT, end: this.outT, duration: this.dur, speed: this.speed, format: this.format,
        height: Number($('#exRes').value) || 0, mute: $('#exMute').checked, gifFps: Number($('#exGifFps').value),
        gifWidth: Number($('#exGifWidth').value), baseName: $('#exName').value.trim(),
      };
      try {
        const r = await api.invoke('export:run', o);
        if (r.cancelled) {
          this.ui.toast('Export cancelled.', 'info');
        } else {
          const name = r.path.split(/[\\/]/).pop();
          const box = $('#exResult');
          box.innerHTML = `<strong>Exported</strong><span></span><div class="row">
            <button class="btn ghost sm" data-a="reveal">Show in folder</button><button class="btn ghost sm" data-a="open">Open</button>
            ${['mp4', 'webm'].includes(this.format) ? '<button class="btn ghost sm" data-a="edit">Edit export</button>' : ''}</div>`;
          box.querySelector('span').textContent = `${name} · ${this.ui.fmtBytes(r.size)}`;
          box.onclick = (e) => {
            const a = e.target.closest('[data-a]');
            if (!a) return;
            if (a.dataset.a === 'reveal') api.invoke('library:reveal', r.path);
            if (a.dataset.a === 'open') api.invoke('library:open', r.path);
            if (a.dataset.a === 'edit') this.open(r.path);
          };
          box.hidden = false;
          this.ui.onExported();
        }
      } catch (e) {
        this.ui.toast(`Export failed: ${String(e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '').split('\n')[0]}`, 'error');
      } finally {
        this.exporting = false;
        $('#exRun').disabled = false;
        $('#exProgress').hidden = true;
      }
    }

    async snapshot() {
      const v = this.video;
      if (!v.videoWidth) return;
      const c = document.createElement('canvas');
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      try {
        await api.invoke('frame:save', { dataUrl: c.toDataURL('image/png'), baseName: this.item.name });
        this.ui.toast('Frame saved and copied.', 'success');
        this.ui.onExported();
      } catch (e) {
        this.ui.toast(`Could not save the frame: ${e.message}`, 'error');
      }
    }
  }

  window.FreeSREditor = Editor;
})();
