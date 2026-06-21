/**
 * MPEG-2 Transport Stream parser. Goal: extract every track's codec,
 * resolution, fps and audio params from just the first ~256 KiB of a TS
 * resource.
 *
 * The strategy:
 *   1. Walk 188-byte TS packets (sync 0x47).
 *   2. Reassemble the PAT (PID 0) section → list of programs and their PMT PIDs.
 *   3. Reassemble each PMT section → list of elementary streams with their
 *      stream_type (which maps to a container/codec) and elementary PID.
 *   4. For each video/audio PID, gather the first complete PES payload, strip
 *      the PES header, and run a codec-specific parser over the raw ES bytes:
 *        - 0x1B → H.264: scan for SPS NAL, parse for width/height/profile/fps
 *        - 0x02 → MPEG-2: find sequence_header (0x000001B3)
 *        - 0x24 → HEVC:   find SPS NAL
 *        - 0x0F → AAC ADTS: read sync word
 *        - 0x81 → AC-3:   read sync frame
 *
 * Spec refs: ISO/IEC 13818-1 (systems), ISO/IEC 14496-10 §7.3 (H.264 SPS),
 * ATSC A/52 (AC-3), ISO 13818-7 (ADTS).
 */

import { fetchRange } from '../util/range-fetch';
import type { StreamInfo, TrackInfo } from '../types';
import { friendlyCodec } from '../util/format';

const INITIAL_CHUNK = 256 * 1024;
const TS_PACKET = 188;
const SYNC = 0x47;
const PAT_PID = 0x0000;

/** stream_type → (track kind, RFC 6381 codec hint) */
const STREAM_TYPE: Record<number, { kind: TrackInfo['kind']; codec: string }> = {
  0x01: { kind: 'video', codec: 'mpeg1' },
  0x02: { kind: 'video', codec: 'mpeg2' },
  0x03: { kind: 'audio', codec: 'mp3' },
  0x04: { kind: 'audio', codec: 'mp3' },
  0x0F: { kind: 'audio', codec: 'mp4a.40.2' },  // AAC ADTS (LC default; refine from header)
  0x11: { kind: 'audio', codec: 'mp4a.40.2' },  // AAC LATM
  0x15: { kind: 'unknown', codec: 'meta' },
  0x1B: { kind: 'video', codec: 'avc1' },        // H.264
  0x24: { kind: 'video', codec: 'hev1' },        // HEVC
  0x81: { kind: 'audio', codec: 'ac-3' },
  0x87: { kind: 'audio', codec: 'ec-3' },        // E-AC-3
};

interface PesAccumulator {
  pid: number;
  streamType: number;
  /** Concatenated PES packets we've seen for this PID. */
  chunks: Uint8Array[];
  totalBytes: number;
  /** Whether we've already collected a complete PES (PUSI seen twice). */
  pusiCount: number;
}

/** Concatenate accumulated chunks into a single Uint8Array. */
function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

/** Walk TS packets from a buffer. Skips bytes until first sync to handle
 *  files prefixed with M2TS 4-byte timecode or just garbage. */
function* tsPackets(bytes: Uint8Array): Generator<{ pusi: boolean; pid: number; payload: Uint8Array | null }> {
  let off = 0;
  // Snap to first plausible sync alignment by checking pairs of sync bytes 188 apart.
  for (; off + 2 * TS_PACKET <= bytes.length; off++) {
    if (bytes[off] === SYNC && bytes[off + TS_PACKET] === SYNC) break;
  }
  while (off + TS_PACKET <= bytes.length) {
    if (bytes[off] !== SYNC) { off++; continue; }
    const b1 = bytes[off + 1]!;
    const b2 = bytes[off + 2]!;
    const b3 = bytes[off + 3]!;
    const pusi = (b1 & 0x40) !== 0;
    const pid = ((b1 & 0x1f) << 8) | b2;
    const afc = (b3 >> 4) & 0x3;
    let payloadStart = off + 4;
    if (afc === 0b10) {
      // adaptation only — no payload
      off += TS_PACKET;
      continue;
    }
    if (afc === 0b11) {
      const adaptLen = bytes[off + 4]!;
      payloadStart = off + 5 + adaptLen;
    }
    const payload = payloadStart < off + TS_PACKET ? bytes.subarray(payloadStart, off + TS_PACKET) : null;
    yield { pusi, pid, payload };
    off += TS_PACKET;
  }
}

