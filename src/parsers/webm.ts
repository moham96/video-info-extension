/**
 * WebM / Matroska parser. EBML container — every element is
 * `[ID(vint, marker preserved)] [size(vint, marker masked)] [body of size bytes]`.
 *
 * We never download the whole file. Most real-world WebMs put `Info` and
 * `Tracks` near the start of the `Segment` (before any `Cluster`), so the
 * initial 256 KiB head is normally enough. If we don't see them in the head,
 * we follow the `SeekHead` (if present) to fetch only the byte ranges
 * advertised there.
 *
 * Spec refs: Matroska element IDs at https://www.matroska.org/technical/elements.html
 */

import { fetchRange } from '../util/range-fetch';
import type { StreamInfo, TrackInfo } from '../types';
import { friendlyCodec } from '../util/format';

const INITIAL_CHUNK = 256 * 1024;
const SEGMENT_FOLLOW_CHUNK = 256 * 1024;

// ---------- Element IDs (in decimal but commented in hex for sanity) ----------
const ID = {
  EBML:        0x1A45DFA3,
  DocType:     0x4282,

  Segment:     0x18538067,
  SeekHead:    0x114D9B74,
  Seek:        0x4DBB,
  SeekID:      0x53AB,
  SeekPosition:0x53AC,

  Info:        0x1549A966,
  TimecodeScale: 0x2AD7B1,
  Duration:    0x4489,
  Title:       0x7BA9,
  MuxingApp:   0x4D80,
  WritingApp:  0x5741,

  Tracks:      0x1654AE6B,
  TrackEntry:  0xAE,
  TrackNumber: 0xD7,
  TrackType:   0x83,
  CodecID:     0x86,
  CodecPrivate:0x63A2,
  Language:    0x22B59C,
  DefaultDuration: 0x23E383,
  Name:        0x536E,

  Video:       0xE0,
  PixelWidth:  0xB0,
  PixelHeight: 0xBA,
  DisplayWidth:0x54B0,
  DisplayHeight:0x54BA,
  ColourSpace: 0x2EB524,

  Audio:       0xE1,
  SamplingFrequency: 0xB5,
  OutputSamplingFrequency: 0x78B5,
  Channels:    0x9F,
  BitDepth:    0x6264,

  Cluster:     0x1F43B675,
  Cues:        0x1C53BB6B,
} as const;

const TRACK_TYPE: Record<number, TrackInfo['kind']> = {
  1: 'video',
  2: 'audio',
  0x11: 'subtitle', // 17
};

/** EBML uses big-endian vints. Element IDs preserve the marker; sizes strip it. */
function vintLength(firstByte: number): number {
  if (firstByte === 0) return 0;
  // Length is the position (1-based) of the highest set bit from the MSB.
  for (let i = 0; i < 8; i++) {
    if (firstByte & (0x80 >> i)) return i + 1;
  }
  return 0;
}

interface VintResult { value: number; byteLen: number; }

function readId(bytes: Uint8Array, offset: number): VintResult | null {
  if (offset >= bytes.length) return null;
  const len = vintLength(bytes[offset]!);
  if (!len || offset + len > bytes.length) return null;
  // Combine bytes with multiplication to avoid 32-bit overflow on 4-byte IDs.
  let id = bytes[offset]!;
  for (let i = 1; i < len; i++) id = id * 256 + bytes[offset + i]!;
  return { value: id, byteLen: len };
}

function readSize(bytes: Uint8Array, offset: number): VintResult | null {
  if (offset >= bytes.length) return null;
  const len = vintLength(bytes[offset]!);
  if (!len || offset + len > bytes.length) return null;
  // Mask the leading marker bit and combine.
  let v = bytes[offset]! & (0xFF >> len);
  for (let i = 1; i < len; i++) v = v * 256 + bytes[offset + i]!;
  // "All ones in the masked bits" means "unknown size".
  const maxForLen = Math.pow(2, 7 * len) - 1;
  if (v === maxForLen) return { value: Infinity, byteLen: len };
  return { value: v, byteLen: len };
}

