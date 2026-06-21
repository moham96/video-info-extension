/**
 * MPEG-DASH (.mpd) parser. Service workers don't have a DOMParser, so we use
 * a tiny hand-rolled XML walker — DASH manifests are simple enough that we
 * don't need a full conformant parser.
 *
 * For each Representation we extract codec / bandwidth / resolution / fps,
 * then resolve its initialization-segment URL (via SegmentTemplate,
 * SegmentList or SegmentBase) and hand the first variant's init to the MP4
 * parser for full track detail.
 *
 * Spec ref: ISO/IEC 23009-1 (MPEG-DASH).
 */

import { fetchText } from '../util/range-fetch';
import { parseMp4 } from './mp4';
import type { HlsVariant, StreamInfo } from '../types';
import { friendlyCodec } from '../util/format';

// ---------------------------------------------------------------- XML parser
interface XmlEl {
  tag: string;
  attrs: Record<string, string>;
  children: XmlEl[];
  text: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/**
 * Minimal XML parser. Handles opening/closing/self-closing tags, attributes
 * (both quote styles), comments and XML declarations. Drops namespace prefixes
 * on tag names (`<dash:Representation>` → `Representation`) so callers don't
 * need to know about them.
 */
function parseXml(xml: string): XmlEl | null {
  const src = xml
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');

  const root: XmlEl = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack: XmlEl[] = [root];
  // Match: opening (<tag ...>), self-closing (<tag .../>), or closing (</tag>).
  const tagRe = /<\s*(\/?)\s*([A-Za-z_][\w.:-]*)([^>]*?)(\/?)\s*>/g;
  const attrRe = /([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

  let lastEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(src)) !== null) {
    const slash = m[1];
    const rawName = m[2]!;
    const attrsStr = m[3] ?? '';
    const selfClose = m[4];
    const name = rawName.includes(':') ? rawName.split(':').pop()! : rawName;
    const text = src.slice(lastEnd, m.index).trim();
    if (text) stack[stack.length - 1]!.text += decodeEntities(text);
    lastEnd = m.index + m[0].length;

    if (slash) {
      // Closing — pop until we find the matching tag.
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]!.tag === name) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const attrs: Record<string, string> = {};
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrsStr)) !== null) {
      const key = am[1]!.includes(':') ? am[1]!.split(':').pop()! : am[1]!;
      attrs[key] = decodeEntities(am[2] ?? am[3] ?? '');
    }
    const el: XmlEl = { tag: name, attrs, children: [], text: '' };
    stack[stack.length - 1]!.children.push(el);
    if (!selfClose) stack.push(el);
  }
  return root.children[0] ?? null;
}

function findChildren(el: XmlEl, tag: string): XmlEl[] {
  return el.children.filter(c => c.tag === tag);
}
function findChild(el: XmlEl, tag: string): XmlEl | undefined {
  return el.children.find(c => c.tag === tag);
}

// ---------------------------------------------------------------- DASH walk

interface DashRep {
  id?: string;
  bandwidth?: number;
  width?: number;
  height?: number;
  frameRate?: number;
  codecs?: string;
  mimeType?: string;
  contentType?: string; // 'video' | 'audio' | 'text' (from AdaptationSet)
  initUrl?: string;
  /** Byte range when the init is inside the same file as the segments (SegmentBase). */
  initRange?: { start: number; end: number };
  baseUrl: string;
}

/** Resolve a list of `<BaseURL>` children against an outer base URL. */
function resolveBaseUrls(parent: XmlEl, outerBase: string): string {
  const bu = findChild(parent, 'BaseURL');
  if (!bu) return outerBase;
  try { return new URL(bu.text || '.', outerBase).toString(); } catch { return outerBase; }
}

function parseFrameRate(s: string | undefined): number | undefined {
  if (!s) return undefined;
  // DASH frameRate can be "30", "30000", or "30000/1001"
  const m = /^(\d+)(?:\/(\d+))?$/.exec(s.trim());
  if (!m) return undefined;
  const num = Number(m[1]);
  const den = m[2] ? Number(m[2]) : 1;
  if (!den) return undefined;
  return num / den;
}