/**
 * Reassemble a PSI section (PAT/PMT). PSI payloads start with a pointer_field
 * byte when PUSI=1. Sections may span multiple packets but for PAT/PMT they
 * usually fit in one. We collect bytes for the PID until section_length is
 * satisfied.
 */
function readPsiSection(packets: { pusi: boolean; payload: Uint8Array | null }[]): Uint8Array | null {
  // Find first PUSI packet for this PID.
  let started = false;
  let buf: Uint8Array | null = null;
  let need = 0;
  const chunks: Uint8Array[] = [];
  for (const p of packets) {
    if (!p.payload) continue;
    let payload = p.payload;
    if (p.pusi) {
      if (started) break; // already collecting; next PUSI means a new section
      const ptr = payload[0] ?? 0;
      payload = payload.subarray(1 + ptr);
      started = true;
      // After the start, we need at least 3 bytes to read section_length.
      if (payload.length < 3) { chunks.push(payload); continue; }
      const sectionLen = ((payload[1]! & 0x0f) << 8) | payload[2]!;
      // Total section size = 3-byte header + section_length payload
      need = 3 + sectionLen;
      buf = payload;
      chunks.length = 0;
      if (buf.length >= need) return buf.subarray(0, need);
      chunks.push(buf);
      continue;
    }
    if (!started) continue;
    chunks.push(payload);
    const haveSoFar = chunks.reduce((s, c) => s + c.length, 0);
    if (need > 0 && haveSoFar >= need) {
      const all = concat(chunks, haveSoFar);
      return all.subarray(0, need);
    }
  }
  return null;
}

/** Parse a PAT section → list of (program_number, pmt_pid). */
function parsePat(section: Uint8Array): { programNumber: number; pmtPid: number }[] {
  if (section[0] !== 0x00) return [];
  const sectionLen = ((section[1]! & 0x0f) << 8) | section[2]!;
  // header bytes after section_length field: TSID(2), reserved+version+cni(1), section_num(1), last_section_num(1) = 5 bytes
  // payload starts at 3 + 5 = 8, ends at 3 + sectionLen - 4 (CRC32)
  const end = 3 + sectionLen - 4;
  const out: { programNumber: number; pmtPid: number }[] = [];
  for (let p = 8; p + 4 <= end; p += 4) {
    const programNumber = (section[p]! << 8) | section[p + 1]!;
    const pmtPid = ((section[p + 2]! & 0x1f) << 8) | section[p + 3]!;
    if (programNumber !== 0) out.push({ programNumber, pmtPid });
  }
  return out;
}

/** Parse a PMT section → list of elementary streams. */
function parsePmt(section: Uint8Array): { pcrPid: number; streams: { pid: number; streamType: number; descriptors: Uint8Array }[] } {
  if (section[0] !== 0x02) return { pcrPid: 0, streams: [] };
  const sectionLen = ((section[1]! & 0x0f) << 8) | section[2]!;
  const pcrPid = ((section[8]! & 0x1f) << 8) | section[9]!;
  const programInfoLen = ((section[10]! & 0x0f) << 8) | section[11]!;
  let p = 12 + programInfoLen;
  const end = 3 + sectionLen - 4;
  const streams: { pid: number; streamType: number; descriptors: Uint8Array }[] = [];
  while (p + 5 <= end) {
    const streamType = section[p]!;
    const pid = ((section[p + 1]! & 0x1f) << 8) | section[p + 2]!;
    const esInfoLen = ((section[p + 3]! & 0x0f) << 8) | section[p + 4]!;
    const descStart = p + 5;
    const descEnd = descStart + esInfoLen;
    if (descEnd > end) break;
    streams.push({ streamType, pid, descriptors: section.subarray(descStart, descEnd) });
    p = descEnd;
  }
  return { pcrPid, streams };
}

/** PTS clock rate per ISO 13818-1 (90 kHz). */
const PTS_RATE = 90_000;
/** PTS wraps at 2^33. We use Number not BigInt because /90000 still fits well below 2^53. */
const PTS_WRAP = 0x2_0000_0000;

/**
 * Scan all PES headers for `targetPid` in the buffer and return the smallest
 * + largest PTS seen, plus how many we saw. Handles the 33-bit wraparound by
 * comparing modular distance.
 */
