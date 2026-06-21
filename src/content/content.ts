/**
 * Content script: finds visible <video> elements and pins a small overlay
 * widget to each one. Designed to stay out of the way on SPA pages — every
 * expensive operation (layout reads, querySelectorAll) is coalesced into a
 * single rAF tick, and we never touch offscreen videos.
 */

import type { Msg, StreamInfo, StreamsResponse } from '../types';
import { humanBitrate, humanBytes, humanDuration } from '../util/format';

const OVERLAY_ATTR = 'data-vix-attached';
const VIDEO_TAG = 'VIDEO';

let cachedStreams: StreamInfo[] = [];

interface OverlayPair {
  pill: HTMLDivElement;
  panel: HTMLDivElement;
  expanded: boolean;
}
const overlays = new WeakMap<HTMLVideoElement, OverlayPair>();
/** Videos we've decided to manage. We skip the rest entirely. */
const managed = new WeakSet<HTMLVideoElement>();
/** Videos currently visible in the viewport — only these get layout reads. */
const visible = new Set<HTMLVideoElement>();

/**
 * Continuous rAF loop that repositions overlays every frame while at least
 * one video is in the viewport. This is the only reliable way to track player
 * movement on SPA pages — many sites animate, scroll within containers, or
 * transform parent elements without firing scroll/resize events.
 *
 * The loop self-cancels when `visible` becomes empty, so the cost is zero
 * when no video is on screen.
 */