function readUint(bytes: Uint8Array, offset: number, len: number): number {
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + bytes[offset + i]!;
  return v;
}

function readFloat(bytes: Uint8Array, offset: number, len: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (len === 4) return view.getFloat32(offset);
  if (len === 8) return view.getFloat64(offset);
  if (len === 0) return 0;
  return 0;
}

const td = new TextDecoder('utf-8', { fatal: false });
function readString(bytes: Uint8Array, offset: number, len: number): string {
  return td.decode(bytes.subarray(offset, offset + len)).replace(/\0+$/, '');
}

interface EbmlElement {
  id: number;
  /** Offset in `bytes` where the body begins. */
  bodyOffset: number;
  /** Body length in bytes. `Infinity` for "unknown size" elements. */
  bodySize: number;
}

/** Read a single element header at `offset`. Returns null if truncated. */
function readElement(bytes: Uint8Array, offset: number): EbmlElement | null {
  const id = readId(bytes, offset);
  if (!id) return null;
  const size = readSize(bytes, offset + id.byteLen);
  if (!size) return null;
  return { id: id.value, bodyOffset: offset + id.byteLen + size.byteLen, bodySize: size.value };
}

/** Iterate top-level child elements within `[startOffset, endOffset)`. */
function* walk(bytes: Uint8Array, startOffset: number, endOffset: number): Generator<EbmlElement> {
  let cursor = startOffset;
  while (cursor < endOffset) {
    const el = readElement(bytes, cursor);
    if (!el) return;
    yield el;
    if (!isFinite(el.bodySize)) return; // can't safely advance past unknown-size element
    cursor = el.bodyOffset + el.bodySize;
  }
}

/** Map Matroska CodecID → RFC 6381 codec string (best effort, no CodecPrivate). */
function codecFromId(codecId: string): { codec: string; codecName?: string } {
  const k = codecId.toUpperCase();
  if (k === 'V_VP9')                 return { codec: 'vp9', codecName: 'VP9' };
  if (k === 'V_VP8')                 return { codec: 'vp8', codecName: 'VP8' };
  if (k === 'V_AV1')                 return { codec: 'av01', codecName: 'AV1' };
  if (k === 'V_MPEG4/ISO/AVC')       return { codec: 'avc1', codecName: 'H.264' };
  if (k === 'V_MPEGH/ISO/HEVC')      return { codec: 'hev1', codecName: 'HEVC (H.265)' };
  if (k === 'V_THEORA')              return { codec: 'theora', codecName: 'Theora' };
  if (k === 'V_MPEG2')               return { codec: 'mpeg2', codecName: 'MPEG-2 Video' };
  if (k === 'A_OPUS')                return { codec: 'opus', codecName: 'Opus' };
  if (k === 'A_VORBIS')              return { codec: 'vorbis', codecName: 'Vorbis' };
  if (k === 'A_AAC')                 return { codec: 'mp4a.40.2', codecName: friendlyCodec('mp4a.40.2') };
  if (k.startsWith('A_AAC/'))        return { codec: 'mp4a.40.2', codecName: friendlyCodec('mp4a.40.2') };
  if (k === 'A_FLAC')                return { codec: 'flac', codecName: 'FLAC' };
  if (k === 'A_AC3')                 return { codec: 'ac-3', codecName: 'AC-3' };
  if (k === 'A_EAC3')                return { codec: 'ec-3', codecName: 'E-AC-3' };
  if (k === 'A_MPEG/L3')             return { codec: 'mp3', codecName: 'MP3' };
  if (k === 'A_PCM/INT/LIT' || k === 'A_PCM/INT/BIG') return { codec: 'pcm', codecName: 'PCM' };
  if (k === 'S_TEXT/UTF8' || k === 'S_TEXT/WEBVTT')   return { codec: 'webvtt', codecName: 'WebVTT' };
  return { codec: codecId.toLowerCase() };
}

