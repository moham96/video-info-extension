# Privacy Policy — Video Info

_Last updated: 2026_

Video Info is a browser extension that displays technical information
(resolution, codec, bitrate, frame rate, duration, track structure) about
video and audio streams loaded by the web pages you visit.

## The short version

**Video Info does not collect, store, transmit, or sell any personal data.**
Everything the extension does happens locally inside your browser. There is no
analytics, no tracking, no remote server operated by this extension, and no
account.

## What the extension accesses, and why

| Capability | Why it's needed | Where the data goes |
| --- | --- | --- |
| **Observing network requests** (`webRequest`) | To notice when a page requests a media file or streaming manifest (`.mp4`, `.m3u8`, `.mpd`, `.webm`, `.ts`, …) so it can identify the stream. | Stays in the extension's in-memory state for the current tab. Never leaves your browser. |
| **Access to websites you visit** (`host_permissions: <all_urls>`) | Streams are served from many different domains (CDNs, partner hosts), so the extension can't know the host list in advance. It needs access to read the small header byte ranges of a stream to parse its metadata. | Used only to issue range requests for stream metadata. No page content is read or stored. |
| **Reading a small part of the stream** | To extract metadata the extension fetches only the first ~256 KiB (and occasionally the file's tail or its initialization segment) of a media URL using HTTP Range requests — never the whole file. | Parsed locally; only the resulting summary (codec, resolution, etc.) is shown to you. The bytes are discarded. |
| **Tab information** (`tabs`) | To show the streams detected on the tab you're currently viewing and to update the on-player overlay. | Stays local. |
| **Navigation events** (`webNavigation`) | To clear the list of detected streams when you navigate to a new page. | Stays local. |

## Cookies / credentials

When the extension fetches the small metadata byte range of a stream, it uses
your browser's existing credentials (cookies) for that request — the same
credentials the page itself used to load the stream. This is required so that
streams behind a login (e.g. a subscription video service) can be inspected.
These requests go **only** to the same stream URL the page already requested,
and the response is used only to parse metadata locally. No credentials or
responses are sent anywhere else.

## Data storage

The extension keeps a short-lived, in-memory list of detected streams per tab.
This is cleared automatically when you navigate away or close the tab. Nothing
is written to disk, `chrome.storage`, cookies, or any external service.

## Third parties

The extension contacts no third-party services. It does not include analytics
SDKs, advertising, or telemetry of any kind.

## Changes

If this policy changes, the updated version will be published in the
extension's repository and store listing with a new "last updated" date.

## Contact

Questions about this policy can be raised via the extension's public
repository issue tracker.
