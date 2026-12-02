/* FreeSR - pre-recording countdown */
(() => {
  'use strict';
  const api = window.freesr;
  const num = document.getElementById('num');
  const ring = document.getElementById('ring');
  const C = 2 * Math.PI * 45;
  ring.style.strokeDasharray = `${C}`;
  ring.style.strokeDashoffset = '0';

  api.on('countdown:init', ({ seconds }) => {
    let left = seconds;
    num.textContent = String(left);
    const step = () => {
      left -= 1;
      ring.style.strokeDashoffset = `${C * (1 - Math.max(0, left - 1) / seconds)}`;
      if (left <= 0) return;
      num.textContent = String(left);
      num.style.animation = 'none';
      void num.offsetWidth;
      num.style.animation = '';
      setTimeout(step, 1000);
    };
    requestAnimationFrame(() => { ring.style.strokeDashoffset = `${C / seconds}`; });
    setTimeout(step, 1000);
  });
  document.addEventListener('click', () => api.send('countdown:cancel'));
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') api.send('countdown:cancel'); });
})();
