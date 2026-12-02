/* FreeSR - on-screen webcam bubble (recorded by the screen capture itself) */
(() => {
  'use strict';
  const q = new URLSearchParams(location.search);
  const bubble = document.getElementById('bubble');
  bubble.classList.add(q.get('shape') || 'circle');
  if (q.get('mirror') === '1') bubble.classList.add('mirror');
  if (q.get('border') === '1') bubble.classList.add('border');

  const video = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
  if (q.get('deviceId')) video.deviceId = { exact: q.get('deviceId') };
  navigator.mediaDevices.getUserMedia({ video, audio: false })
    .then((stream) => { document.getElementById('v').srcObject = stream; })
    .catch((e) => console.warn('[webcam]', e.message));
})();
