/**
 * Toolbar popup. Lists every stream the background has detected for the
 * active tab; rows expand to show per-track detail.
 */

import type { DebugEntry, DebugResponse, Msg, StreamInfo, StreamsResponse, TrackInfo } from '../types';
import { humanBitrate, humanBytes, humanDuration } from '../util/format';

const listEl = document.getElementById('list') as HTMLElement;
const statusEl = document.getElementById('status') as HTMLElement;
const debugSection = document.getElementById('debug') as HTMLElement;
const debugListEl = document.getElementById('debug-list') as HTMLElement;
const debugCountEl = document.getElementById('debug-count') as HTMLElement;
const toggleDebugBtn = document.getElementById('toggle-debug') as HTMLButtonElement;
let debugOpen = false;

async function getActiveTab(): Promise<chrome.tabs.Tab | undefined> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0];
}

async function loadStreams(): Promise<void> {
  const tab = await getActiveTab();
  if (!tab?.id) {
    statusEl.textContent = 'No active tab';
    return;
  }
  const resp = await chrome.runtime.sendMessage({ type: 'GET_STREAMS_FOR_TAB', tabId: tab.id } satisfies Msg) as StreamsResponse | undefined;
  render(resp?.streams ?? []);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
}
function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

function summaryFor(s: StreamInfo): string {
  const vid = s.tracks.find(t => t.kind === 'video');
  const bits: string[] = [];
  if (vid?.height) bits.push(`${vid.height}p`);
  if (vid?.fps) bits.push(`${vid.fps.toFixed(0)}fps`);
  if (vid?.codecName) bits.push(vid.codecName.split(' ')[0]!);
  if (s.overallBitrate) bits.push(humanBitrate(s.overallBitrate));
  return bits.join(' · ') || s.format.toUpperCase();
}

function renderTrack(t: TrackInfo): string {
  const rows: string[] = [];
  rows.push(`<div class="kind">${t.kind}</div>`);
  if (t.codecName || t.codec) rows.push(`<div class="row"><span class="k">Codec</span><span class="v" title="${escapeHtml(t.codec ?? '')}">${escapeHtml(t.codecName ?? t.codec ?? '')}</span></div>`);
  if (t.width && t.height) rows.push(`<div class="row"><span class="k">Resolution</span><span class="v">${t.width}×${t.height}</span></div>`);
  if (t.fps) rows.push(`<div class="row"><span class="k">FPS</span><span class="v">${t.fps.toFixed(2)}</span></div>`);
  if (t.bitrate) rows.push(`<div class="row"><span class="k">Bitrate</span><span class="v">${humanBitrate(t.bitrate)}</span></div>`);
  if (t.sampleRate) rows.push(`<div class="row"><span class="k">Sample rate</span><span class="v">${t.sampleRate} Hz</span></div>`);
  if (t.channels) rows.push(`<div class="row"><span class="k">Channels</span><span class="v">${t.channels}</span></div>`);
  if (t.durationSec) rows.push(`<div class="row"><span class="k">Duration</span><span class="v">${humanDuration(t.durationSec)}</span></div>`);
  if (t.language && t.language !== 'und') rows.push(`<div class="row"><span class="k">Language</span><span class="v">${escapeHtml(t.language)}</span></div>`);
  return `<div class="track">${rows.join('')}</div>`;
}

