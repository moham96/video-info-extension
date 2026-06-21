/**
 * Minimal ISOBMFF (MP4 / fMP4 / MOV / 3GP) parser focused on metadata extraction.
 *
 * We never download the whole file. The strategy is:
 *   1. Read the first chunk (default 256 KiB).
 *   2. Walk top-level boxes. If `moov` is present, parse it.
 *   3. If we hit `mdat` before `moov`, the `moov` is at the end — jump to the
 *      end of the resource (via Range request) and read it from there.
 *   4. fMP4 files often have a tiny moov + many moof segments; we still get
 *      codecs/resolution/duration from the initial moov.
 *
 * Spec references: ISO/IEC 14496-12 (base file format), 14496-15 (AVC/HEVC
 * in MP4), RFC 6381 (codec strings).
 */

import { fetchRange } from '../util/range-fetch';
import type { StreamInfo, TrackInfo, StreamFormat } from '../types';
import { friendlyCodec } from '../util/format';

const INITIAL_CHUNK = 256 * 1024;
const TAIL_CHUNK = 1024 * 1024;

interface Box {
  type: string;
  /** Absolute offset in the resource of the box header. */
  offset: number;
  /** Full size of the box including header. */
  size: number;
  /** Offset of the payload (after the header). */
  payloadOffset: number;
  payloadSize: number;
}

/** A view over a possibly-partial buffer with absolute offsets. */
class AbsView {
  readonly bytes: Uint8Array;
  readonly start: number;
  readonly view: DataView;

