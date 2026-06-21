/**
 * Service worker.
 *
 *  - Watches network traffic via chrome.webRequest, identifies *manifest* URLs
 *    (HLS / DASH playlists) and *progressive* media URLs by Content-Type +
 *    URL extension, and remembers them per tab.
 *  - Aggressively ignores per-segment URLs (`.ts`, `.m4s`, fragmented `.mp4`
 *    init/segment requests) — those would otherwise hundreds-per-minute on
 *    streaming sites and bury the popup.
 *  - On request completion, asynchronously probes a stream URL (Range-fetching
 *    only the header bytes) and stores the resulting StreamInfo.
 *  - Exposes a message API used by both the popup and the content overlay.
 *  - Updates the toolbar action badge with the number of detected streams for
 *    the active tab.
 *  - Keeps a per-tab debug ring buffer so the popup can show every URL the
 *    background saw and explain why each was probed / ignored.
 */

import { probe, detectFormat } from './parsers';
import type { DebugEntry, DebugResponse, Msg, StreamInfo, StreamsResponse } from './types';

const MAX_STREAMS_PER_TAB = 24;
const MAX_DEBUG_ENTRIES_PER_TAB = 80;
const NOTIFY_DEBOUNCE_MS = 250;

const MEDIA_CONTENT_TYPE_PREFIXES = ['video/', 'audio/'];
const MEDIA_CONTENT_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'application/dash+xml',
  'application/mp4',
  'application/octet-stream', // sometimes used by raw .mp4 hosting
]);