function scanPtsRange(tsBytes: Uint8Array, targetPid: number): { firstPts?: number; lastPts?: number; count: number } {
  let firstPts: number | undefined;
  let lastPts: number | undefined;
  let count = 0;
  for (const { pusi, pid, payload } of tsPackets(tsBytes)) {
    if (pid !== targetPid || !pusi || !payload || payload.length < 14) continue;
    // PES header: 0x00 0x00 0x01 stream_id(1) packet_length(2) flags1(1) flags2(1) header_len(1) [header data]
    if (payload[0] !== 0x00 || payload[1] !== 0x00 || payload[2] !== 0x01) continue;
    const ptsDtsFlags = (payload[7]! >> 6) & 0x3;
    if (ptsDtsFlags !== 0b10 && ptsDtsFlags !== 0b11) continue;
    // PTS lives at offset 9..14 (5 bytes).
    const b = payload;
    // 33-bit value packed as: 0010 PTS[32..30] 1 | PTS[29..22] | PTS[21..15] 1 | PTS[14..7] | PTS[6..0] 1
    const hi3 = (b[9]! >> 1) & 0x7;
    const mid15 = (b[10]! << 7) | (b[11]! >> 1);
    const lo15 = (b[12]! << 7) | (b[13]! >> 1);
    // Combine in pieces so we never shift past 31 bits in JS bitwise space.
    const pts = hi3 * 0x4000_0000 + ((mid15 << 15) | lo15);
    count++;
    if (firstPts === undefined) firstPts = pts;
    lastPts = pts;
  }
  return { firstPts, lastPts, count };
}

/** Pick the largest PTS, accounting for 33-bit wraparound. */
function ptsMax(a: number, b: number): number {
  const diff = (b - a + PTS_WRAP) % PTS_WRAP;
  // diff small → b is ahead of a → return b. Otherwise return a.
  return diff < PTS_WRAP / 2 ? b : a;
}

/** Forward distance from `start` to `end` (mod 2^33). */
function ptsDelta(start: number, end: number): number {
  return ((end - start) + PTS_WRAP) % PTS_WRAP;
}

/** Extract ISO 639-2 language code from PMT descriptors if present (descriptor_tag = 0x0A). */
function languageFromDescriptors(desc: Uint8Array): string | undefined {
  let p = 0;
  while (p + 2 <= desc.length) {
    const tag = desc[p]!;
    const len = desc[p + 1]!;
    if (tag === 0x0A && len >= 3) {
      const c1 = desc[p + 2]!, c2 = desc[p + 3]!, c3 = desc[p + 4]!;
      return String.fromCharCode(c1, c2, c3);
    }
    p += 2 + len;
  }
  return undefined;
}

/**
 * Pull the first PES payload (after the PES header) for a given PID. Returns
 * `null` if not enough packets are present in `tsBytes`.
 */
function firstPesPayload(tsBytes: Uint8Array, targetPid: number): Uint8Array | null {
  const acc: PesAccumulator = { pid: targetPid, streamType: 0, chunks: [], totalBytes: 0, pusiCount: 0 };
  for (const { pusi, pid, payload } of tsPackets(tsBytes)) {
    if (pid !== targetPid || !payload) continue;
    if (pusi) {
      if (acc.pusiCount === 1) {
        // Second PUSI means the first PES is complete.
        break;
      }
      acc.pusiCount += 1;
    }
    if (acc.pusiCount === 0) continue;
    acc.chunks.push(payload);
    acc.totalBytes += payload.length;
  }
  if (acc.totalBytes === 0) return null;
  let bytes = concat(acc.chunks, acc.totalBytes);
  // PES header: start_code_prefix(3)=0x000001, stream_id(1), packet_length(2)
  if (bytes.length < 9 || bytes[0] !== 0x00 || bytes[1] !== 0x00 || bytes[2] !== 0x01) return null;
  const streamId = bytes[3]!;
  // Optional PES header is only present for non-padding/private streams.
  // streamId 0xBD..0xEF (audio/video) has the extended header.
  if (streamId >= 0xC0 || streamId === 0xBD || streamId === 0xFD) {
    if (bytes.length < 9) return null;
    const pesHeaderDataLen = bytes[8]!;
    const headerEnd = 9 + pesHeaderDataLen;
    if (headerEnd >= bytes.length) return null;
    bytes = bytes.subarray(headerEnd);
  } else {
    bytes = bytes.subarray(6);
  }
  return bytes;
}