function parseDuration(s: string | undefined): number | undefined {
  if (!s) return undefined;
  // ISO 8601 duration: e.g. "PT0H2M30.5S"
  const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s.trim());
  if (!m) return undefined;
  const [, , , d, h, mi, sec] = m;
  return (Number(d ?? 0) * 86400) + (Number(h ?? 0) * 3600) + (Number(mi ?? 0) * 60) + Number(sec ?? 0);
}

/** Substitute $RepresentationID$ / $Bandwidth$ tokens in a SegmentTemplate URL. */
function expandTemplate(tmpl: string, rep: DashRep): string {
  return tmpl
    .replace(/\$RepresentationID\$/g, rep.id ?? '')
    .replace(/\$Bandwidth\$/g, String(rep.bandwidth ?? 0))
    .replace(/\$\$/g, '$');
}

/** Walk one Representation, picking up the inherited SegmentTemplate / BaseURL. */
function buildRepresentation(
  rep: XmlEl,
  adaptation: XmlEl,
  period: XmlEl,
  mpdBaseUrl: string,
): DashRep {
  const out: DashRep = { baseUrl: mpdBaseUrl };

  // Inherit codecs, mimeType, width/height/frameRate from AdaptationSet, then
  // override with Representation's own attrs.
  const inheritFrom = (el: XmlEl) => {
    if (el.attrs.codecs)    out.codecs = el.attrs.codecs;
    if (el.attrs.mimeType)  out.mimeType = el.attrs.mimeType;
    if (el.attrs.width)     out.width = Number(el.attrs.width);
    if (el.attrs.height)    out.height = Number(el.attrs.height);
    if (el.attrs.frameRate) out.frameRate = parseFrameRate(el.attrs.frameRate);
    if (el.attrs.contentType) out.contentType = el.attrs.contentType;
  };
  inheritFrom(adaptation);
  inheritFrom(rep);
  if (rep.attrs.id)        out.id = rep.attrs.id;
  if (rep.attrs.bandwidth) out.bandwidth = Number(rep.attrs.bandwidth);

  // BaseURL chain: MPD ← Period ← AdaptationSet ← Representation
  let base = mpdBaseUrl;
  base = resolveBaseUrls(period, base);
  base = resolveBaseUrls(adaptation, base);
  base = resolveBaseUrls(rep, base);
  out.baseUrl = base;

  // Init-segment resolution. Look at Representation first, fall back to
  // AdaptationSet (DASH allows the template to live at either level).
  const segTemplate = findChild(rep, 'SegmentTemplate') ?? findChild(adaptation, 'SegmentTemplate');
  const segList = findChild(rep, 'SegmentList') ?? findChild(adaptation, 'SegmentList');
  const segBase = findChild(rep, 'SegmentBase') ?? findChild(adaptation, 'SegmentBase');

  if (segTemplate) {
    const initTmpl = segTemplate.attrs.initialization ?? segTemplate.attrs.initialisation;
    if (initTmpl) {
      try { out.initUrl = new URL(expandTemplate(initTmpl, out), base).toString(); }
      catch { /* leave undefined */ }
    }
  } else if (segList) {
    const init = findChild(segList, 'Initialization') ?? findChild(segList, 'Initialisation');
    if (init?.attrs.sourceURL) {
      try { out.initUrl = new URL(init.attrs.sourceURL, base).toString(); }
      catch { /* ignore */ }
    } else if (init?.attrs.range) {
      const range = parseByteRange(init.attrs.range);
      if (range) { out.initUrl = base; out.initRange = range; }
    }
  } else if (segBase) {
    const init = findChild(segBase, 'Initialization') ?? findChild(segBase, 'Initialisation');
    if (init?.attrs.range) {
      const range = parseByteRange(init.attrs.range);
      if (range) { out.initUrl = base; out.initRange = range; }
    } else {
      out.initUrl = base;
    }
  } else {
    // No segment info — the BaseURL itself might be the full file.
    out.initUrl = base;
  }

  return out;
}

