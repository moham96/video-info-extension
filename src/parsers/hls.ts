/**
 * HLS (RFC 8216) playlist parser plus optional segment probing.
 *
 * For a master playlist we extract every #EXT-X-STREAM-INF variant.
 * For a media playlist we list segments, derive duration, and — if the first
 * segment is fMP4 (#EXT-X-MAP) — hand it to the MP4 parser so we get codec /
 * resolution / fps without downloading more than the init segment.
 */

import { fetchText } from '../util/range-fetch';
import { parseMp4 } from './mp4';
import { parseMpegTs } from './mpegts';
import type { HlsVariant, StreamInfo, TrackInfo } from '../types';
import { friendlyCodec } from '../util/format';

interface MediaPlaylist {
  isMaster: false;
  targetDuration?: number;
  totalDuration: number;
  segmentCount: number;
  initUrl?: string;
  firstSegmentUrl?: string;
  segmentExt?: string; // ".m4s" / ".ts" / ".mp4"
}

interface MasterPlaylist {
  isMaster: true;
  variants: HlsVariant[];
}

type Parsed = MasterPlaylist | MediaPlaylist;

function parsePlaylistText(text: string, baseUrl: string): Parsed {
  const lines = text.split(/\r?\n/);
  if (!lines[0]?.startsWith('#EXTM3U')) {
    throw new Error('Not an HLS playlist (missing #EXTM3U)');
  }

  // Determine type by looking for STREAM-INF (master) vs EXTINF/MEDIA-SEQUENCE/TARGETDURATION (media).
  const isMaster = lines.some(l => l.startsWith('#EXT-X-STREAM-INF'));

  if (isMaster) {
    const variants: HlsVariant[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
      const attrs = parseAttrList(line.slice(line.indexOf(':') + 1));
      // The URI is on the next non-comment, non-blank line.
      let uri: string | undefined;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j]!.trim();
        if (!l) continue;
        if (l.startsWith('#')) continue;
        uri = l;
        break;
      }
      if (!uri) continue;
      const res = attrs.RESOLUTION ? parseResolution(attrs.RESOLUTION) : undefined;
      variants.push({
        url: new URL(uri, baseUrl).toString(),
        bandwidth: attrs.BANDWIDTH ? Number(attrs.BANDWIDTH) : undefined,
        averageBandwidth: attrs['AVERAGE-BANDWIDTH'] ? Number(attrs['AVERAGE-BANDWIDTH']) : undefined,
        width: res?.w,
        height: res?.h,
        fps: attrs['FRAME-RATE'] ? Number(attrs['FRAME-RATE']) : undefined,
        codecs: attrs.CODECS,
      });
    }
    return { isMaster: true, variants };
  }

  let targetDuration: number | undefined;
  let totalDuration = 0;
  let segmentCount = 0;
  let initUrl: string | undefined;
  let firstSegmentUrl: string | undefined;
  let nextDuration: number | undefined;
  let segmentExt: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-TARGETDURATION')) {
      targetDuration = Number(line.split(':')[1]);
    } else if (line.startsWith('#EXTINF')) {
      const m = /:([0-9.]+)/.exec(line);
      if (m) nextDuration = Number(m[1]);
    } else if (line.startsWith('#EXT-X-MAP')) {
      const attrs = parseAttrList(line.slice(line.indexOf(':') + 1));
      if (attrs.URI) initUrl = new URL(attrs.URI, baseUrl).toString();
    } else if (!line.startsWith('#')) {
      const url = new URL(line, baseUrl).toString();
      if (!firstSegmentUrl) {
        firstSegmentUrl = url;
        const m = /\.([a-zA-Z0-9]+)(?:\?|$)/.exec(url);
        if (m) segmentExt = '.' + m[1]!.toLowerCase();
      }
      if (nextDuration !== undefined) totalDuration += nextDuration;
      nextDuration = undefined;
      segmentCount += 1;
    }
  }

  return {
    isMaster: false,
    targetDuration,
    totalDuration,
    segmentCount,
    initUrl,
    firstSegmentUrl,
    segmentExt,
  };
}

