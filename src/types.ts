export type StreamFormat = 'mp4' | 'fmp4' | 'mov' | 'webm' | 'hls' | 'dash' | 'mpegts' | 'unknown';

export interface TrackInfo {
  kind: 'video' | 'audio' | 'subtitle' | 'unknown';
  codec?: string;          // e.g. "avc1.640028", "hev1.1.6.L150.B0", "mp4a.40.2", "opus"
  codecName?: string;      // friendly: "H.264 High", "HEVC Main", "AAC LC"
  width?: number;
  height?: number;
  fps?: number;
  bitrate?: number;        // bits/sec
  sampleRate?: number;     // audio Hz
  channels?: number;       // audio
  durationSec?: number;
  language?: string;
}

export interface StreamInfo {
  url: string;
  pageUrl?: string;
  tabId?: number;
  format: StreamFormat;
  container?: string;       // e.g. "isom", "mp42", "qt  ", "webm"
  totalBytes?: number;      // from Content-Length / Content-Range total
  durationSec?: number;
  overallBitrate?: number;  // bits/sec
  tracks: TrackInfo[];
  variants?: HlsVariant[];  // for HLS master playlists
  fetchedAt: number;
  partial?: boolean;        // true if we only have a quick estimate
  error?: string;
  /** Informational message — e.g. "tracks resolved via init segment X". Rendered neutrally. */
  note?: string;
}

export interface HlsVariant {
  url: string;
  bandwidth?: number;
  averageBandwidth?: number;
  width?: number;
  height?: number;
  fps?: number;
  codecs?: string;
}

/** One entry in the per-tab debug log of every media URL the background has seen. */
export interface DebugEntry {
  url: string;
  /** How the URL was classified. */
  action: 'probed' | 'ignored' | 'duplicate' | 'capped';
  /** Why it was ignored, if applicable. */
  reason?: string;
  contentType?: string;
  resourceType?: string;
  at: number;
}

// Message protocol between content/popup and background.
export type Msg =
  | { type: 'GET_STREAMS_FOR_TAB'; tabId?: number }
  | { type: 'GET_STREAMS_FOR_PAGE' }       // content script asks for its own tab
  | { type: 'GET_DEBUG_FOR_TAB'; tabId?: number }
  | { type: 'REPROBE'; url: string }
  | { type: 'STREAMS_UPDATED'; tabId: number };

export interface StreamsResponse {
  streams: StreamInfo[];
}

export interface DebugResponse {
  entries: DebugEntry[];
}