function render(streams: StreamInfo[]): void {
  statusEl.textContent = streams.length === 0
    ? ''
    : `${streams.length} stream${streams.length === 1 ? '' : 's'}`;
  if (streams.length === 0) {
    listEl.innerHTML = `<div class="empty">No streams detected on this page yet.<br/>Streams are detected as they're requested — start playback if you haven't.</div>`;
    return;
  }
  listEl.innerHTML = streams.map((s, i) => {
    const errBlock = s.error ? `<div class="err">${escapeHtml(s.error)}</div>` : '';
    const noteBlock = s.note ? `<div class="note">${escapeHtml(s.note)}</div>` : '';
    const formatRow = `<div class="row"><span class="k">Format</span><span class="v">${escapeHtml(s.format.toUpperCase())}${s.container ? ` (${escapeHtml(s.container.trim())})` : ''}</span></div>`;
    const durRow = s.durationSec ? `<div class="row"><span class="k">Duration</span><span class="v">${humanDuration(s.durationSec)}</span></div>` : '';
    const sizeRow = s.totalBytes ? `<div class="row"><span class="k">Size</span><span class="v">${humanBytes(s.totalBytes)}</span></div>` : '';
    const brRow = s.overallBitrate ? `<div class="row"><span class="k">Overall bitrate</span><span class="v">${humanBitrate(s.overallBitrate)}</span></div>` : '';
    const tracksHtml = s.tracks.map(renderTrack).join('');
    const variantsHtml = s.variants && s.variants.length
      ? `<div class="variants"><div class="kind">${s.variants.length} HLS variants</div>` +
        s.variants.map(v => `<div class="row"><span class="k">${v.width && v.height ? `${v.width}×${v.height}` : ''}${v.fps ? ` @ ${v.fps}fps` : ''} ${v.codecs ? escapeHtml(v.codecs) : ''}</span><span class="v">${humanBitrate(v.bandwidth)}</span></div>`).join('') +
        `</div>`
      : '';
    return `
      <div class="stream" data-i="${i}">
        <div class="stream-head">
          <div>
            <div class="stream-title">
              <span class="badge">${escapeHtml(s.format.toUpperCase())}</span>
              <span>${escapeHtml(summaryFor(s))}</span>
            </div>
            <div class="stream-sub">${escapeHtml(truncate(s.url, 64))}</div>
          </div>
          <div class="right">${s.partial ? '…' : '✓'}</div>
        </div>
        <div class="body">
          <div class="url" title="${escapeHtml(s.url)}">${escapeHtml(s.url)}</div>
          ${formatRow}${durRow}${sizeRow}${brRow}
          ${tracksHtml}
          ${variantsHtml}
          ${noteBlock}
          ${errBlock}
          <div class="actions">
            <button data-act="copy">Copy URL</button>
            <button data-act="open">Open in new tab</button>
            <button data-act="reprobe">Re-probe</button>
          </div>
        </div>
      </div>`;
  }).join('');

  listEl.querySelectorAll<HTMLElement>('.stream').forEach(el => {
    const head = el.querySelector('.stream-head') as HTMLElement;
    head.addEventListener('click', () => el.classList.toggle('open'));
    const idx = Number(el.dataset.i);
    const s = streams[idx]!;
    el.querySelectorAll<HTMLButtonElement>('.actions button').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        const act = btn.dataset.act;
        if (act === 'copy') {
          await navigator.clipboard.writeText(s.url);
          btn.textContent = 'Copied!';
          setTimeout(() => { btn.textContent = 'Copy URL'; }, 1200);
        } else if (act === 'open') {
          chrome.tabs.create({ url: s.url });
        } else if (act === 'reprobe') {
          await chrome.runtime.sendMessage({ type: 'REPROBE', url: s.url } satisfies Msg);
          setTimeout(loadStreams, 300);
        }
      });
    });
  });
}

async function loadDebug(): Promise<void> {
  const tab = await getActiveTab();
  if (!tab?.id) return;
  const resp = await chrome.runtime.sendMessage({ type: 'GET_DEBUG_FOR_TAB', tabId: tab.id } satisfies Msg) as DebugResponse | undefined;
  renderDebug(resp?.entries ?? []);
}

function renderDebug(entries: DebugEntry[]): void {
  debugCountEl.textContent = entries.length === 0
    ? 'nothing seen yet'
    : `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} (newest first)`;
  if (entries.length === 0) {
    debugListEl.innerHTML = `<div class="debug-entry"><div class="u">No webRequest events recorded for this tab.<br/>If a media stream loaded but nothing appears here, the request likely came from a service worker or background context the extension can't observe.</div></div>`;
    return;
  }
  debugListEl.innerHTML = entries.map(e => {
    const cls = `a-${e.action}`;
    const ctLine = e.contentType ? `<span class="ct">content-type: ${escapeHtml(e.contentType)}${e.resourceType ? ` · type: ${escapeHtml(e.resourceType)}` : ''}</span>` : (e.resourceType ? `<span class="ct">type: ${escapeHtml(e.resourceType)}</span>` : '');
    return `<div class="debug-entry">
      <span class="a ${cls}">${e.action}</span>
      <span>
        <span class="u">${escapeHtml(truncate(e.url, 90))}</span>
        ${e.reason ? `<span class="why">${escapeHtml(e.reason)}</span>` : ''}
        ${ctLine}
      </span>
    </div>`;
  }).join('');
}

toggleDebugBtn.addEventListener('click', () => {
  debugOpen = !debugOpen;
  debugSection.hidden = !debugOpen;
  toggleDebugBtn.textContent = debugOpen ? 'Hide network log' : 'Show network log';
  if (debugOpen) void loadDebug();
});

chrome.runtime.onMessage.addListener((msg: Msg) => {
  if (msg.type === 'STREAMS_UPDATED') {
    void loadStreams();
    if (debugOpen) void loadDebug();
  }
});

void loadStreams();
// Light safety-net poll in case we miss a broadcast (e.g. service-worker eviction).
setInterval(() => {
  void loadStreams();
  if (debugOpen) void loadDebug();
}, 5000);
