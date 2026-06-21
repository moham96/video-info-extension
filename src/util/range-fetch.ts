/**
 * Byte-range HTTP utilities. We deliberately avoid downloading whole streams —
 * everything goes through Range requests so we read only the metadata bytes
 * (atoms/boxes/headers) needed by the parsers.
 */

export interface RangeResult {
  bytes: Uint8Array;
  /** Byte offset within the resource that `bytes[0]` corresponds to. */
  start: number;
  /** Total resource size, if the server reported it (Content-Range total). */
  totalSize?: number;
  /** Whether the server actually honoured the Range request. */
  partial: boolean;
  contentType?: string;
}

export interface FetchOptions {
  /** Inclusive byte range [start, end] — `end` may be omitted to mean "rest of file". */
  start: number;
  end?: number;
  /** Reuse credentials for same-origin requests so authed streams work. */
  credentials?: RequestCredentials;
  signal?: AbortSignal;
  /** Hint for `Accept` header. */
  accept?: string;
}

/**
 * Fetch a byte range. Falls back to a full GET only if the server ignores Range
 * AND the body is below `maxFullFallbackBytes` (default 4 MiB) — otherwise we
 * abort to avoid burning bandwidth.
 */
export async function fetchRange(
  url: string,
  opts: FetchOptions,
  maxFullFallbackBytes = 4 * 1024 * 1024,
): Promise<RangeResult> {
  const rangeHeader = opts.end !== undefined
    ? `bytes=${opts.start}-${opts.end}`
    : `bytes=${opts.start}-`;

  const headers: Record<string, string> = { Range: rangeHeader };
  if (opts.accept) headers.Accept = opts.accept;

  const resp = await fetch(url, {
    method: 'GET',
    headers,
    credentials: opts.credentials ?? 'include',
    signal: opts.signal,
    // Bypass caches that might strip Range headers.
    cache: 'no-store',
  });

  if (!resp.ok && resp.status !== 206) {
    throw new Error(`HTTP ${resp.status} for ${url}`);
  }

  const contentType = resp.headers.get('Content-Type') ?? undefined;
  const partial = resp.status === 206;
  let totalSize: number | undefined;

  const contentRange = resp.headers.get('Content-Range');
  if (contentRange) {
    // e.g. "bytes 0-65535/123456789"
    const m = /\/(\d+|\*)$/.exec(contentRange);
    if (m && m[1] !== '*') totalSize = Number(m[1]);
  } else {
    const cl = resp.headers.get('Content-Length');
    if (cl) totalSize = Number(cl);
  }

  // If the server ignored Range, decide whether to consume or abort.
  if (!partial) {
    const cl = Number(resp.headers.get('Content-Length') ?? 0);
    if (cl && cl > maxFullFallbackBytes) {
      // Abort the body — we don't want to download a 2 GiB movie.
      try { await resp.body?.cancel(); } catch { /* ignore */ }
      throw new Error(`Server ignored Range and body is ${cl} bytes (> ${maxFullFallbackBytes})`);
    }
  }

  const buf = new Uint8Array(await resp.arrayBuffer());

  // If we asked for [start, end] but got the whole file, slice down so
  // callers can treat `start` as the absolute offset of bytes[0].
  if (!partial && opts.start > 0) {
    const sliced = buf.subarray(opts.start, opts.end !== undefined ? opts.end + 1 : undefined);
    return { bytes: new Uint8Array(sliced), start: opts.start, totalSize, partial: false, contentType };
  }

  return { bytes: buf, start: partial ? opts.start : 0, totalSize, partial, contentType };
}

/** HEAD request to learn size + content-type without downloading. */
export async function probeHead(url: string, signal?: AbortSignal): Promise<{
  totalSize?: number;
  contentType?: string;
  acceptsRanges: boolean;
}> {
  const resp = await fetch(url, {
    method: 'HEAD',
    credentials: 'include',
    cache: 'no-store',
    signal,
  });
  const cl = resp.headers.get('Content-Length');
  const ar = resp.headers.get('Accept-Ranges');
  return {
    totalSize: cl ? Number(cl) : undefined,
    contentType: resp.headers.get('Content-Type') ?? undefined,
    acceptsRanges: (ar ?? '').toLowerCase().includes('bytes'),
  };
}

/** Helper to fetch a text resource (for HLS playlists). */
export async function fetchText(url: string, signal?: AbortSignal): Promise<string> {
  const resp = await fetch(url, { credentials: 'include', cache: 'no-store', signal });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
  return resp.text();
}
