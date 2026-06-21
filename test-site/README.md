# Video Info — test site

Static page with one `<video>` per supported streaming format, so you can
sanity-check the extension end-to-end after building it.

## Run it

The page uses no build step. Open it however you like:

```bash
# Option 1 — Vite already in the project (recommended):
cd /Users/rhx/projects/video-info-extension
npx vite serve test-site

# Option 2 — Python's stdlib server (Range support is good enough for
# our parsers but some players are picky):
cd test-site
python3 -m http.server 8080
```

Then open the URL it prints (e.g. http://localhost:5173 or
http://localhost:8080) in Brave/Chrome with the extension loaded.

## What it covers

| Card                  | URL                                                                                                          | Extension should show |
| --------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------- |
| Progressive MP4       | commondatastorage.googleapis.com/...BigBuckBunny.mp4                                                         | Format=MP4, H.264, AAC, resolution, fps, bitrate |
| Progressive WebM      | test-videos.co.uk/...Big_Buck_Bunny_360_10s_1MB.webm                                                         | Format detected; full track parsing TODO |
| HLS · TS              | test-streams.mux.dev/x36xhzz/x36xhzz.m3u8                                                                    | Format=HLS, N variants enumerated |
| HLS · fMP4            | devstreaming-cdn.apple.com/...img_bipbop_adv_example_fmp4/master.m3u8                                        | Format=fMP4, full track info from init segment |
| MPEG-DASH             | dash.akamaized.net/akamai/bbb_30fps/bbb_30fps.mpd                                                            | Format detected; full parsing TODO |
| Standalone MPEG-TS    | test-streams.mux.dev/x36xhzz/url_8/193039199_mp4_h264_aac_hq_7.ts                                            | Format detected; parser TODO |
| MOV                   | download.samplelib.com/mp4/sample-5s.mp4                                                                     | Same as MP4 (no public durable .mov URL handy) |

If a card shows nothing in the on-player overlay but the popup also has no entry
for it, that's a detection bug — open the service-worker DevTools from
`brave://extensions` (Inspect views → service worker) and look at the
`webRequest` events.