  constructor(bytes: Uint8Array, start: number) {
    this.bytes = bytes;
    this.start = start;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  /** True if absolute range [abs, abs+len) is contained in this buffer. */
  contains(abs: number, len: number): boolean {
    return abs >= this.start && (abs + len) <= (this.start + this.bytes.length);
  }

  /** Convert absolute offset to local index. Caller must ensure containment. */
  rel(abs: number): number {
    return abs - this.start;
  }
}

const td = new TextDecoder('ascii');

function readBoxHeader(view: AbsView, abs: number): Box | null {
  if (!view.contains(abs, 8)) return null;
  let size = view.view.getUint32(view.rel(abs));
  const type = td.decode(view.bytes.subarray(view.rel(abs) + 4, view.rel(abs) + 8));
  let payloadOffset = abs + 8;
  if (size === 1) {
    if (!view.contains(abs, 16)) return null;
    // 64-bit largesize
    const hi = view.view.getUint32(view.rel(abs) + 8);
    const lo = view.view.getUint32(view.rel(abs) + 12);
    size = hi * 0x1_0000_0000 + lo;
    payloadOffset = abs + 16;
  } else if (size === 0) {
    // Box extends to EOF — unknown size from here.
    size = -1;
  }
  const payloadSize = size === -1 ? -1 : size - (payloadOffset - abs);
  return { type, offset: abs, size, payloadOffset, payloadSize };
}

/** Walk top-level boxes within a buffer. Returns boxes whose header is fully in range. */
function* walkBoxes(view: AbsView, startAbs: number, endAbs: number): Generator<Box> {
  let cursor = startAbs;
  while (cursor < endAbs) {
    const box = readBoxHeader(view, cursor);
    if (!box) return;
    yield box;
    if (box.size <= 0) return;
    cursor = box.offset + box.size;
  }
}

const CONTAINER_BOXES = new Set([
  'moov', 'trak', 'mdia', 'minf', 'dinf', 'stbl',
  'mvex', 'moof', 'traf', 'edts', 'udta', 'meta',
]);

/** Recursively walk a box subtree, calling `cb` for each box (including containers). */
function walkSubtree(view: AbsView, box: Box, cb: (b: Box) => void): void {
  cb(box);
  if (!CONTAINER_BOXES.has(box.type)) return;
  if (box.payloadSize < 0) return;
  let cursor = box.payloadOffset;
  const end = box.payloadOffset + box.payloadSize;
  // `meta` boxes have a 4-byte FullBox header before children.
  if (box.type === 'meta') cursor += 4;
  while (cursor < end) {
    const child = readBoxHeader(view, cursor);
    if (!child || child.size <= 0) return;
    walkSubtree(view, child, cb);
    cursor = child.offset + child.size;
  }
}

interface ParsedFtyp {
  majorBrand: string;
  compatibleBrands: string[];
}

function parseFtyp(view: AbsView, box: Box): ParsedFtyp | null {
  if (!view.contains(box.payloadOffset, 8)) return null;
  const major = td.decode(view.bytes.subarray(view.rel(box.payloadOffset), view.rel(box.payloadOffset) + 4));
  const compat: string[] = [];
  let cursor = box.payloadOffset + 8;
  while (cursor + 4 <= box.offset + box.size && view.contains(cursor, 4)) {
    compat.push(td.decode(view.bytes.subarray(view.rel(cursor), view.rel(cursor) + 4)));
    cursor += 4;
  }
  return { majorBrand: major, compatibleBrands: compat };
}

interface Mvhd { timescale: number; duration: number; }
function parseMvhd(view: AbsView, box: Box): Mvhd | null {
  if (!view.contains(box.payloadOffset, 4)) return null;
  const version = view.view.getUint8(view.rel(box.payloadOffset));
  if (version === 1) {
    if (!view.contains(box.payloadOffset, 4 + 8 + 8 + 4 + 8)) return null;
    const off = box.payloadOffset + 4 + 8 + 8;
    const timescale = view.view.getUint32(view.rel(off));
    const durHi = view.view.getUint32(view.rel(off + 4));
    const durLo = view.view.getUint32(view.rel(off + 8));
    return { timescale, duration: durHi * 0x1_0000_0000 + durLo };
  } else {
    if (!view.contains(box.payloadOffset, 4 + 4 + 4 + 4 + 4)) return null;
    const off = box.payloadOffset + 4 + 4 + 4;
    const timescale = view.view.getUint32(view.rel(off));
    const duration = view.view.getUint32(view.rel(off + 4));
    return { timescale, duration };
  }
}

interface Tkhd { trackId: number; width: number; height: number; durationInMovieTimescale: number; }
function parseTkhd(view: AbsView, box: Box): Tkhd | null {
  if (!view.contains(box.payloadOffset, 4)) return null;
  const version = view.view.getUint8(view.rel(box.payloadOffset));
  // Layout: version(1) flags(3) ctime mtime trackId reserved duration ... width height (fixed16.16)
  // v0: 32-bit times; v1: 64-bit times.
  const headerSize = version === 1 ? 4 + 8 + 8 + 4 + 4 + 8 : 4 + 4 + 4 + 4 + 4 + 4;
  if (!view.contains(box.payloadOffset, headerSize + 60)) return null;
  const trackIdOff = box.payloadOffset + 4 + (version === 1 ? 16 : 8);
  const trackId = view.view.getUint32(view.rel(trackIdOff));
  let durationOff: number;
  let duration: number;
  if (version === 1) {
    durationOff = trackIdOff + 4 + 4;
    const hi = view.view.getUint32(view.rel(durationOff));
    const lo = view.view.getUint32(view.rel(durationOff + 4));
    duration = hi * 0x1_0000_0000 + lo;
  } else {
    durationOff = trackIdOff + 4 + 4;
    duration = view.view.getUint32(view.rel(durationOff));
  }
  // Width/height are the last 8 bytes of the box (fixed 16.16).
  const endOfPayload = box.offset + box.size;
  const wOff = endOfPayload - 8;
  const hOff = endOfPayload - 4;
  if (!view.contains(wOff, 8)) return null;
  const wFixed = view.view.getUint32(view.rel(wOff));
  const hFixed = view.view.getUint32(view.rel(hOff));
  return {
    trackId,
    width: wFixed >>> 16,
    height: hFixed >>> 16,
    durationInMovieTimescale: duration,
  };
}

interface Mdhd { timescale: number; duration: number; language: string; }
function parseMdhd(view: AbsView, box: Box): Mdhd | null {
  if (!view.contains(box.payloadOffset, 4)) return null;
  const version = view.view.getUint8(view.rel(box.payloadOffset));
  let timescale: number, duration: number, langOff: number;
  if (version === 1) {
    if (!view.contains(box.payloadOffset, 4 + 8 + 8 + 4 + 8 + 2)) return null;
    const off = box.payloadOffset + 4 + 8 + 8;
    timescale = view.view.getUint32(view.rel(off));
    const dHi = view.view.getUint32(view.rel(off + 4));
    const dLo = view.view.getUint32(view.rel(off + 8));
    duration = dHi * 0x1_0000_0000 + dLo;
    langOff = off + 12;
  } else {
    if (!view.contains(box.payloadOffset, 4 + 4 + 4 + 4 + 4 + 2)) return null;
    const off = box.payloadOffset + 4 + 4 + 4;
    timescale = view.view.getUint32(view.rel(off));
    duration = view.view.getUint32(view.rel(off + 4));
    langOff = off + 8;
  }
  const langPacked = view.view.getUint16(view.rel(langOff));
  // 5-bit ISO-639-2 letters with bit 15 = 0
  const c1 = ((langPacked >> 10) & 0x1f) + 0x60;
  const c2 = ((langPacked >> 5) & 0x1f) + 0x60;
  const c3 = (langPacked & 0x1f) + 0x60;
  let language = String.fromCharCode(c1, c2, c3);
  if (langPacked === 0 || langPacked === 0x55c4 /* "und" */) language = 'und';
  return { timescale, duration, language };
}

function parseHdlr(view: AbsView, box: Box): string | null {
  // version(1) flags(3) pre_defined(4) handler_type(4) ...
  if (!view.contains(box.payloadOffset + 8, 4)) return null;
  return td.decode(view.bytes.subarray(view.rel(box.payloadOffset + 8), view.rel(box.payloadOffset + 8) + 4));
}

/** Stsd is a FullBox with entry_count(4) then sample entries (each is a Box). */
function findSampleEntries(view: AbsView, stsd: Box): Box[] {
  if (!view.contains(stsd.payloadOffset, 8)) return [];
  const entries: Box[] = [];
  let cursor = stsd.payloadOffset + 8; // skip version/flags/entry_count
  const end = stsd.offset + stsd.size;
  while (cursor < end) {
    const child = readBoxHeader(view, cursor);
    if (!child || child.size <= 0) break;
    entries.push(child);
    cursor = child.offset + child.size;
  }
  return entries;
}

/**
 * Parse a video sample entry (avc1/avc3/hev1/hvc1/av01/vp09).
 * Returns codec string + width/height.
 */
function parseVideoSampleEntry(view: AbsView, entry: Box): { codec: string; width: number; height: number } | null {
  // VisualSampleEntry layout:
  //   reserved(6) data_ref_idx(2)
  //   pre_defined(2) reserved(2) pre_defined[3*4]=12
  //   width(2) height(2)
  //   horizres(4) vertres(4) reserved(4) frame_count(2)
  //   compressorname(32) depth(2) pre_defined(-1)(2)
  //   then child boxes (avcC, hvcC, av1C, etc.)
  const headerSize = 8 + 16 + 4 + 8 + 4 + 2 + 32 + 2 + 2; // = 78
  if (!view.contains(entry.payloadOffset, headerSize)) return null;
  const wOff = entry.payloadOffset + 8 + 16;
  const width = view.view.getUint16(view.rel(wOff));
  const height = view.view.getUint16(view.rel(wOff + 2));

  let codec = entry.type;
  // Walk children to find configuration record.
  let cursor = entry.payloadOffset + headerSize;
  const end = entry.offset + entry.size;
  while (cursor < end) {
    const child = readBoxHeader(view, cursor);
    if (!child || child.size <= 0) break;
    if (child.type === 'avcC') {
      const detail = parseAvcC(view, child);
      if (detail) codec = `${entry.type}.${detail}`;
    } else if (child.type === 'hvcC') {
      const detail = parseHvcC(view, child);
      if (detail) codec = `${entry.type}.${detail}`;
    } else if (child.type === 'av1C') {
      const detail = parseAv1C(view, child);
      if (detail) codec = `av01.${detail}`;
    } else if (child.type === 'vpcC') {
      const detail = parseVpcC(view, child);
      if (detail) codec = `${entry.type}.${detail}`;
    }
    cursor = child.offset + child.size;
  }
  return { codec, width, height };
}

function parseAvcC(view: AbsView, box: Box): string | null {
  // configurationVersion(1) AVCProfileIndication(1) profile_compatibility(1) AVCLevelIndication(1)
  if (!view.contains(box.payloadOffset, 4)) return null;
  const profile = view.view.getUint8(view.rel(box.payloadOffset) + 1);
  const compat = view.view.getUint8(view.rel(box.payloadOffset) + 2);
  const level = view.view.getUint8(view.rel(box.payloadOffset) + 3);
  const hex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
  return `${hex(profile)}${hex(compat)}${hex(level)}`;
}

function parseHvcC(view: AbsView, box: Box): string | null {
  // 14496-15 §8.3.3.1. Quite complex; we extract the bits needed for the codec string.
  // configurationVersion(1) [profile_space(2) tier(1) profile_idc(5)] profile_compat(4)
  // constraint_indicator_flags(6) level_idc(1) ...
  if (!view.contains(box.payloadOffset, 13)) return null;
  const b = view.bytes;
  const r = view.rel(box.payloadOffset);
  const byte1 = b[r + 1]!;
  const profileSpace = (byte1 >> 6) & 0x3;
  const tier = (byte1 >> 5) & 0x1;
  const profileIdc = byte1 & 0x1f;
  const profileCompat = view.view.getUint32(r + 2);
  // constraints: 6 bytes starting at r+6
  const constraintBytes = b.subarray(r + 6, r + 12);
  const levelIdc = b[r + 12]!;

  // Build codec string per ISO/IEC 14496-15:
  // hev1.<profile_space><profile_idc>.<reversed profile_compat in hex>.<tier><level_idc>.<constraint hex, lowest non-zero byte and above>
  const spacePrefix = ['', 'A', 'B', 'C'][profileSpace] ?? '';
  // Reverse bits of profile compatibility (per spec, it's serialized with bit reversed order in codec string)
  let pcRev = 0;
  for (let i = 0; i < 32; i++) if ((profileCompat >> i) & 1) pcRev |= (1 << (31 - i));
  pcRev >>>= 0;

  // Trim trailing zero bytes from constraint string, keep at least one
  const constraintParts: string[] = [];
  let lastNonZero = -1;
  for (let i = 0; i < 6; i++) if (constraintBytes[i] !== 0) lastNonZero = i;
  for (let i = 0; i <= lastNonZero; i++) constraintParts.push(constraintBytes[i]!.toString(16).toUpperCase());
  if (constraintParts.length === 0) constraintParts.push('0');

  return `${spacePrefix}${profileIdc}.${pcRev.toString(16).toUpperCase()}.${tier ? 'H' : 'L'}${levelIdc}.${constraintParts.join('.')}`;
}

function parseAv1C(view: AbsView, box: Box): string | null {
  // AV1CodecConfigurationRecord (AV1-ISOBMFF §2.3)
  // marker(1) version(7) | seq_profile(3) seq_level_idx_0(5) | seq_tier_0(1) high_bitdepth(1) ...
  if (!view.contains(box.payloadOffset, 4)) return null;
  const b = view.bytes;
  const r = view.rel(box.payloadOffset);
  const byte2 = b[r + 1]!;
  const byte3 = b[r + 2]!;
  const profile = (byte2 >> 5) & 0x7;
  const level = byte2 & 0x1f;
  const tier = (byte3 >> 7) & 0x1;
  const highBit = (byte3 >> 6) & 0x1;
  const twelveBit = (byte3 >> 5) & 0x1;
  const bitDepth = twelveBit ? 12 : highBit ? 10 : 8;
  // Form: av01.<profile>.<level><tier>.<bitDepth>
  const lvl = level.toString().padStart(2, '0');
  return `${profile}.${lvl}${tier ? 'H' : 'M'}.${bitDepth.toString().padStart(2, '0')}`;
}

function parseVpcC(view: AbsView, box: Box): string | null {
  // FullBox(4) then profile(1) level(1) bitDepth/chromaSubsampling/videoFullRangeFlag(1) ...
  if (!view.contains(box.payloadOffset, 8)) return null;
  const r = view.rel(box.payloadOffset);
  const profile = view.bytes[r + 4]!;
  const level = view.bytes[r + 5]!;
  const flags = view.bytes[r + 6]!;
  const bitDepth = (flags >> 4) & 0xf;
  return `${profile.toString().padStart(2, '0')}.${level.toString().padStart(2, '0')}.${bitDepth.toString().padStart(2, '0')}`;
}

interface AudioSampleEntryInfo { codec: string; sampleRate: number; channels: number; }
function parseAudioSampleEntry(view: AbsView, entry: Box): AudioSampleEntryInfo | null {
  // AudioSampleEntry layout (v0):
  //   reserved(6) data_ref_idx(2) reserved(8) channelcount(2) samplesize(2) pre_defined(2) reserved(2) samplerate(4, fixed 16.16)
  if (!view.contains(entry.payloadOffset, 28)) return null;
  const r = view.rel(entry.payloadOffset);
  const channels = view.view.getUint16(r + 8 + 8);
  const sampleRateFixed = view.view.getUint32(r + 8 + 8 + 2 + 2 + 4);
  const sampleRate = sampleRateFixed >>> 16;

  let codec = entry.type;
  if (entry.type === 'mp4a') {
    // Look for esds child for the audio object type.
    let cursor = entry.payloadOffset + 28;
    const end = entry.offset + entry.size;
    while (cursor < end) {
      const child = readBoxHeader(view, cursor);
      if (!child || child.size <= 0) break;
      if (child.type === 'esds') {
        const objType = parseEsdsObjectType(view, child);
        if (objType !== null) codec = `mp4a.40.${objType}`;
        break;
      }
      cursor = child.offset + child.size;
    }
  } else if (entry.type === 'Opus' || entry.type === 'opus') {
    codec = 'opus';
  } else if (entry.type === 'fLaC') {
    codec = 'flac';
  } else if (entry.type === 'ac-3') {
    codec = 'ac-3';
  } else if (entry.type === 'ec-3') {
    codec = 'ec-3';
  }
  return { codec, sampleRate, channels };
}

/** Walk MPEG-4 descriptor tree inside an esds box to find the AudioObjectType. */
function parseEsdsObjectType(view: AbsView, box: Box): number | null {
  // esds = FullBox(4) + ES_Descriptor.
  // ES_Descriptor: tag(0x03) len streamDependsOn... DecoderConfigDescriptor tag(0x04)
  //   objectTypeIndication(1) streamType etc. Then DecoderSpecificInfo tag(0x05) with AAC AOT.
  if (!view.contains(box.payloadOffset, 5)) return null;
  let p = view.rel(box.payloadOffset) + 4;
  const end = view.rel(box.payloadOffset) + box.payloadSize;

  function readDescriptor(): { tag: number; bodyStart: number; bodyEnd: number } | null {
    if (p >= end) return null;
    const tag = view.bytes[p++]!;
    // 7-bit length, up to 4 bytes
    let len = 0;
    for (let i = 0; i < 4; i++) {
      if (p >= end) return null;
      const b = view.bytes[p++]!;
      len = (len << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return { tag, bodyStart: p, bodyEnd: p + len };
  }

  const es = readDescriptor();
  if (!es || es.tag !== 0x03) return null;
  // ES_Descriptor body: ES_ID(2) flags(1) [+ depends/url/ocr fields] DecoderConfigDescriptor
  p = es.bodyStart + 3;
  const flagsByte = view.bytes[es.bodyStart + 2] ?? 0;
  if (flagsByte & 0x80) p += 2; // streamDependenceFlag
  if (flagsByte & 0x40) { // URL_Flag
    const urlLen = view.bytes[p] ?? 0;
    p += 1 + urlLen;
  }
  if (flagsByte & 0x20) p += 2; // OCRstreamFlag

  const dcd = readDescriptor();
  if (!dcd || dcd.tag !== 0x04) return null;
  // DecoderConfigDescriptor body: objectTypeIndication(1) ...
  // For AAC, objectTypeIndication = 0x40. The AAC AOT lives inside DecoderSpecificInfo (tag 0x05).
  const oti = view.bytes[dcd.bodyStart] ?? 0;
  if (oti !== 0x40) {
    // Not AAC; return a synthetic value so caller falls back to generic name.
    return null;
  }
  // Skip the 13 bytes of DecoderConfigDescriptor header (objectType, streamType+upstream+reserved,
  // bufferSizeDB(3), maxBitrate(4), avgBitrate(4))
  p = dcd.bodyStart + 13;
  const dsi = readDescriptor();
  if (!dsi || dsi.tag !== 0x05) return null;
  if (dsi.bodyEnd <= dsi.bodyStart) return null;
  const first = view.bytes[dsi.bodyStart] ?? 0;
  let aot = (first >> 3) & 0x1f;
  if (aot === 31) {
    // Escape: aot = 32 + next 6 bits
    if (dsi.bodyStart + 1 >= dsi.bodyEnd) return null;
    const second = view.bytes[dsi.bodyStart + 1] ?? 0;
    aot = 32 + (((first & 0x07) << 3) | ((second >> 5) & 0x07));
  }
  return aot;
}

/** stsz: sample sizes table — used to derive average bitrate. */
function parseStszTotal(view: AbsView, box: Box): { totalBytes: number; sampleCount: number } | null {
  if (!view.contains(box.payloadOffset, 12)) return null;
  const r = view.rel(box.payloadOffset);
  const sampleSize = view.view.getUint32(r + 4);
  const sampleCount = view.view.getUint32(r + 8);
  if (sampleSize !== 0) {
    return { totalBytes: sampleSize * sampleCount, sampleCount };
  }
  // Per-sample table; sum sizes.
  if (!view.contains(box.payloadOffset, 12 + 4 * sampleCount)) return null;
  let total = 0;
  for (let i = 0; i < sampleCount; i++) {
    total += view.view.getUint32(r + 12 + 4 * i);
  }
  return { totalBytes: total, sampleCount };
}

/** stts: time-to-sample. Returns total decoded duration (in media timescale) and sample count. */
function parseSttsTotals(view: AbsView, box: Box): { totalDuration: number; sampleCount: number } | null {
  if (!view.contains(box.payloadOffset, 8)) return null;
  const r = view.rel(box.payloadOffset);
  const entryCount = view.view.getUint32(r + 4);
  if (!view.contains(box.payloadOffset, 8 + 8 * entryCount)) return null;
  let totalDuration = 0;
  let sampleCount = 0;
  for (let i = 0; i < entryCount; i++) {
    const count = view.view.getUint32(r + 8 + 8 * i);
    const delta = view.view.getUint32(r + 8 + 8 * i + 4);
    totalDuration += count * delta;
    sampleCount += count;
  }
  return { totalDuration, sampleCount };
}

/** Parse moov (and any siblings already in `view`) into StreamInfo tracks. */
function parseMoovInto(view: AbsView, moov: Box, info: StreamInfo): void {
  let mvhd: Mvhd | null = null;
  const traks: Box[] = [];
  walkSubtree(view, moov, b => {
    if (b.type === 'mvhd') mvhd = parseMvhd(view, b);
    else if (b.type === 'trak') traks.push(b);
  });

  if (mvhd) {
    const m = mvhd as Mvhd;
    if (m.timescale > 0) info.durationSec = m.duration / m.timescale;
  }

  for (const trak of traks) {
    let tkhd: Tkhd | null = null;
    let mdhd: Mdhd | null = null;
    let handler: string | null = null;
    let stsd: Box | null = null;
    let stsz: Box | null = null;
    let stts: Box | null = null;
    walkSubtree(view, trak, b => {
      if (b.type === 'tkhd') tkhd = parseTkhd(view, b);
      else if (b.type === 'mdhd') mdhd = parseMdhd(view, b);
      else if (b.type === 'hdlr') handler = parseHdlr(view, b);
      else if (b.type === 'stsd') stsd = b;
      else if (b.type === 'stsz') stsz = b;
      else if (b.type === 'stts') stts = b;
    });

    if (!stsd) continue;
    const sampleEntries = findSampleEntries(view, stsd);
    if (sampleEntries.length === 0) continue;
    const entry = sampleEntries[0]!;

    const track: TrackInfo = { kind: 'unknown' };
    if (handler === 'vide') track.kind = 'video';
    else if (handler === 'soun') track.kind = 'audio';
    else if (handler === 'sbtl' || handler === 'subt' || handler === 'text') track.kind = 'subtitle';

    if (track.kind === 'video') {
      const v = parseVideoSampleEntry(view, entry);
      if (v) {
        track.codec = v.codec;
        track.codecName = friendlyCodec(v.codec);
        // tkhd width/height is the display width — prefer it if present, else use sample-entry coded size.
        track.width = (tkhd && (tkhd as Tkhd).width) || v.width;
        track.height = (tkhd && (tkhd as Tkhd).height) || v.height;
      }
    } else if (track.kind === 'audio') {
      const a = parseAudioSampleEntry(view, entry);
      if (a) {
        track.codec = a.codec;
        track.codecName = friendlyCodec(a.codec);
        track.sampleRate = a.sampleRate;
        track.channels = a.channels;
      }
    } else {
      track.codec = entry.type;
    }

    if (mdhd) {
      const m = mdhd as Mdhd;
      if (m.timescale > 0) track.durationSec = m.duration / m.timescale;
      track.language = m.language;
    }

    // Derive fps + bitrate when sample tables are present (non-fMP4).
    if (stts && mdhd) {
      const m = mdhd as Mdhd;
      const totals = parseSttsTotals(view, stts);
      if (totals && totals.totalDuration > 0 && m.timescale > 0) {
        const durSec = totals.totalDuration / m.timescale;
        if (track.kind === 'video') {
          track.fps = totals.sampleCount / durSec;
        }
      }
    }
    if (stsz && track.durationSec && track.durationSec > 0) {
      const tot = parseStszTotal(view, stsz);
      if (tot) {
        track.bitrate = (tot.totalBytes * 8) / track.durationSec;
      }
    }

    info.tracks.push(track);
  }

  // Overall bitrate from total size + duration.
  if (info.totalBytes && info.durationSec && info.durationSec > 0) {
    info.overallBitrate = (info.totalBytes * 8) / info.durationSec;
  }
}

function detectFormatFromFtyp(ftyp: ParsedFtyp, hasMoof: boolean): { format: StreamFormat; container: string } {
  const all = [ftyp.majorBrand, ...ftyp.compatibleBrands].map(b => b.toLowerCase().trim());
  let format: StreamFormat = 'mp4';
  if (all.includes('qt  ') || ftyp.majorBrand.toLowerCase() === 'qt  ') format = 'mov';
  if (hasMoof || all.includes('iso5') || all.includes('iso6') || all.includes('dash')) format = 'fmp4';
  return { format, container: ftyp.majorBrand };
}

/**
 * Generate candidate init-segment URLs for a fMP4 media segment.
 *
 * DASH/HLS commonly publish per-quality init segments separately from the
 * media segments. When the user opens a media segment URL directly we won't
 * find a `moov` in the body — but the init is usually a sibling file
 * following a predictable naming pattern. We try the most common conventions:
 *   - replace trailing `_N.<ext>` with `_0.<ext>` (Akamai/BBC pattern)
 *   - replace trailing `-N.<ext>` with `-init.<ext>`
 *   - same directory: `init.<ext>` / `_init.<ext>` / `header.<ext>`
 */
function generateInitCandidates(url: string): string[] {
  let u: URL;
  try { u = new URL(url); } catch { return []; }
  const path = u.pathname;
  const dotIdx = path.lastIndexOf('.');
  if (dotIdx === -1 || dotIdx < path.lastIndexOf('/')) return [];
  const ext = path.slice(dotIdx);          // ".m4v"
  const stem = path.slice(0, dotIdx);       // "/foo/bar_6"
  const slashIdx = path.lastIndexOf('/');
  const dir = path.slice(0, slashIdx + 1);  // "/foo/"

  const out: string[] = [];
  const push = (newPath: string) => {
    const c = new URL(u.origin);
    c.pathname = newPath;
    c.search = u.search;
    const s = c.toString();
    if (s !== url && !out.includes(s)) out.push(s);
  };

  // ..._N.ext → ..._0.ext  and  ..._init.ext
  const underscoreMatch = /^(.+)_(\d+)$/.exec(stem);
  if (underscoreMatch) {
    push(underscoreMatch[1] + '_0' + ext);
    push(underscoreMatch[1] + '_init' + ext);
    push(underscoreMatch[1] + 'init' + ext);
  }
  // ...-N.ext → ...-init.ext
  const dashMatch = /^(.+)-(\d+)$/.exec(stem);
  if (dashMatch) {
    push(dashMatch[1] + '-0' + ext);
    push(dashMatch[1] + '-init' + ext);
  }
  // Same-dir conventions
  for (const name of ['init', 'header']) push(dir + name + ext);
  for (const name of ['init.mp4', 'init.m4s', 'init.m4v']) push(dir + name);

  return out.slice(0, 6); // hard cap
}

/**
 * Parse an MP4-family resource and return whatever info we can extract,
 * fetching only the byte ranges needed (header + possibly tail for moov-at-end).
 *
 * `_internal.skipInitFallback` is set to `true` on recursive calls (from the
 * init-segment fallback) so we don't infinite-loop.
 */
export async function parseMp4(
  url: string,
  signal?: AbortSignal,
  _internal: { skipInitFallback?: boolean } = {},
): Promise<StreamInfo> {
  const info: StreamInfo = {
    url,
    format: 'mp4',
    tracks: [],
    fetchedAt: Date.now(),
    partial: true,
  };

  // 1. Fetch initial chunk.
  let head;
  try {
    head = await fetchRange(url, { start: 0, end: INITIAL_CHUNK - 1, signal });
  } catch (e) {
    info.error = (e as Error).message;
    return info;
  }
  if (head.totalSize !== undefined) info.totalBytes = head.totalSize;
  const headView = new AbsView(head.bytes, 0);

  // 2. Walk top-level boxes; collect ftyp + locate moov.
  let ftyp: ParsedFtyp | null = null;
  let moovBox: Box | null = null;
  let hasMoof = false;
  let mdatSeen = false;
  let moovInTail = false;
  let nextOffsetAfterHead = head.bytes.length;

  for (const box of walkBoxes(headView, 0, head.bytes.length)) {
    if (box.type === 'ftyp') {
      ftyp = parseFtyp(headView, box);
    } else if (box.type === 'moov') {
      moovBox = box;
    } else if (box.type === 'moof') {
      hasMoof = true;
    } else if (box.type === 'mdat') {
      mdatSeen = true;
    }
    if (box.size > 0) nextOffsetAfterHead = box.offset + box.size;
    if (box.size <= 0) break;
  }

  // 3. If moov wasn't in the head and we have a totalSize, fetch the tail.
  if (!moovBox && info.totalBytes && info.totalBytes > head.bytes.length) {
    const tailSize = Math.min(TAIL_CHUNK, info.totalBytes);
    const tailStart = Math.max(0, info.totalBytes - tailSize);
    try {
      const tail = await fetchRange(url, { start: tailStart, end: info.totalBytes - 1, signal });
      const tailView = new AbsView(tail.bytes, tailStart);
      // Linear scan for the 'moov' marker (size + 'moov').
      // Box headers are 4-byte size + 4-byte type at the start of each box, so we walk.
      // But we don't know where the first box at the tail starts — scan for the type string.
      const m = scanForBoxType(tail.bytes, 'moov');
      if (m !== -1) {
        const abs = tailStart + m - 4; // step back to size field
        const box = readBoxHeader(tailView, abs);
        if (box && box.type === 'moov') {
          moovBox = box;
          moovInTail = true;
          // Replace view used below — we use tailView for moov parsing.
          parseMoovInto(tailView, moovBox, info);
        }
      }
    } catch (e) {
      info.error = (info.error ? info.error + '; ' : '') + 'tail fetch failed: ' + (e as Error).message;
    }
  } else if (moovBox) {
    // moov fully inside head? It might be truncated if it's huge.
    if (moovBox.size > 0 && (moovBox.offset + moovBox.size) > head.bytes.length) {
      // Refetch the moov range.
      try {
        const moovBytes = await fetchRange(url, {
          start: moovBox.offset,
          end: moovBox.offset + moovBox.size - 1,
          signal,
        });
        const v = new AbsView(moovBytes.bytes, moovBox.offset);
        const reread = readBoxHeader(v, moovBox.offset);
        if (reread) {
          parseMoovInto(v, reread, info);
        }
      } catch (e) {
        info.error = (info.error ? info.error + '; ' : '') + 'moov fetch failed: ' + (e as Error).message;
      }
    } else {
      parseMoovInto(headView, moovBox, info);
    }
  }

  if (ftyp) {
    const det = detectFormatFromFtyp(ftyp, hasMoof);
    info.format = det.format;
    info.container = det.container;
  } else if (hasMoof) {
    info.format = 'fmp4';
  }

  if (mdatSeen && !moovBox && !moovInTail) {
    // Almost certainly a fMP4 media segment (moof + mdat, no moov). Try to
    // resolve a sibling initialization segment unless we already are one.
    if (hasMoof && !_internal.skipInitFallback) {
      const candidates = generateInitCandidates(url);
      for (const candidate of candidates) {
        try {
          const initInfo = await parseMp4(candidate, signal, { skipInitFallback: true });
          if (!initInfo.error && initInfo.tracks.length > 0) {
            // Surface tracks from the init segment but keep the user's URL +
            // size as the canonical "what they clicked".
            info.tracks = initInfo.tracks;
            info.container = initInfo.container ?? info.container;
            info.format = 'fmp4';
            info.partial = false;
            info.note = `tracks resolved via init segment: ${candidate}`;
            return info;
          }
        } catch { /* try next candidate */ }
      }
    }
    info.error = info.error ?? (hasMoof
      ? 'fMP4 media segment (moof+mdat only); init segment not found via common URL conventions'
      : 'moov not found in head or tail');
  } else if (moovBox) {
    info.partial = false;
  }

  return info;
}

/** Find the byte offset of a 4-char box type string in `buf`. Returns -1 if absent. */
function scanForBoxType(buf: Uint8Array, type: string): number {
  if (type.length !== 4) return -1;
  const a = type.charCodeAt(0), b = type.charCodeAt(1), c = type.charCodeAt(2), d = type.charCodeAt(3);
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === a && buf[i + 1] === b && buf[i + 2] === c && buf[i + 3] === d) return i;
  }
  return -1;
}