/**
 * Friendlify a DASH @profiles attribute. Strips the
 * `urn:mpeg:dash:profile:` URN prefix and keeps a short label.
 * `urn:mpeg:dash:profile:isoff-live:2011,urn:hbbtv:...` → `isoff-live:2011`
 */
function simplifyProfiles(p: string | undefined): string {
  if (!p) return 'dash';
  const first = p.split(',')[0]!.trim();
  const m = /:dash:profile:(.+)$/.exec(first);
  if (m) return m[1]!;
  // Fallback: last colon-separated chunk.
  const parts = first.split(':');
  return parts.slice(-2).join(':') || 'dash';
}

function parseByteRange(s: string): { start: number; end: number } | undefined {
  const m = /^(\d+)-(\d+)$/.exec(s.trim());
  if (!m) return undefined;
  return { start: Number(m[1]), end: Number(m[2]) };
}

function repToVariant(rep: DashRep): HlsVariant {
  return {
    url: rep.initUrl ?? rep.baseUrl,
    bandwidth: rep.bandwidth,
    width: rep.width,
    height: rep.height,
    fps: rep.frameRate,
    codecs: rep.codecs,
  };
}

export async function parseDash(url: string, signal?: AbortSignal): Promise<StreamInfo> {
  const info: StreamInfo = {
    url,
    format: 'dash',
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

  const mpd = parseXml(text);
  if (!mpd || mpd.tag !== 'MPD') {
    info.error = 'not a DASH manifest (no <MPD> root)';
    return info;
  }
  info.container = simplifyProfiles(mpd.attrs.profiles);

  // Top-level duration is optional; live streams use mediaPresentationDuration.
  const totalDuration = parseDuration(mpd.attrs.mediaPresentationDuration);
  if (totalDuration) info.durationSec = totalDuration;

  const isLive = mpd.attrs.type === 'dynamic';

  // Resolve MPD base URL (default: the URL itself; can be overridden by top-level <BaseURL>).
  const mpdBase = resolveBaseUrls(mpd, url);

  const reps: DashRep[] = [];
  for (const period of findChildren(mpd, 'Period')) {
    const periodBase = resolveBaseUrls(period, mpdBase);
    for (const adaptation of findChildren(period, 'AdaptationSet')) {
      for (const rep of findChildren(adaptation, 'Representation')) {
        reps.push(buildRepresentation(rep, adaptation, period, periodBase));
      }
    }
  }

  if (reps.length === 0) {
    info.error = isLive
      ? 'live DASH manifest with no Periods/Representations parsed'
      : 'no Representations found in manifest';
    return info;
  }

  info.variants = reps.map(repToVariant);

  // Pick the highest-bandwidth video Representation for a summary.
  const videoReps = reps.filter(r =>
    (r.contentType === 'video' || (r.mimeType?.startsWith('video/') ?? false)) &&
    !(r.contentType === 'audio' || (r.mimeType?.startsWith('audio/') ?? false))
  );
  const best = (videoReps.length > 0 ? videoReps : reps)
    .slice()
    .sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0];

  if (best?.codecs) {
    const codec = best.codecs.split(',')[0]!.trim();
    info.tracks.push({
      kind: 'video',
      codec,
      codecName: friendlyCodec(codec),
      width: best.width,
      height: best.height,
      fps: best.frameRate,
      bitrate: best.bandwidth,
    });
  }
  if (best?.bandwidth) info.overallBitrate = best.bandwidth;

  // If the best variant has an init segment we can probe, surface full info.
  if (best?.initUrl && !best.initRange) {
    try {
      const sub = await parseMp4(best.initUrl, signal);
      if (sub.tracks.length > 0) {
        info.tracks = sub.tracks;
        info.note = `tracks resolved via DASH init segment: ${best.initUrl}`;
      }
    } catch (e) {
      info.error = (info.error ? info.error + '; ' : '') + 'init probe failed: ' + (e as Error).message;
    }
  }

  info.partial = false;
  if (isLive && !info.durationSec) info.note = (info.note ? info.note + '; ' : '') + 'live MPD (type=dynamic) — duration is open-ended';
  return info;
}