/** Strip H.264/HEVC emulation prevention bytes (0x03 after 0x0000) from a NAL RBSP. */
function stripEmulation(buf: Uint8Array): Uint8Array {
  const out = new Uint8Array(buf.length);
  let oi = 0;
  for (let i = 0; i < buf.length; i++) {
    if (i + 2 < buf.length && buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0x03) {
      out[oi++] = 0; out[oi++] = 0;
      i += 2;
    } else {
      out[oi++] = buf[i]!;
    }
  }
  return out.subarray(0, oi);
}

/**
 * Iterate NAL units inside an Annex-B byte stream. Yields raw NAL payloads
 * (header byte + RBSP), not including the start code.
 */
function* nalUnits(bytes: Uint8Array): Generator<Uint8Array> {
  let i = 0;
  const positions: number[] = [];
  while (i + 3 <= bytes.length) {
    if (bytes[i] === 0 && bytes[i + 1] === 0) {
      if (bytes[i + 2] === 1) { positions.push(i + 3); i += 3; continue; }
      if (i + 3 < bytes.length && bytes[i + 2] === 0 && bytes[i + 3] === 1) { positions.push(i + 4); i += 4; continue; }
    }
    i++;
  }
  for (let k = 0; k < positions.length; k++) {
    const start = positions[k]!;
    const end = k + 1 < positions.length ? positions[k + 1]! - 3 : bytes.length;
    if (end > start) yield bytes.subarray(start, end);
  }
}

class BitReader {
  private bitOffset = 0;
  constructor(private readonly bytes: Uint8Array, startBit = 0) {
    this.bitOffset = startBit;
  }
  /** Advance the cursor without producing a value. Safe for any `n` ≥ 0. */
  skip(n: number): void { this.bitOffset += n; }
  /** Read up to 31 bits. (32+ bit reads are unsafe in JS bitwise space — read in pieces.) */
  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = this.bitOffset >> 3;
      if (byteIdx >= this.bytes.length) { this.bitOffset++; continue; }
      const bitIdx = 7 - (this.bitOffset & 7);
      const bit = (this.bytes[byteIdx]! >> bitIdx) & 1;
      v = (v << 1) | bit;
      this.bitOffset++;
    }
    return v;
  }
  /** Unsigned Exp-Golomb. */
  ue(): number {
    let zeros = 0;
    while (zeros < 32) {
      if (this.bits(1) === 1) break;
      zeros++;
    }
    if (zeros === 0) return 0;
    const suffix = this.bits(zeros);
    return (1 << zeros) - 1 + suffix;
  }
  /** Signed Exp-Golomb. */
  se(): number {
    const ue = this.ue();
    return ue & 1 ? (ue + 1) >> 1 : -(ue >> 1);
  }
}

interface AvcInfo { width: number; height: number; profile: number; constraint: number; level: number; fps?: number; }