/**
 * Refine an H.264 codec string from CodecPrivate.
 * CodecPrivate for V_MPEG4/ISO/AVC is the raw AVCDecoderConfigurationRecord
 * (same payload as `avcC` in MP4) — 5 bytes at the start give us
 * configurationVersion + profile + constraint + level.
 */
function avcCodecFromPrivate(priv: Uint8Array): string | null {
  if (priv.length < 4) return null;
  const hex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
  return `avc1.${hex(priv[1]!)}${hex(priv[2]!)}${hex(priv[3]!)}`;
}

interface ParsedTrack extends TrackInfo {}

function parseTrackEntry(bytes: Uint8Array, entry: EbmlElement): ParsedTrack | null {
  if (!isFinite(entry.bodySize)) return null;
  const t: ParsedTrack = { kind: 'unknown' };
  let codecId: string | undefined;
  let codecPrivate: Uint8Array | undefined;
  let defaultDurationNs: number | undefined;

  for (const child of walk(bytes, entry.bodyOffset, entry.bodyOffset + entry.bodySize)) {
    switch (child.id) {
      case ID.TrackType: {
        const tt = readUint(bytes, child.bodyOffset, child.bodySize);
        t.kind = TRACK_TYPE[tt] ?? 'unknown';
        break;
      }
      case ID.CodecID:
        codecId = readString(bytes, child.bodyOffset, child.bodySize);
        break;
      case ID.CodecPrivate:
        codecPrivate = bytes.subarray(child.bodyOffset, child.bodyOffset + child.bodySize);
        break;
      case ID.Language: {
        const lang = readString(bytes, child.bodyOffset, child.bodySize);
        if (lang) t.language = lang;
        break;
      }
      case ID.DefaultDuration:
        defaultDurationNs = readUint(bytes, child.bodyOffset, child.bodySize);
        break;
      case ID.Video: {
        for (const v of walk(bytes, child.bodyOffset, child.bodyOffset + child.bodySize)) {
          if (v.id === ID.PixelWidth)  t.width  = readUint(bytes, v.bodyOffset, v.bodySize);
          else if (v.id === ID.PixelHeight) t.height = readUint(bytes, v.bodyOffset, v.bodySize);
          else if (v.id === ID.DisplayWidth && !t.width)  t.width  = readUint(bytes, v.bodyOffset, v.bodySize);
          else if (v.id === ID.DisplayHeight && !t.height) t.height = readUint(bytes, v.bodyOffset, v.bodySize);
        }
        break;
      }
      case ID.Audio: {
        for (const a of walk(bytes, child.bodyOffset, child.bodyOffset + child.bodySize)) {
          if (a.id === ID.SamplingFrequency) t.sampleRate = Math.round(readFloat(bytes, a.bodyOffset, a.bodySize));
          else if (a.id === ID.OutputSamplingFrequency) t.sampleRate = Math.round(readFloat(bytes, a.bodyOffset, a.bodySize));
          else if (a.id === ID.Channels) t.channels = readUint(bytes, a.bodyOffset, a.bodySize);
        }
        break;
      }
      default: /* ignore Name, FlagDefault, FlagForced, ContentEncodings, etc. */
    }
  }

  if (codecId) {
    const mapped = codecFromId(codecId);
    t.codec = mapped.codec;
    if (mapped.codecName) t.codecName = mapped.codecName;
    // Refine AVC string from CodecPrivate when available.
    if (codecId.toUpperCase() === 'V_MPEG4/ISO/AVC' && codecPrivate) {
      const refined = avcCodecFromPrivate(codecPrivate);
      if (refined) {
        t.codec = refined;
        t.codecName = friendlyCodec(refined);
      }
    }
  }

  if (defaultDurationNs && defaultDurationNs > 0 && t.kind === 'video') {
    t.fps = 1_000_000_000 / defaultDurationNs;
  }

  return t;
}

