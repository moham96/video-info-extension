/* eslint-disable */
// Wires up HLS / DASH players for the test page. We don't bundle this — it
// just runs after the CDN scripts in <head>.

(function () {
  function attachHls(video, url) {
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      // Safari (and Brave with native HLS) — let the browser handle it.
      video.src = url;
      return;
    }
    if (!window.Hls || !window.Hls.isSupported()) {
      reportError(video, 'hls.js failed to load or is not supported in this browser.');
      return;
    }
    const hls = new window.Hls({ enableWorker: true, lowLatencyMode: false });
    hls.on(window.Hls.Events.ERROR, (_evt, data) => {
      if (data && data.fatal) reportError(video, 'HLS fatal error: ' + (data.details || data.type));
    });
    hls.loadSource(url);
    hls.attachMedia(video);
  }

  function attachDash(video, url) {
    if (!window.dashjs) {
      reportError(video, 'dash.js failed to load.');
      return;
    }
    const player = window.dashjs.MediaPlayer().create();
    player.initialize(video, url, false);
    player.on('error', e => reportError(video, 'DASH error: ' + (e?.error?.message || e?.error || e?.event || 'unknown')));
  }

  function reportError(video, msg) {
    const card = video.closest('.card');
    if (!card) return;
    let banner = card.querySelector('.err');
    if (!banner) {
      banner = document.createElement('div');
      banner.className = 'err';
      banner.style.cssText = 'color:#fca5a5;font-size:12px;margin-top:6px;';
      card.appendChild(banner);
    }
    banner.textContent = msg;
  }

  for (const v of document.querySelectorAll('video[data-hls]')) {
    attachHls(v, v.getAttribute('data-hls'));
  }
  for (const v of document.querySelectorAll('video[data-dash]')) {
    attachDash(v, v.getAttribute('data-dash'));
  }
})();