/** Extensions worth probing (manifests + standalone files). */
const PROBE_EXT = /\.(m3u8|mpd|mp4|m4v|m4a|mov|webm)(\?|#|$)/i;
/** Extensions we should ignore (segments). */
const SEGMENT_EXT = /\.(ts|m4s|m4f|aac|vtt)(\?|#|$)/i;
/** URL patterns that strongly suggest a segment even without a clear extension. */
const SEGMENT_HINT = /(?:^|[\/_-])(?:seg|segment|frag|fragment|chunk|init)[-_]?\d*(?:\.|\?|$)/i;

interface TabStore {
  streamsByUrl: Map<string, StreamInfo>;
  debug: DebugEntry[];
  /** URLs we've already decided one way or another, keyed by the disposition we chose. */
  decided: Map<string, DebugEntry['action']>;
  pageUrl?: string;
  notifyTimer?: number;
  notifyPending: boolean;
}

const tabStores = new Map<number, TabStore>();
/** URLs we've already kicked off a probe for, to avoid duplicate work. */
const inflight = new Set<string>();

function getStore(tabId: number): TabStore {
  let s = tabStores.get(tabId);
  if (!s) {
    s = { streamsByUrl: new Map(), debug: [], decided: new Map(), notifyPending: false };
    tabStores.set(tabId, s);
  }
  return s;
}

function recordDebug(store: TabStore, entry: DebugEntry): void {
  store.debug.push(entry);
  if (store.debug.length > MAX_DEBUG_ENTRIES_PER_TAB) {
    store.debug.splice(0, store.debug.length - MAX_DEBUG_ENTRIES_PER_TAB);
  }
}

function isMediaContentType(ct?: string): boolean {
  if (!ct) return false;
  const lower = ct.toLowerCase().split(';')[0]?.trim() ?? '';
  if (MEDIA_CONTENT_TYPES.has(lower)) return true;
  if (lower === 'video/mp2t') return false; // MPEG-TS segment — not worth probing in this build
  return MEDIA_CONTENT_TYPE_PREFIXES.some(p => lower.startsWith(p));
}

/**
 * Classify a URL into a disposition + reason. Returned reason is exposed in
 * the debug panel — phrase it as something a human can act on.
 *
 * `.ts` / `.m4s` URLs are normally segments (so we ignore them) but if the
 * browser is requesting one as a top-level navigation the user is treating it
 * as a standalone file — we honour that and probe.
 */
function classify(url: string, contentType?: string, resourceType?: string): { action: DebugEntry['action']; reason: string } {
  const topLevel = resourceType === 'main_frame' || resourceType === 'sub_frame';
  if (SEGMENT_EXT.test(url)) {
    if (topLevel) return { action: 'probed', reason: `top-level navigation to ${resourceType} (treated as standalone)` };
    return { action: 'ignored', reason: 'segment extension (.ts/.m4s/.aac/.m4f/.vtt)' };
  }
  if (SEGMENT_HINT.test(url)) {
    if (topLevel) return { action: 'probed', reason: `top-level navigation to ${resourceType} (treated as standalone)` };
    return { action: 'ignored', reason: 'URL path looks like a segment (seg/frag/chunk/init)' };
  }
  if (contentType) {
    const lower = contentType.toLowerCase().split(';')[0]?.trim() ?? '';
    if (lower === 'video/mp2t' && !topLevel) return { action: 'ignored', reason: 'MPEG-TS segment content-type' };
    if (lower === 'video/mp2t' && topLevel) return { action: 'probed', reason: 'top-level MPEG-TS navigation' };
  }
  if (PROBE_EXT.test(url)) return { action: 'probed', reason: 'manifest/container extension match' };
  if (isMediaContentType(contentType)) return { action: 'probed', reason: `media content-type (${contentType})` };
  return { action: 'ignored', reason: 'no manifest extension and no media content-type' };
}

function updateBadge(tabId: number): void {
  const n = tabStores.get(tabId)?.streamsByUrl.size ?? 0;
  const text = n > 0 ? String(n) : '';
  chrome.action.setBadgeBackgroundColor({ color: '#1d4ed8', tabId }).catch(() => { /* tab may be gone */ });
  chrome.action.setBadgeText({ text, tabId }).catch(() => { /* tab may be gone */ });
}

/** Debounced "streams changed" notification to popup + content script. */
function notifyTab(store: TabStore, tabId: number): void {
  store.notifyPending = true;
  if (store.notifyTimer !== undefined) return;
  store.notifyTimer = (setTimeout(() => {
    store.notifyTimer = undefined;
    if (!store.notifyPending) return;
    store.notifyPending = false;
    chrome.tabs.sendMessage(tabId, { type: 'STREAMS_UPDATED', tabId } satisfies Msg).catch(() => { /* no content script listening */ });
    chrome.runtime.sendMessage({ type: 'STREAMS_UPDATED', tabId } satisfies Msg).catch(() => { /* no popup listening */ });
  }, NOTIFY_DEBOUNCE_MS) as unknown as number);
}

interface InspectedRequest {
  tabId: number;
  url: string;
  contentType?: string;
  resourceType?: string;
}

function inspect({ tabId, url, contentType, resourceType }: InspectedRequest): void {
  if (tabId < 0) return;
  const store = getStore(tabId);

  // Skip if we already made a decision about this URL — but if we previously
  // ignored and now we have a content-type we'd want to probe with, re-evaluate.
  const prior = store.decided.get(url);
  if (prior === 'probed' || prior === 'duplicate' || prior === 'capped') return;

  const decision = classify(url, contentType, resourceType);
  if (decision.action === 'ignored') {
    if (prior !== 'ignored') {
      store.decided.set(url, 'ignored');
      recordDebug(store, { url, action: 'ignored', reason: decision.reason, contentType, resourceType, at: Date.now() });
    }
    return;
  }

  // It's a candidate. Cap or dedupe before probing.
  if (store.streamsByUrl.has(url)) {
    store.decided.set(url, 'duplicate');
    recordDebug(store, { url, action: 'duplicate', reason: 'already tracked', contentType, resourceType, at: Date.now() });
    return;
  }
  if (store.streamsByUrl.size >= MAX_STREAMS_PER_TAB) {
    store.decided.set(url, 'capped');
    recordDebug(store, { url, action: 'capped', reason: `cap of ${MAX_STREAMS_PER_TAB} streams/tab reached`, contentType, resourceType, at: Date.now() });
    return;
  }
  store.decided.set(url, 'probed');
  recordDebug(store, { url, action: 'probed', reason: decision.reason, contentType, resourceType, at: Date.now() });

  store.streamsByUrl.set(url, {
    url,
    format: detectFormat(url, { contentType }),
    tracks: [],
    fetchedAt: Date.now(),
    partial: true,
  });
  updateBadge(tabId);
  notifyTab(store, tabId);

  void doProbe(tabId, store, url, contentType);
}

async function doProbe(tabId: number, store: TabStore, url: string, contentType?: string): Promise<void> {
  if (inflight.has(url)) return;
  inflight.add(url);
  try {
    const info = await probe(url, { contentType });
    if (info) {
      info.tabId = tabId;
      info.pageUrl = store.pageUrl;
      store.streamsByUrl.set(url, info);
      updateBadge(tabId);
      notifyTab(store, tabId);
    } else {
      store.streamsByUrl.delete(url);
      updateBadge(tabId);
    }
  } catch (e) {
    const existing = store.streamsByUrl.get(url);
    if (existing) {
      existing.error = (e as Error).message;
      existing.partial = true;
      store.streamsByUrl.set(url, existing);
      notifyTab(store, tabId);
    }
  } finally {
    inflight.delete(url);
  }
}

// 1. Cheap pre-filter at request start — catches manifest URLs even when the
//    server doesn't send a useful Content-Type.
chrome.webRequest.onBeforeRequest.addListener(
  details => {
    if (details.tabId < 0) return;
    // Skip URLs whose path is obviously a segment — saves us from logging
    // every single chunk on a streaming page. Exception: top-level navigations
    // (the user opening a .ts URL directly in a tab) — those reach `inspect`
    // and `classify()` promotes them back to probed.
    const topLevel = details.type === 'main_frame' || details.type === 'sub_frame';
    if (!topLevel && (SEGMENT_EXT.test(details.url) || SEGMENT_HINT.test(details.url))) return;
    inspect({ tabId: details.tabId, url: details.url, resourceType: details.type });
  },
  { urls: ['<all_urls>'] },
);

// 2. Authoritative pass once headers arrive — uses Content-Type to catch URLs
//    that aren't obvious from the extension alone.
chrome.webRequest.onResponseStarted.addListener(
  details => {
    if (details.tabId < 0) return;
    const ct = details.responseHeaders?.find(h => h.name.toLowerCase() === 'content-type')?.value;
    inspect({ tabId: details.tabId, url: details.url, contentType: ct, resourceType: details.type });
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders'],
);

// Clear per-tab state on top-frame navigation.
chrome.webNavigation.onBeforeNavigate.addListener(details => {
  if (details.frameId !== 0) return;
  const store = tabStores.get(details.tabId);
  if (store?.notifyTimer !== undefined) clearTimeout(store.notifyTimer);
  tabStores.delete(details.tabId);
  updateBadge(details.tabId);
});

chrome.tabs.onRemoved.addListener(tabId => {
  const store = tabStores.get(tabId);
  if (store?.notifyTimer !== undefined) clearTimeout(store.notifyTimer);
  tabStores.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    const s = getStore(tabId);
    s.pageUrl = changeInfo.url;
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => updateBadge(tabId));

chrome.runtime.onMessage.addListener((msg: Msg, sender, sendResponse) => {
  if (msg.type === 'GET_STREAMS_FOR_TAB') {
    const tabId = msg.tabId ?? sender.tab?.id;
    if (tabId === undefined) {
      sendResponse({ streams: [] } satisfies StreamsResponse);
      return false;
    }
    const list = Array.from(tabStores.get(tabId)?.streamsByUrl.values() ?? []);
    sendResponse({ streams: list } satisfies StreamsResponse);
    return false;
  }
  if (msg.type === 'GET_STREAMS_FOR_PAGE') {
    const tabId = sender.tab?.id;
    if (tabId === undefined) {
      sendResponse({ streams: [] } satisfies StreamsResponse);
      return false;
    }
    const list = Array.from(tabStores.get(tabId)?.streamsByUrl.values() ?? []);
    sendResponse({ streams: list } satisfies StreamsResponse);
    return false;
  }
  if (msg.type === 'GET_DEBUG_FOR_TAB') {
    const tabId = msg.tabId ?? sender.tab?.id;
    if (tabId === undefined) {
      sendResponse({ entries: [] } satisfies DebugResponse);
      return false;
    }
    const entries = tabStores.get(tabId)?.debug.slice().reverse() ?? [];
    sendResponse({ entries } satisfies DebugResponse);
    return false;
  }
  if (msg.type === 'REPROBE') {
    const tabId = sender.tab?.id ?? -1;
    if (tabId >= 0) {
      const store = getStore(tabId);
      store.streamsByUrl.delete(msg.url);
      store.decided.delete(msg.url);
      inflight.delete(msg.url);
      inspect({ tabId, url: msg.url });
    }
    sendResponse({ ok: true });
    return false;
  }
  return false;
});