interface ParsedHeader { docType: string; }
function parseEbmlHeader(bytes: Uint8Array, header: EbmlElement): ParsedHeader {
  let docType = '';
  if (isFinite(header.bodySize)) {
    for (const child of walk(bytes, header.bodyOffset, header.bodyOffset + header.bodySize)) {
      if (child.id === ID.DocType) {
        docType = readString(bytes, child.bodyOffset, child.bodySize);
        break;
      }
    }
  }
  return { docType };
}

interface SegmentScan {
  timecodeScale?: number;  // ns per tick (default 1_000_000 = 1 ms)
  durationTicks?: number;
  tracks: ParsedTrack[];
  seekHead?: { id: number; relativePos: number }[];
}

/**
 * Walk the children of a Segment and collect Info + Tracks. Returns whatever
 * fit in `bytes`. The caller can re-invoke with a larger / different chunk
 * (e.g. positioned via SeekHead) if some elements are missing.
 */
function scanSegmentChildren(bytes: Uint8Array, segBodyStart: number, segBodyEnd: number): SegmentScan {
  const out: SegmentScan = { tracks: [] };
  for (const child of walk(bytes, segBodyStart, segBodyEnd)) {
    if (!isFinite(child.bodySize)) {
      // Unknown-size container (legal at the Segment level) — keep going only
      // if we can step into it.
      if (child.id !== ID.Segment) continue;
    }
    if (child.id === ID.Info && isFinite(child.bodySize)) {
      for (const i of walk(bytes, child.bodyOffset, child.bodyOffset + child.bodySize)) {
        if (i.id === ID.TimecodeScale) out.timecodeScale = readUint(bytes, i.bodyOffset, i.bodySize);
        else if (i.id === ID.Duration) out.durationTicks = readFloat(bytes, i.bodyOffset, i.bodySize);
      }
    } else if (child.id === ID.Tracks && isFinite(child.bodySize)) {
      for (const te of walk(bytes, child.bodyOffset, child.bodyOffset + child.bodySize)) {
        if (te.id !== ID.TrackEntry) continue;
        const parsed = parseTrackEntry(bytes, te);
        if (parsed) out.tracks.push(parsed);
      }
    } else if (child.id === ID.SeekHead && isFinite(child.bodySize)) {
      const sh: { id: number; relativePos: number }[] = [];
      for (const seek of walk(bytes, child.bodyOffset, child.bodyOffset + child.bodySize)) {
        if (seek.id !== ID.Seek || !isFinite(seek.bodySize)) continue;
        let sid: number | undefined;
        let spos: number | undefined;
        for (const f of walk(bytes, seek.bodyOffset, seek.bodyOffset + seek.bodySize)) {
          if (f.id === ID.SeekID && isFinite(f.bodySize)) {
            const idRead = readId(bytes, f.bodyOffset);
            if (idRead) sid = idRead.value;
          } else if (f.id === ID.SeekPosition) {
            spos = readUint(bytes, f.bodyOffset, f.bodySize);
          }
        }
        if (sid !== undefined && spos !== undefined) sh.push({ id: sid, relativePos: spos });
      }
      out.seekHead = sh;
    }
    // Skip Cluster, Cues, Chapters, Attachments — they're not needed for metadata.
  }
  return out;
}

