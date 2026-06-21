/**
 * Dispatcher: given a URL + (optional) content-type hint, pick a parser.
 */
import type { StreamInfo, StreamFormat } from '../types';
import { parseMp4 } from './mp4';
import { parseHls } from './hls';
import { parseMpegTs } from './mpegts';
import { parseWebm } from './webm';
import { parseDash } from './dash';

export interface ProbeHints {
  contentType?: string;
}

export function detectFormat(url: string, hints: ProbeHints = {}): StreamFormat {
  const ct = (hints.contentType ?? '').toLowerCase().split(';')[0]?.trim();
  if (ct) {
    if (ct === 'application/vnd.apple.mpegurl' || ct === 'application/x-mpegurl' || ct === 'audio/mpegurl') return 'hls';
    if (ct === 'application/dash+xml') return 'dash';
    if (ct === 'video/mp4' || ct === 'audio/mp4' || ct === 'application/mp4') return 'mp4';
    if (ct === 'video/webm' || ct === 'audio/webm') return 'webm';
    if (ct === 'video/quicktime') return 'mov';
    if (ct === 'video/mp2t') return 'mpegts';
  }
  try {
    const u = new URL(url);
    const path = u.pathname.toLowerCase();
    if (path.endsWith('.m3u8')) return 'hls';
    if (path.endsWith('.mpd')) return 'dash';
    if (path.endsWith('.mp4') || path.endsWith('.m4v') || path.endsWith('.m4a') || path.endsWith('.m4s')) return 'mp4';
    if (path.endsWith('.mov')) return 'mov';
    if (path.endsWith('.webm')) return 'webm';
    if (path.endsWith('.ts')) return 'mpegts';
  } catch { /* ignore */ }
  return 'unknown';
}

export async function probe(url: string, hints: ProbeHints = {}, signal?: AbortSignal): Promise<StreamInfo | null> {
  const fmt = detectFormat(url, hints);
  switch (fmt) {
    case 'hls':
      return parseHls(url, signal);
    case 'mp4':
    case 'mov':
    case 'fmp4':
      return parseMp4(url, signal);
    case 'mpegts':
      return parseMpegTs(url, signal);
    case 'webm':
      return parseWebm(url, signal);
    case 'dash':
      return parseDash(url, signal);
    case 'unknown':
    default:
      return null;
  }
}