/** Parse `KEY=VAL,KEY="quoted val",...`. Values may be quoted or bare. */
function parseAttrList(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < s.length) {
    // skip whitespace and commas
    while (i < s.length && (s[i] === ',' || s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) break;
    const eq = s.indexOf('=', i);
    if (eq === -1) break;
    const key = s.slice(i, eq).trim();
    let j = eq + 1;
    let val: string;
    if (s[j] === '"') {
      const end = s.indexOf('"', j + 1);
      if (end === -1) break;
      val = s.slice(j + 1, end);
      j = end + 1;
    } else {
      let end = j;
      while (end < s.length && s[end] !== ',') end++;
      val = s.slice(j, end).trim();
      j = end;
    }
    out[key] = val;
    i = j;
  }
  return out;
}

function parseResolution(s: string): { w: number; h: number } | undefined {
  const m = /(\d+)x(\d+)/.exec(s);
  if (!m) return undefined;
  return { w: Number(m[1]), h: Number(m[2]) };
}

/** Parse a CODECS attribute (comma-separated RFC 6381 list) into TrackInfo[]. */
function tracksFromCodecsString(codecs: string): TrackInfo[] {
  return codecs.split(',').map(c => c.trim()).filter(Boolean).map(codec => {
    const kind: TrackInfo['kind'] =
      codec.startsWith('avc') || codec.startsWith('hev') || codec.startsWith('hvc') ||
      codec.startsWith('av01') || codec.startsWith('vp0')
        ? 'video'
        : 'audio';
    return { kind, codec, codecName: friendlyCodec(codec) };
  });
}

export async function parseHls(url: string, signal?: AbortSignal): Promise<StreamInfo> {
  const info: StreamInfo = {
    url,
    format: 'hls',
    tracks: [],
    fetchedAt: Date.now(),
    partial: true,
  };

  let text: string;
  try {
    text = await fetchText(url, signal);
  } catch (e) {
    info.error = (e as Error).message;
    return info;
  }

  let parsed: Parsed;
  try {
    parsed = parsePlaylistText(text, url);
  } catch (e) {
    info.error = (e as Error).message;
    return info;
  }

  if (parsed.isMaster) {
    info.variants = parsed.variants;
    // Best-variant summary so the popup has something to show by default.
    const best = parsed.variants
      .slice()
      .sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0];
    if (best) {
      info.overallBitrate = best.bandwidth;
      if (best.codecs) info.tracks.push(...tracksFromCodecsString(best.codecs));
      // Surface resolution/fps from the variant tag onto the first video track.
      const vid = info.tracks.find(t => t.kind === 'video');
      if (vid) {
        if (best.width) vid.width = best.width;
        if (best.height) vid.height = best.height;
        if (best.fps) vid.fps = best.fps;
      } else if (best.width || best.height || best.fps) {
        info.tracks.push({ kind: 'video', width: best.width, height: best.height, fps: best.fps });
      }
    }
    info.partial = false; // we have a structured view; deeper probing is optional
    return info;
  }

  // Media playlist: derive duration, then probe the init or first segment.
  info.durationSec = parsed.totalDuration || undefined;

  const probeTarget = parsed.initUrl ?? parsed.firstSegmentUrl;
  const ext = parsed.segmentExt ?? '';
  const looksLikeMp4 = parsed.initUrl !== undefined
    || ext === '.m4s' || ext === '.mp4' || ext === '.cmfv' || ext === '.cmfa';

  if (probeTarget && looksLikeMp4) {
    try {
      const sub = await parseMp4(probeTarget, signal);
      // Merge child info into ours.
      info.format = 'fmp4';
      info.container = sub.container;
      info.tracks = sub.tracks;
      if (!info.durationSec && sub.durationSec) info.durationSec = sub.durationSec;
      if (sub.overallBitrate) info.overallBitrate = sub.overallBitrate;
      info.partial = sub.partial;
      if (sub.error) info.error = sub.error;
    } catch (e) {
      info.error = (info.error ? info.error + '; ' : '') + 'segment probe failed: ' + (e as Error).message;
    }
  } else if (probeTarget && ext === '.ts') {
    try {
      const sub = await parseMpegTs(probeTarget, signal);
      info.format = 'mpegts';
      info.tracks = sub.tracks;
      if (sub.error) info.error = sub.error;
      if (!info.durationSec && sub.durationSec) info.durationSec = sub.durationSec;
      info.partial = sub.partial;
    } catch (e) {
      info.error = (info.error ? info.error + '; ' : '') + 'TS segment probe failed: ' + (e as Error).message;
    }
  }

  return info;
}