/** Parse an H.264 SPS RBSP (after the NAL header byte) for resolution, profile and (if VUI present) fps. */
function parseAvcSps(rbsp: Uint8Array): AvcInfo | null {
  if (rbsp.length < 4) return null;
  const profile = rbsp[0]!;
  const constraint = rbsp[1]!;
  const level = rbsp[2]!;
  const r = new BitReader(rbsp.subarray(3));
  r.ue(); // seq_parameter_set_id
  // Profiles with extra chroma/bit-depth fields:
  const hasExtra = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile);
  let chromaFormatIdc = 1;
  if (hasExtra) {
    chromaFormatIdc = r.ue();
    if (chromaFormatIdc === 3) r.bits(1); // separate_colour_plane_flag
    r.ue(); // bit_depth_luma_minus8
    r.ue(); // bit_depth_chroma_minus8
    r.bits(1); // qpprime_y_zero_transform_bypass_flag
    const scalingMatrixPresent = r.bits(1);
    if (scalingMatrixPresent) {
      // We don't actually need scaling lists; skip them safely.
      const limit = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < limit; i++) {
        const present = r.bits(1);
        if (present) skipScalingList(r, i < 6 ? 16 : 64);
      }
    }
  }
  r.ue(); // log2_max_frame_num_minus4
  const picOrderCntType = r.ue();
  if (picOrderCntType === 0) {
    r.ue(); // log2_max_pic_order_cnt_lsb_minus4
  } else if (picOrderCntType === 1) {
    r.bits(1); // delta_pic_order_always_zero_flag
    r.se();    // offset_for_non_ref_pic
    r.se();    // offset_for_top_to_bottom_field
    const n = r.ue();
    for (let i = 0; i < n; i++) r.se();
  }
  r.ue(); // max_num_ref_frames
  r.bits(1); // gaps_in_frame_num_value_allowed_flag
  const picWidthInMbsMinus1 = r.ue();
  const picHeightInMapUnitsMinus1 = r.ue();
  const frameMbsOnly = r.bits(1);
  if (!frameMbsOnly) r.bits(1); // mb_adaptive_frame_field_flag
  r.bits(1); // direct_8x8_inference_flag
  const frameCropping = r.bits(1);
  let cropLeft = 0, cropRight = 0, cropTop = 0, cropBottom = 0;
  if (frameCropping) {
    cropLeft = r.ue();
    cropRight = r.ue();
    cropTop = r.ue();
    cropBottom = r.ue();
  }
  const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * 2;
  const height = (2 - frameMbsOnly) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropTop + cropBottom) * 2;

  let fps: number | undefined;
  const vuiPresent = r.bits(1);
  if (vuiPresent) {
    const aspectRatioInfoPresent = r.bits(1);
    if (aspectRatioInfoPresent) {
      const aspectRatioIdc = r.bits(8);
      if (aspectRatioIdc === 255) { r.bits(16); r.bits(16); } // sar_width/height
    }
    if (r.bits(1)) r.bits(1); // overscan_info_present → overscan_appropriate
    if (r.bits(1)) { // video_signal_type_present
      r.bits(3); // video_format
      r.bits(1); // video_full_range_flag
      if (r.bits(1)) { // colour_description_present
        r.bits(8); r.bits(8); r.bits(8); // primaries / transfer / matrix
      }
    }
    if (r.bits(1)) { r.ue(); r.ue(); } // chroma_loc_info_present
    const timingPresent = r.bits(1);
    if (timingPresent) {
      const numUnitsInTick = r.bits(32);
      const timeScale = r.bits(32);
      if (numUnitsInTick > 0) fps = timeScale / (2 * numUnitsInTick);
    }
  }
  return { width, height, profile, constraint, level, fps };
}