let rafLoopRunning = false;
function startRafLoop(): void {
  if (rafLoopRunning) return;
  rafLoopRunning = true;
  const tick = () => {
    if (visible.size === 0) { rafLoopRunning = false; return; }
    updateVisibleOverlays();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/** One-shot scheduler — used by event listeners. The rAF loop handles the
 *  continuous case, but we still want an immediate re-layout when a stream
 *  update arrives so the label refreshes promptly. */
let rafScheduled = false;
function schedule(): void {
  if (rafScheduled) return;
  rafScheduled = true;
  requestAnimationFrame(() => {
    rafScheduled = false;
    updateVisibleOverlays();
  });
}

function updateVisibleOverlays(): void {
  for (const v of visible) updateOverlayFor(v);
}

async function refreshStreams(): Promise<void> {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_STREAMS_FOR_PAGE' } satisfies Msg) as StreamsResponse | undefined;
    cachedStreams = resp?.streams ?? [];
  } catch {
    cachedStreams = [];
  }
  schedule();
}

function pickStreamsForVideo(video: HTMLVideoElement): StreamInfo[] {
  const urls = new Set<string>();
  if (video.currentSrc && !video.currentSrc.startsWith('blob:')) urls.add(video.currentSrc);
  if (video.src && !video.src.startsWith('blob:')) urls.add(video.src);
  for (const s of video.querySelectorAll('source')) {
    if (s.src && !s.src.startsWith('blob:')) urls.add(s.src);
  }
  const known = cachedStreams.filter(s => urls.has(s.url));
  if (known.length > 0) return known;
  return cachedStreams;
}

function renderPanel(streams: StreamInfo[]): string {
  if (streams.length === 0) {
    return `<h4>Video Info</h4><div class="vix-row"><span class="k">No streams detected for this player yet.</span></div>`;
  }
  return `<h4>Video Info — ${streams.length} stream${streams.length === 1 ? '' : 's'}</h4>` +
    streams.map(s => {
      const rows: string[] = [];
      rows.push(`<div class="vix-url" title="${escapeHtml(s.url)}">${escapeHtml(truncate(s.url, 80))}</div>`);
      rows.push(`<div class="vix-row"><span class="k">Format</span><span class="v">${escapeHtml(s.format.toUpperCase())}${s.container ? ` (${escapeHtml(s.container.trim())})` : ''}</span></div>`);
      if (s.durationSec) rows.push(`<div class="vix-row"><span class="k">Duration</span><span class="v">${humanDuration(s.durationSec)}</span></div>`);
      if (s.totalBytes) rows.push(`<div class="vix-row"><span class="k">Size</span><span class="v">${humanBytes(s.totalBytes)}</span></div>`);
      if (s.overallBitrate) rows.push(`<div class="vix-row"><span class="k">Bitrate</span><span class="v">${humanBitrate(s.overallBitrate)}</span></div>`);
      for (const t of s.tracks) {
        rows.push(`<div class="vix-track"><div class="vix-kind">${t.kind}</div>`);
        if (t.codecName || t.codec) rows.push(`<div class="vix-row"><span class="k">Codec</span><span class="v" title="${escapeHtml(t.codec ?? '')}">${escapeHtml(t.codecName ?? t.codec ?? '')}</span></div>`);
        if (t.width && t.height) rows.push(`<div class="vix-row"><span class="k">Resolution</span><span class="v">${t.width}×${t.height}</span></div>`);
        if (t.fps) rows.push(`<div class="vix-row"><span class="k">FPS</span><span class="v">${t.fps.toFixed(2)}</span></div>`);
        if (t.bitrate) rows.push(`<div class="vix-row"><span class="k">Bitrate</span><span class="v">${humanBitrate(t.bitrate)}</span></div>`);
        if (t.sampleRate) rows.push(`<div class="vix-row"><span class="k">Sample rate</span><span class="v">${t.sampleRate} Hz</span></div>`);
        if (t.channels) rows.push(`<div class="vix-row"><span class="k">Channels</span><span class="v">${t.channels}</span></div>`);
        if (t.language && t.language !== 'und') rows.push(`<div class="vix-row"><span class="k">Language</span><span class="v">${escapeHtml(t.language)}</span></div>`);
        rows.push(`</div>`);
      }
      if (s.variants && s.variants.length) {
        rows.push(`<div class="vix-track"><div class="vix-kind">${s.variants.length} HLS variants</div>`);
        for (const v of s.variants.slice(0, 6)) {
          rows.push(`<div class="vix-row"><span class="k">${v.width && v.height ? `${v.width}×${v.height}` : ''}${v.fps ? ` @ ${v.fps}fps` : ''}</span><span class="v">${humanBitrate(v.bandwidth)}</span></div>`);
        }
        rows.push(`</div>`);
      }
      if (s.note) rows.push(`<div class="vix-note">${escapeHtml(s.note)}</div>`);
      if (s.error) rows.push(`<div class="vix-err">${escapeHtml(s.error)}</div>`);
      return `<div class="vix-stream">${rows.join('')}</div>`;
    }).join('');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
}
function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

/**
 * Container element that hosts all overlays. We deliberately use
 * `position: fixed` on the children themselves (not the host) so that:
 *   - placement is always viewport-relative (immune to transformed ancestors,
 *     non-positioned containing blocks, sticky players, etc.)
 *   - moving the host into a fullscreen element keeps the children rendering
 *     correctly inside the fullscreen top layer.
 *
 * The host stays empty (size 0, no pointer events) so the page can't notice
 * it. The MutationObserver below ignores mutations under it.
 */
let host: HTMLDivElement | null = null;
function ensureHost(): HTMLDivElement {
  if (host) return host;
  host = document.createElement('div');
  host.id = 'vix-host';
  host.style.cssText = 'all: unset; position: fixed; top: 0; left: 0; width: 0; height: 0; pointer-events: none; z-index: 2147483600;';
  attachHostToCurrentContext();
  return host;
}

/**
 * Attach the host to either `document.body` or — when a fullscreen element is
 * active — inside it. Fixed-positioned descendants of a fullscreen element
 * render in the fullscreen top layer; descendants of document.body don't.
 *
 * Special case: when the fullscreen element is the bare `<video>` element it
 * can't accept child nodes (video is a "replaced" element), so we hide the
 * host instead. Most player libraries fullscreen a *wrapper* div, so this is
 * an edge case.
 */
function attachHostToCurrentContext(): void {
  if (!host) return;
  const fs = document.fullscreenElement as HTMLElement | null;
  if (fs && fs.tagName === VIDEO_TAG) {
    host.style.visibility = 'hidden';
    return;
  }
  host.style.visibility = 'visible';
  const target: HTMLElement = fs ?? document.body ?? document.documentElement as unknown as HTMLElement;
  if (host.parentNode !== target) target.appendChild(host);
}

const PILL_OFFSET = 8;
const PILL_ESTIMATED_W = 140;
const PILL_ESTIMATED_H = 24;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Position the pill at the top-left of the video and the (collapsed) panel
 * just below it. All coordinates are viewport-relative because the elements
 * use `position: fixed`.
 *
 * We bounds-clamp every coordinate so the pill never lands offscreen even
 * for videos that are partially clipped by the viewport.
 */
function positionOverlay(video: HTMLVideoElement, pair: OverlayPair): void {
  const rect = video.getBoundingClientRect();
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;

  // Real measured pill size (falls back to estimate before first layout).
  const pillW = pair.pill.offsetWidth || PILL_ESTIMATED_W;
  const pillH = pair.pill.offsetHeight || PILL_ESTIMATED_H;

  const pillLeft = clamp(rect.left + PILL_OFFSET, 0, vw - pillW);
  const pillTop  = clamp(rect.top  + PILL_OFFSET, 0, vh - pillH);

  pair.pill.style.left = `${Math.round(pillLeft)}px`;
  pair.pill.style.top  = `${Math.round(pillTop)}px`;

  // Panel anchors to the pill's bottom-left and is bounded by the viewport.
  const panelW = Math.min(320, Math.max(220, vw - 16));
  const panelLeft = clamp(pillLeft, 4, vw - panelW - 4);
  const panelTop  = clamp(pillTop + pillH + 4, 4, vh - 60);
  pair.panel.style.left = `${Math.round(panelLeft)}px`;
  pair.panel.style.top  = `${Math.round(panelTop)}px`;
  pair.panel.style.width = `${panelW}px`;
  pair.panel.style.maxHeight = `${Math.max(120, vh - panelTop - 8)}px`;
}

function ensureOverlay(video: HTMLVideoElement): OverlayPair {
  const existing = overlays.get(video);
  if (existing) return existing;

  const pill = document.createElement('div');
  pill.className = 'vix-overlay';
  pill.innerHTML = `<span class="vix-dot"></span><span class="vix-label">…</span>`;
  pill.title = 'Click for stream info';
  pill.style.pointerEvents = 'auto';

  const panel = document.createElement('div');
  panel.className = 'vix-panel';
  panel.style.display = 'none';
  panel.style.pointerEvents = 'auto';

  pill.addEventListener('click', e => {
    e.stopPropagation();
    const pair = overlays.get(video);
    if (!pair) return;
    pair.expanded = !pair.expanded;
    panel.style.display = pair.expanded ? 'block' : 'none';
    if (pair.expanded) {
      panel.innerHTML = renderPanel(pickStreamsForVideo(video));
    }
  });
  panel.addEventListener('click', e => e.stopPropagation());

  const h = ensureHost();
  h.appendChild(pill);
  h.appendChild(panel);
  video.setAttribute(OVERLAY_ATTR, '1');
  const pair: OverlayPair = { pill, panel, expanded: false };
  overlays.set(video, pair);
  positionOverlay(video, pair);
  return pair;
}

function removeOverlay(video: HTMLVideoElement): void {
  const pair = overlays.get(video);
  if (!pair) return;
  pair.pill.remove();
  pair.panel.remove();
  overlays.delete(video);
  video.removeAttribute(OVERLAY_ATTR);
}

function updateOverlayFor(video: HTMLVideoElement): void {
  const rect = video.getBoundingClientRect();
  if (rect.width < 160 || rect.height < 90 || rect.bottom < 0 || rect.top > innerHeight) {
    // Too small or completely offscreen — drop the overlay if it exists.
    removeOverlay(video);
    return;
  }
  const pair = ensureOverlay(video);
  const matching = pickStreamsForVideo(video);
  const label = pair.pill.querySelector('.vix-label') as HTMLElement | null;
  const dot = pair.pill.querySelector('.vix-dot') as HTMLElement | null;
  if (label) {
    if (matching.length === 0) {
      label.textContent = 'Waiting for stream…';
      pair.pill.classList.add('vix-empty');
      if (dot) dot.style.background = '#6b7280';
    } else {
      const top = matching[0]!;
      const vid = top.tracks.find(t => t.kind === 'video');
      const bits: string[] = [];
      if (vid?.height) bits.push(`${vid.height}p`);
      if (vid?.codecName) bits.push(vid.codecName.split(' ')[0]!);
      if (top.overallBitrate) bits.push(humanBitrate(top.overallBitrate));
      label.textContent = bits.length > 0 ? bits.join(' · ') : top.format.toUpperCase();
      pair.pill.classList.remove('vix-empty');
    }
  }
  positionOverlay(video, pair);
  if (pair.expanded) {
    pair.panel.innerHTML = renderPanel(matching);
  }
}

// IntersectionObserver: only manage videos currently in the viewport. Pages
// like a YouTube homepage have dozens of <video> elements as preview tiles —
// without this we'd thrash layout for every one.
const io = new IntersectionObserver(entries => {
  let anyChange = false;
  for (const entry of entries) {
    const v = entry.target as HTMLVideoElement;
    if (entry.isIntersecting) {
      if (!visible.has(v)) { visible.add(v); anyChange = true; }
    } else {
      if (visible.has(v)) { visible.delete(v); anyChange = true; }
      removeOverlay(v);
    }
  }
  if (anyChange) {
    schedule();
    if (visible.size > 0) startRafLoop();
  }
}, { threshold: 0.01 });

const ro = new ResizeObserver(() => schedule());

function adopt(v: HTMLVideoElement): void {
  if (managed.has(v)) return;
  managed.add(v);
  io.observe(v);
  ro.observe(v);
}

function release(v: HTMLVideoElement): void {
  if (!managed.has(v)) return;
  managed.delete(v);
  io.unobserve(v);
  ro.unobserve(v);
  visible.delete(v);
  removeOverlay(v);
}

/**
 * Coalesced scan that finds new and removed <video> elements. Called from the
 * MutationObserver via rAF — so even if a page emits hundreds of mutations
 * per frame we only walk the DOM once.
 */
let scanScheduled = false;
function scheduleScan(): void {
  if (scanScheduled) return;
  scanScheduled = true;
  requestAnimationFrame(() => {
    scanScheduled = false;
    const seen = new Set<HTMLVideoElement>();
    for (const v of document.querySelectorAll<HTMLVideoElement>('video')) {
      seen.add(v);
      adopt(v);
    }
    // Release any videos we used to manage that are no longer in the DOM.
    // (We rely on the WeakSet/Map to clean up references automatically; we
    // only need to drop their overlay nodes if any remain.)
    for (const v of visible) if (!seen.has(v)) release(v);
  });
}

// Single MutationObserver on the body's children; we don't observe the host.
const mo = new MutationObserver(records => {
  for (const r of records) {
    if (r.type !== 'childList') continue;
    // Quick test: did this mutation touch (or contain) any <video> nodes?
    for (const n of r.addedNodes) {
      if (mutationTouchesVideo(n)) { scheduleScan(); return; }
    }
    for (const n of r.removedNodes) {
      if (mutationTouchesVideo(n)) { scheduleScan(); return; }
    }
  }
});

function mutationTouchesVideo(n: Node): boolean {
  if (n.nodeType !== Node.ELEMENT_NODE) return false;
  const el = n as Element;
  if (el.tagName === VIDEO_TAG) return true;
  // Only descend into elements that could plausibly contain a video.
  // querySelector is faster than walking; bail out if the subtree is small.
  return el.querySelector?.('video') !== null;
}

function startObservers(): void {
  mo.observe(document.documentElement, { childList: true, subtree: true });
  // The rAF loop covers continuous repositioning while a video is visible,
  // but we still want one-shot updates on these events so the loop starts
  // promptly and the panel resizes correctly during viewport changes.
  addEventListener('resize', schedule, { passive: true });
  document.addEventListener('fullscreenchange', () => {
    // Move the host into / out of the fullscreen top layer.
    attachHostToCurrentContext();
    schedule();
    // Make sure the rAF loop is running — the fullscreen element may have a
    // different layout root than the prior viewport.
    if (visible.size > 0) startRafLoop();
  });
}

chrome.runtime.onMessage.addListener((msg: Msg) => {
  if (msg.type === 'STREAMS_UPDATED') {
    void refreshStreams();
  }
});

ensureHost();
startObservers();
scheduleScan();
void refreshStreams();
