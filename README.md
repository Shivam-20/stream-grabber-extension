# Stream Grabber (Original Open Source)

A minimal Manifest V3 Chrome extension that detects media requests on the active tab and lets you download direct media files. **No artificial download limits.**

## What it does

- Watches network responses for media content types and common media extensions (`mp4`, `webm`, `mp3`, `m3u8`, `mpd`, etc.).
- Shows detected items in the popup for the current tab, with a badge count on the extension icon.
- **Filter** detected items by type, filename, or URL.
- **Two actions per item:** **Copy** (copies the URL) and **Download** (direct files) / **Merge** (HLS/DASH manifests) — nothing else.
- **Direct files** (`mp4`, `webm`, audio files): **Download** saves via Chrome's Downloads API.
- **HLS manifests** (`.m3u8`): Download merges segments in-browser into a single `.ts` file, no backend servers. Master playlists auto-select the highest-resolution variant; AES-128-encrypted playlists are decrypted with WebCrypto.
- **DASH manifests** (`.mpd`): Download merges segments in-browser into a single `.mp4` file (prepending fMP4/CMAF init segments), no backend servers. Representation selection auto-picks the highest resolution and bitrate. Note: for manifests with separate video-only and audio-only AdaptationSets, the in-browser merge downloads the video stream; merging split audio/video tracks into a single container without re-encoding is best done via **Copy URL** and local FFmpeg stream copy.

## Install (unpacked)

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select this folder: `stream-grabber-extension`.

## Notes / limits

- **No artificial limits** in this extension.
- **DRM-protected content** (Widevine/PlayReady/FairPlay encrypted streams) cannot be downloaded by this kind of extension.
- **YouTube** and some sites may be restricted by site terms/policies; this project does not include YouTube-specific bypass logic.
- Manifest detection allows direct in-browser merging for both HLS and DASH, or copying the manifest URL for external tools.

## Merging HLS/DASH streams

An `.m3u8`/`.mpd` is a playlist of many small segments, not a single video file. Merging means fetching all segments and combining them into one file.

**In-browser Merge (HLS & DASH):** click **Merge** on an `.m3u8` or `.mpd` item.
- **HLS (.m3u8)**: Fetches the playlist, picks the best variant if it's a master playlist, downloads all segments, concatenates them (MPEG-TS segments join byte-for-byte), and saves `name.ts`. AES-128 playlists are decrypted using the key from the manifest.
- **DASH (.mpd)**: Parses the MPD XML manifest, selects the best representation by resolution and bandwidth, prepends the fMP4/CMAF initialization segment, fetches all media segments sequentially, and saves `name.mp4` (or `name.ts`). Note: streams with split video-only and audio-only AdaptationSets save the video track; merging separate audio/video ISO BMFF tracks into a single interleaved file requires stream remuxing via local FFmpeg (`ffmpeg -i "MANIFEST_URL" -c copy output.mp4`).
- Progress shows live in the popup progress bar.
- DRM-protected streams (Widevine/PlayReady/FairPlay) cannot be downloaded. Streams blocked by remote server CORS or anti-hotlinking will report a clear error.

**Local FFmpeg alternative (HLS/DASH):** if you prefer a local tool, click **Copy URL** and run this command where FFmpeg is installed:

```
ffmpeg -i "MANIFEST_URL" -c copy "output.mp4"
```

- `-c copy` is a *stream copy*: it repackages segments without re-encoding, so it is fast and keeps original quality.
- If the stream has separate audio/video tracks, FFmpeg selects one of each automatically.
- No backend servers are involved either way.

## Files

- `manifest.json` - MV3 manifest.
- `src/background.js` - network detection, per-tab media storage, badge, download handler.
- `src/popup.html/css/js` - popup UI, filter, copy/download actions.
- `icons/` - extension icons.

## Legal

Use only on media you own or have rights to download. This is an original implementation, not a copy of Video Download Helper.