function skipScalingList(r: BitReader, size: number): void {
  let lastScale = 8, nextScale = 8;
  for (let j = 0; j < size; j++) {
    if (nextScale !== 0) {
      const delta = r.se();
      nextScale = (lastScale + delta + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

interface HevcSpsInfo {
  width: number;
  height: number;
  profileSpace: number;
  profileIdc: number;
  tier: number;
  levelIdc: number;
  profileCompat: number;       // 32-bit flags as a uint32
  constraintBytes: Uint8Array; // 6 bytes
}

/**
 * Parse the leading fields of an HEVC SPS RBSP. Critically we read the 12-byte
 * profile_tier_level block byte-by-byte (it's always byte-aligned at byte 1)
 * so we never have to ask `BitReader.bits()` for 32 or 48 bits — JS bitwise
 * ops can't represent those.
 */
function parseHevcSps(rbsp: Uint8Array): HevcSpsInfo | null {
  if (rbsp.length < 13) return null;

  // Byte 0: sps_video_parameter_set_id(4) + sps_max_sub_layers_minus1(3) + temporal_id_nesting(1)
  const byte0 = rbsp[0]!;
  const maxSubLayersMinus1 = (byte0 >> 1) & 0x7;

  // Bytes 1..12: profile_tier_level for the general profile (12 bytes).
  const byte1 = rbsp[1]!;
  const profileSpace = (byte1 >> 6) & 0x3;
  const tier = (byte1 >> 5) & 0x1;
  const profileIdc = byte1 & 0x1f;
  const profileCompat = (((rbsp[2]! << 24) >>> 0) | (rbsp[3]! << 16) | (rbsp[4]! << 8) | rbsp[5]!) >>> 0;
  const constraintBytes = rbsp.slice(6, 12);
  const levelIdc = rbsp[12]!;

  // Resume at bit offset 13*8 = 104 with the bit reader for sub_layer + later.
  const r = new BitReader(rbsp, 13 * 8);

  // Sub-layer profile/level presence flags.
  const subPresent: { profile: number; level: number }[] = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    subPresent.push({ profile: r.bits(1), level: r.bits(1) });
  }
  // 2-bit reserved padding to byte-align if there are sub-layers.
  if (maxSubLayersMinus1 > 0) {
    for (let i = maxSubLayersMinus1; i < 8; i++) r.bits(2);
  }
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (subPresent[i]!.profile) r.skip(88); // 11 bytes: profile_space..constraints (no level)
    if (subPresent[i]!.level) r.skip(8);    // 1 byte: level
  }

  r.ue(); // sps_seq_parameter_set_id
  const chromaFormatIdc = r.ue();
  if (chromaFormatIdc === 3) r.bits(1); // separate_colour_plane_flag
  const width = r.ue();
  const height = r.ue();
  let cropLeft = 0, cropRight = 0, cropTop = 0, cropBottom = 0;
  if (r.bits(1)) { // conformance_window_flag
    cropLeft = r.ue();
    cropRight = r.ue();
    cropTop = r.ue();
    cropBottom = r.ue();
  }
  const subX = (chromaFormatIdc === 1 || chromaFormatIdc === 2) ? 2 : 1;
  const subY = (chromaFormatIdc === 1) ? 2 : 1;
  return {
    width: width - (cropLeft + cropRight) * subX,
    height: height - (cropTop + cropBottom) * subY,
    profileSpace,
    profileIdc,
    tier,
    levelIdc,
    profileCompat,
    constraintBytes,
  };
}

/** Find an MPEG-2 sequence header (0x000001B3) → width, height, fps. */
function parseMpeg2Sequence(es: Uint8Array): { width: number; height: number; fps?: number; bitrate?: number } | null {
  for (let i = 0; i + 11 < es.length; i++) {
    if (es[i] !== 0 || es[i + 1] !== 0 || es[i + 2] !== 1 || es[i + 3] !== 0xB3) continue;
    const p = i + 4;
    const width = (es[p]! << 4) | (es[p + 1]! >> 4);
    const height = ((es[p + 1]! & 0x0f) << 8) | es[p + 2]!;
    const frameRateCode = es[p + 3]! & 0x0f;
    const bitrateUpper = es[p + 4]!;
    const bitrateMidLower = (es[p + 5]! << 2) | (es[p + 6]! >> 6);
    const bitrateRaw = (bitrateUpper << 10) | bitrateMidLower;
    const bitrate = bitrateRaw !== 0x3FFFF ? bitrateRaw * 400 : undefined;
    const fpsTable = [undefined, 24000/1001, 24, 25, 30000/1001, 30, 50, 60000/1001, 60];
    const fps = fpsTable[frameRateCode];
    return { width, height, fps, bitrate };
  }
  return null;
}

/** ADTS frame header → AAC profile / sample-rate / channels. */
function parseAdts(es: Uint8Array): { profile: number; sampleRate: number; channels: number } | null {
  for (let i = 0; i + 7 < es.length; i++) {
    if (es[i] !== 0xFF || (es[i + 1]! & 0xF6) !== 0xF0) continue;
    const profile = ((es[i + 2]! >> 6) & 0x03) + 1; // MPEG-4 AOT
    const srIndex = (es[i + 2]! >> 2) & 0x0F;
    const channelCfg = ((es[i + 2]! & 0x01) << 2) | ((es[i + 3]! >> 6) & 0x03);
    const SR = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    return { profile, sampleRate: SR[srIndex] ?? 0, channels: channelCfg };
  }
  return null;
}

/** AC-3 sync frame → sample rate + acmod. */
function parseAc3(es: Uint8Array): { sampleRate: number; channels: number; bitrate: number } | null {
  for (let i = 0; i + 6 < es.length; i++) {
    if (es[i] !== 0x0B || es[i + 1] !== 0x77) continue;
    const fscodFrmsizecod = es[i + 4]!;
    const fscod = (fscodFrmsizecod >> 6) & 0x3;
    const frmsizecod = fscodFrmsizecod & 0x3f;
    const acmod = (es[i + 6]! >> 5) & 0x7;
    const SR = [48000, 44100, 32000, 0];
    const sampleRate = SR[fscod] ?? 0;
    // AC-3 bitrate table for frmsizecod >> 1 (32 entries, kbps), valid for any fscod
    const BR = [32,40,48,56,64,80,96,112,128,160,192,224,256,320,384,448,512,576,640];
    const bitrate = (BR[frmsizecod >> 1] ?? 0) * 1000;
    // acmod → main channels (LFE is separate via lfeon bit, ignored here)
    const CH = [2, 1, 2, 3, 3, 4, 4, 5];
    return { sampleRate, channels: CH[acmod] ?? 0, bitrate };
  }
  return null;
}

function buildAvcCodecString(profile: number, constraint: number, level: number): string {
  const hex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
  return `avc1.${hex(profile)}${hex(constraint)}${hex(level)}`;
}

/**
 * Build an RFC 6381 HEVC codec string from a parsed SPS.
 * Format: `hev1.<spacePrefix><profile_idc>.<reversed_profile_compat_hex>.<L|H><level_idc>.<constraint_hex_dot_separated>`
 * (Mirrors the hvcC-based builder in mp4.ts; trailing zero constraint bytes are stripped.)
 */
function buildHevcCodecString(sps: HevcSpsInfo): string {
  const spacePrefix = ['', 'A', 'B', 'C'][sps.profileSpace] ?? '';
  let pcRev = 0;
  for (let i = 0; i < 32; i++) if ((sps.profileCompat >>> i) & 1) pcRev = (pcRev | (1 << (31 - i))) >>> 0;
  const parts: string[] = [];
  let lastNonZero = -1;
  for (let i = 0; i < 6; i++) if (sps.constraintBytes[i] !== 0) lastNonZero = i;
  for (let i = 0; i <= lastNonZero; i++) parts.push(sps.constraintBytes[i]!.toString(16).toUpperCase());
  if (parts.length === 0) parts.push('0');
  return `hev1.${spacePrefix}${sps.profileIdc}.${pcRev.toString(16).toUpperCase()}.${sps.tier ? 'H' : 'L'}${sps.levelIdc}.${parts.join('.')}`;
}

/** Hex preview for opaque container metadata. */
function refineFromEs(track: TrackInfo, streamType: number, es: Uint8Array): void {
  if (streamType === 0x1B) {
    // H.264 — find SPS NAL (nal_unit_type 7)
    for (const nal of nalUnits(es)) {
      if (nal.length === 0) continue;
      const nalType = nal[0]! & 0x1f;
      if (nalType !== 7) continue;
      const rbsp = stripEmulation(nal.subarray(1));
      const sps = parseAvcSps(rbsp);
      if (sps) {
        track.codec = buildAvcCodecString(sps.profile, sps.constraint, sps.level);
        track.codecName = friendlyCodec(track.codec);
        track.width = sps.width;
        track.height = sps.height;
        if (sps.fps && isFinite(sps.fps) && sps.fps > 0 && sps.fps < 240) track.fps = sps.fps;
      }
      return;
    }
  } else if (streamType === 0x24) {
    for (const nal of nalUnits(es)) {
      if (nal.length === 0) continue;
      const nalType = (nal[0]! >> 1) & 0x3f;
      if (nalType !== 33) continue; // SPS_NUT
      const rbsp = stripEmulation(nal.subarray(2));
      const sps = parseHevcSps(rbsp);
      if (sps) {
        track.codec = buildHevcCodecString(sps);
        track.codecName = friendlyCodec(track.codec);
        track.width = sps.width;
        track.height = sps.height;
      }
      return;
    }
  } else if (streamType === 0x02 || streamType === 0x01) {
    const seq = parseMpeg2Sequence(es);
    if (seq) {
      track.width = seq.width;
      track.height = seq.height;
      if (seq.fps) track.fps = seq.fps;
      if (seq.bitrate) track.bitrate = seq.bitrate;
    }
  } else if (streamType === 0x0F || streamType === 0x11) {
    const adts = parseAdts(es);
    if (adts) {
      track.codec = `mp4a.40.${adts.profile}`;
      track.codecName = friendlyCodec(track.codec);
      if (adts.sampleRate) track.sampleRate = adts.sampleRate;
      if (adts.channels) track.channels = adts.channels;
    }
  } else if (streamType === 0x81 || streamType === 0x87) {
    const ac3 = parseAc3(es);
    if (ac3) {
      if (ac3.sampleRate) track.sampleRate = ac3.sampleRate;
      if (ac3.channels) track.channels = ac3.channels;
      if (ac3.bitrate) track.bitrate = ac3.bitrate;
    }
  }
}

export async function parseMpegTs(url: string, signal?: AbortSignal): Promise<StreamInfo> {
  const info: StreamInfo = {
    url,
    format: 'mpegts',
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

  // First pass: index PSI packets by PID so we can reassemble PAT/PMT without
  // re-iterating the whole buffer multiple times.
  const psiByPid = new Map<number, { pusi: boolean; payload: Uint8Array | null }[]>();
  for (const pkt of tsPackets(head.bytes)) {
    if (pkt.pid === PAT_PID || (pkt.pid >= 0x0010 && pkt.pid < 0x1FFF)) {
      // We don't know yet which low PIDs carry PMT, so just stash everything
      // outside the well-known ranges below the elementary range.
      const arr = psiByPid.get(pkt.pid) ?? [];
      arr.push({ pusi: pkt.pusi, payload: pkt.payload });
      psiByPid.set(pkt.pid, arr);
    }
  }

  const patPackets = psiByPid.get(PAT_PID);
  if (!patPackets) {
    info.error = 'no PAT (PID 0) found in first chunk';
    return info;
  }
  const patSection = readPsiSection(patPackets);
  if (!patSection) {
    info.error = 'PAT incomplete in first chunk';
    return info;
  }
  const programs = parsePat(patSection);

  const elementary: { pid: number; streamType: number; descriptors: Uint8Array }[] = [];
  for (const { pmtPid } of programs) {
    const pmtPackets = psiByPid.get(pmtPid);
    if (!pmtPackets) continue;
    const pmtSection = readPsiSection(pmtPackets);
    if (!pmtSection) continue;
    const pmt = parsePmt(pmtSection);
    for (const s of pmt.streams) elementary.push(s);
  }

  if (elementary.length === 0) {
    info.error = 'no elementary streams discovered in PMT';
    return info;
  }

  /** First video PID we recognise — used to derive duration from PTS. */
  let videoPid: number | undefined;

  for (const es of elementary) {
    const map = STREAM_TYPE[es.streamType];
    const track: TrackInfo = {
      kind: map?.kind ?? 'unknown',
      codec: map?.codec,
      codecName: map ? friendlyCodec(map.codec) : undefined,
      language: languageFromDescriptors(es.descriptors),
    };
    // Try to refine from the first PES payload for this PID.
    const pes = firstPesPayload(head.bytes, es.pid);
    if (pes) refineFromEs(track, es.streamType, pes);
    info.tracks.push(track);
    if (track.kind === 'video' && videoPid === undefined) videoPid = es.pid;
  }

  // Duration: take the earliest PTS in the head chunk and the latest PTS in
  // the tail chunk for the video PID. For files small enough to fit in our
  // head buffer, just use the min/max we already saw.
  if (videoPid !== undefined) {
    const headRange = scanPtsRange(head.bytes, videoPid);
    if (headRange.firstPts !== undefined) {
      let firstPts = headRange.firstPts;
      let lastPts = headRange.lastPts ?? headRange.firstPts;
      if (info.totalBytes && info.totalBytes > head.bytes.length * 1.25) {
        // Worth fetching the tail.
        const tailSize = Math.min(INITIAL_CHUNK, info.totalBytes);
        const tailStart = Math.max(0, info.totalBytes - tailSize);
        try {
          const tail = await fetchRange(url, { start: tailStart, end: info.totalBytes - 1, signal });
          const tailRange = scanPtsRange(tail.bytes, videoPid);
          if (tailRange.lastPts !== undefined) lastPts = ptsMax(lastPts, tailRange.lastPts);
        } catch (e) {
          info.error = (info.error ? info.error + '; ' : '') + 'tail PTS fetch failed: ' + (e as Error).message;
        }
      }
      const ticks = ptsDelta(firstPts, lastPts);
      // Sanity: anything over 24 hours is almost certainly a wrap mishap; ignore.
      const dur = ticks / PTS_RATE;
      if (dur > 0 && dur < 24 * 3600) {
        info.durationSec = dur;
        if (info.totalBytes && info.totalBytes > 0) {
          info.overallBitrate = (info.totalBytes * 8) / dur;
        }
      }
    }
  }

  info.partial = false;
  return info;
}
