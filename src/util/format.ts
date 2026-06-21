export function humanBitrate(bps?: number): string {
  if (!bps || !isFinite(bps) || bps <= 0) return '—';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  if (bps >= 1_000) return `${(bps / 1_000).toFixed(0)} kbps`;
  return `${Math.round(bps)} bps`;
}

export function humanBytes(b?: number): string {
  if (!b || !isFinite(b) || b <= 0) return '—';
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 2 : 1)} ${u[i]}`;
}

export function humanDuration(sec?: number): string {
  if (!sec || !isFinite(sec) || sec <= 0) return '—';
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const pad = (n: number) => n.toString().padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Friendly name for an RFC 6381 codec string. */
export function friendlyCodec(codec?: string): string | undefined {
  if (!codec) return undefined;
  const c = codec.toLowerCase();
  if (c.startsWith('avc1') || c.startsWith('avc3')) {
    // avc1.PPCCLL — profile, constraint, level
    const m = /avc[13]\.([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/.exec(c);
    if (m) {
      const profile = ({ '42': 'Baseline', '4d': 'Main', '58': 'Extended', '64': 'High', '6e': 'High 10', '7a': 'High 4:2:2', 'f4': 'High 4:4:4' } as Record<string, string>)[m[1]!] ?? `0x${m[1]}`;
      const level = (parseInt(m[3]!, 16) / 10).toFixed(1);
      return `H.264 ${profile} @ L${level}`;
    }
    return 'H.264';
  }
  if (c.startsWith('hev1') || c.startsWith('hvc1')) return 'HEVC (H.265)';
  if (c.startsWith('av01')) return 'AV1';
  if (c.startsWith('vp09')) return 'VP9';
  if (c.startsWith('vp08')) return 'VP8';
  if (c.startsWith('mp4a')) {
    if (c === 'mp4a.40.2' || c === 'mp4a.40.02') return 'AAC LC';
    if (c === 'mp4a.40.5' || c === 'mp4a.40.05') return 'HE-AAC';
    if (c === 'mp4a.40.29') return 'HE-AAC v2';
    return 'AAC';
  }
  if (c === 'opus') return 'Opus';
  if (c === 'vorbis') return 'Vorbis';
  if (c.startsWith('ac-3') || c === 'ec-3') return c === 'ec-3' ? 'E-AC-3' : 'AC-3';
  if (c.startsWith('flac')) return 'FLAC';
  return codec;
}