export async function parseWebm(url: string, signal?: AbortSignal): Promise<StreamInfo> {
  const info: StreamInfo = {
    url,
    format: 'webm',
    tracks: [],
    fetchedAt: Date.now(),
    partial: true,
  };

  let head;
  try {
    head = await fetchRange(url, { start: 0, end: INITIAL_CHUNK - 1, signal });
  } catch (e) {
    info.error = (e as Error).message;
    return info;
  }
  if (head.totalSize !== undefined) info.totalBytes = head.totalSize;
  const bytes = head.bytes;

  // 1. EBML header at offset 0.
  const ebmlEl = readElement(bytes, 0);
  if (!ebmlEl || ebmlEl.id !== ID.EBML) {
    info.error = 'not an EBML / Matroska file (missing EBML header)';
    return info;
  }
  const header = parseEbmlHeader(bytes, ebmlEl);
  if (header.docType) {
    info.container = header.docType;
    if (header.docType === 'webm') info.format = 'webm';
    else if (header.docType === 'matroska') info.format = 'webm'; // treat MKV as same family for now
  }

  // 2. Segment follows immediately after EBML header.
  if (!isFinite(ebmlEl.bodySize)) {
    info.error = 'EBML header has unknown size — malformed';
    return info;
  }
  const segOffset = ebmlEl.bodyOffset + ebmlEl.bodySize;
  const segEl = readElement(bytes, segOffset);
  if (!segEl || segEl.id !== ID.Segment) {
    info.error = 'no Segment element after EBML header';
    return info;
  }

  const segBodyStart = segEl.bodyOffset;
  const segBodyEndInHead = isFinite(segEl.bodySize)
    ? Math.min(segBodyStart + segEl.bodySize, bytes.length)
    : bytes.length;

  let scan = scanSegmentChildren(bytes, segBodyStart, segBodyEndInHead);

  // 3. If Tracks or Info are missing, try to follow SeekHead.
  if ((scan.tracks.length === 0 || scan.timecodeScale === undefined) && scan.seekHead && info.totalBytes) {
    for (const entry of scan.seekHead) {
      if (entry.id !== ID.Tracks && entry.id !== ID.Info) continue;
      const absPos = segBodyStart + entry.relativePos;
      if (absPos < bytes.length) continue; // already covered
      try {
        const sliceEnd = Math.min(absPos + SEGMENT_FOLLOW_CHUNK - 1, info.totalBytes - 1);
        const ext = await fetchRange(url, { start: absPos, end: sliceEnd, signal });
        // Splice the new bytes into an aligned buffer so existing offsets still work.
        // We just rebuild a virtual buffer that has zeros up to absPos and ext.bytes after.
        // Simpler: do a one-off element read on the standalone slice with its own offsets,
        // then merge results.
        const localEl = readElement(ext.bytes, 0);
        if (!localEl) continue;
        if (localEl.id === ID.Tracks && isFinite(localEl.bodySize)) {
          for (const te of walk(ext.bytes, localEl.bodyOffset, localEl.bodyOffset + localEl.bodySize)) {
            if (te.id !== ID.TrackEntry) continue;
            const parsed = parseTrackEntry(ext.bytes, te);
            if (parsed) scan.tracks.push(parsed);
          }
        } else if (localEl.id === ID.Info && isFinite(localEl.bodySize)) {
          for (const i of walk(ext.bytes, localEl.bodyOffset, localEl.bodyOffset + localEl.bodySize)) {
            if (i.id === ID.TimecodeScale) scan.timecodeScale = readUint(ext.bytes, i.bodyOffset, i.bodySize);
            else if (i.id === ID.Duration) scan.durationTicks = readFloat(ext.bytes, i.bodyOffset, i.bodySize);
          }
        }
      } catch { /* try next */ }
    }
  }

  // 4. Fill in tracks + duration.
  info.tracks = scan.tracks;
  const ts = scan.timecodeScale ?? 1_000_000; // default per Matroska spec
  if (scan.durationTicks && scan.durationTicks > 0) {
    info.durationSec = (scan.durationTicks * ts) / 1_000_000_000;
    if (info.totalBytes && info.durationSec > 0) {
      info.overallBitrate = (info.totalBytes * 8) / info.durationSec;
    }
  }
  if (scan.tracks.length > 0) info.partial = false;
  else info.error = info.error ?? 'no Tracks element found in scanned regions';

  return info;
}
