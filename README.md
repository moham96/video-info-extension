# Video Info — Chrome / Brave extension

Shows resolution, codec, bitrate, FPS, duration and track structure for video
streams playing in any web page. Inspired by `mediainfo` / `ffprobe`: it reads
only the small header byte ranges from the network — never the whole stream.

Two surfaces:

1. **On-player overlay** — a small pill anchored to the top-left of each
   `<video>` element. Clicking it opens a panel with the full stream info.
2. **Toolbar popup** — click the extension icon to see every stream detected
   on the active tab, with copy / open / re-probe actions.

## Supported formats (initial cut)

| Container                  | Source                                          | Status |
| -------------------------- | ----------------------------------------------- | ------ |
| MP4 / M4V / M4A            | progressive download                            | ✅ full |
| QuickTime MOV              | progressive download                            | ✅ full |
| Fragmented MP4 (fMP4 / m4s)| HLS, DASH segments, MSE playback                | ✅ codec / resolution / duration |
| HLS playlist (`.m3u8`)     | master + media playlists                        | ✅ variants enumerated; first fMP4 or MPEG-TS segment probed |
| MPEG-TS (`.ts`)            | HLS segments + standalone files                 | ✅ PAT / PMT, H.264 SPS, ADTS, AC-3 |
| WebM / Matroska            | progressive download                            | ✅ tracks, codec, resolution, fps, duration |
| DASH (`.mpd`)              | on-demand + live manifests                      | ✅ Representations enumerated; first init segment probed |

The detection lives in [src/parsers/index.ts](src/parsers/index.ts).
MPEG-TS and WebM are the next two parsers to fill in.

## How it works

* `chrome.webRequest` (in [src/background.ts](src/background.ts)) watches
  every network request from the page and flags ones whose URL extension or
  `Content-Type` indicate a media resource.
* The background service worker then issues a **byte-range** `GET` to fetch
  only the bytes needed to parse the file's metadata (typically the first
  256 KiB for ISOBMFF; the file's tail if the `moov` box is at the end).
  See [src/util/range-fetch.ts](src/util/range-fetch.ts).
* The parsers walk the ISOBMFF box tree
  ([src/parsers/mp4.ts](src/parsers/mp4.ts)) or HLS playlist
  ([src/parsers/hls.ts](src/parsers/hls.ts)) and produce a `StreamInfo`
  describing each track.
* The content script ([src/content/content.ts](src/content/content.ts))
  pins an overlay to each visible `<video>` element and pulls the latest
  `StreamInfo` from the background.
* The popup ([src/popup/popup.ts](src/popup/popup.ts)) is a thin renderer
  for the same data, scoped to the active tab.

## Local development

```bash
npm install
npm run dev     # Vite + @crxjs HMR; writes to dist/
```

Then in Brave / Chrome:

1. Open `brave://extensions` (or `chrome://extensions`).
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and choose this project's `dist/` directory.
4. Open any page with a video. The overlay appears when the player loads
   the first media bytes.

For a production build:

```bash
npm run build      # writes dist/ (no source maps in production mode)
```

Then load `dist/` unpacked, or build a store-ready zip:

```bash
npm run package    # builds + writes video-info-extension.zip
```

> The extension uses `chrome.*` APIs only, so it cannot be exercised via
> a plain dev server — it must be loaded into a browser as an unpacked
> extension.

## Test site

A self-contained page with one player per supported format lives in
[test-site/](test-site/). After building the extension, run:

```bash
npx vite serve test-site
```

…and open the printed URL with the extension loaded. Each card explains what
the extension should detect for that format. If something fails, open the
popup's **Show network log** to see exactly what the background saw and why it
classified each URL as probed / ignored / duplicate / capped.

## Permissions explained

| Permission       | Why                                                              |
| ---------------- | ---------------------------------------------------------------- |
| `webRequest`     | Observe stream URLs as they're requested by the page.            |
| `webNavigation`  | Clear per-tab state on top-frame navigation.                     |
| `tabs`           | Read active tab info for the popup; send messages to content.    |
| `<all_urls>`     | Stream URLs can come from any origin (CDNs, partner domains).    |

No network telemetry is sent anywhere — all parsing happens locally in the
background service worker. See [PRIVACY.md](PRIVACY.md) for the full policy.

## Limitations

* fMP4 fps is currently derived from the init segment when possible; for
  many segmented streams it falls back to the value advertised by the HLS
  master playlist (`FRAME-RATE`).
* MSE / blob: playback (YouTube etc.) only matches by the underlying
  network URLs the page fetches; the overlay shows the most recently
  detected stream on that tab when it can't match against the `<video>`'s
  `src`.
* Range-rejecting servers (`Accept-Ranges: none` or ignored `Range:`
  headers) larger than 4 MiB are skipped to avoid burning bandwidth.

## Publishing to the Chrome Web Store

Run `npm run package` to produce `video-info-extension.zip`, then upload it in
the [Developer Dashboard](https://chrome.google.com/webstore/devconsole).

What the listing will ask for, and how to answer it:

- **Single purpose** — "Show technical metadata (resolution, codec, bitrate,
  FPS, duration) about video/audio streams on the current page."
- **`webRequest` justification** — "Detect media stream URLs as the page
  requests them so their format can be identified."
- **Broad host permission (`<all_urls>`) justification** — "Streams are served
  from arbitrary CDNs/partner domains not known in advance; the extension must
  read a small header byte-range from the stream's host to parse its metadata."
- **`tabs` justification** — "Show the streams detected on the active tab and
  message the on-page overlay."
- **Remote code** — "No" (everything is bundled; nothing is `eval`'d or fetched
  as executable code).
- **Data usage** — Check *none*: the extension collects/transmits no user data.
  Link [PRIVACY.md](PRIVACY.md) (host it at a public URL) as the privacy policy.

### Manual steps still required before submitting

These can't be done from code and are on you:

1. **Real icons.** `public/icons/icon-*.png` are functional placeholders
   (a generated play-button glyph). Replace them with branded artwork at
   16/32/48/128 px before release.
2. **Store assets.** Provide at least one 1280×800 (or 640×400) screenshot and
   a 440×280 small promo tile. Screenshots of the on-player overlay + the popup
   on the [test site](test-site/) work well.
3. **Pick a unique name.** "Video Info" is generic and may collide with
   existing listings or trademarks — consider a distinct name in
   `src/manifest.ts` (`name`) before publishing.
4. **Host the privacy policy** at a public URL and paste that URL into the
   listing's privacy section.

## Next steps

* **DRM detection** — surface Widevine / PlayReady / FairPlay from MP4 `pssh`
  boxes, HLS `#EXT-X-KEY`, and DASH `<ContentProtection>`.
* **Subtitle tracks** — currently surfaced for MP4 if the handler is `sbtl`;
  extend to HLS `#EXT-X-MEDIA:TYPE=SUBTITLES` and DASH text adaptation sets.
* **WebM CodecPrivate decode** — refine `vp09` / `av01` / `hev1` codec strings
  from `CodecPrivate` instead of stopping at the bare CodecID.
* **DASH SegmentTimeline** — currently we trust `mediaPresentationDuration`;
  for VOD with `SegmentTimeline` we could compute duration from the timeline
  if the attribute is missing.
