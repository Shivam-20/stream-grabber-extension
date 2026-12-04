# Stream Grabber Documentation

## Overview

**Stream Grabber** is a minimal Manifest V3 Chrome extension that detects media requests on the active tab and lets you download direct media files. It is distributed as original open-source software with no artificial download limits.

The extension works by intercepting network responses, identifying media content (video, audio, HLS, DASH manifests), and presenting detected items in a popup UI where users can copy URLs or download/merge files directly in the browser.

### Core Capabilities

- **Direct file downloads**: mp4, webm, mp3, m4a, aac, wav, ogg, flac files
- **HLS (.m3u8) merging**: In-browser segment concatenation with optional AES-128 decryption
- **DASH (.mpd) merging**: In-browser segment concatenation into MP4/TS files
- **Filtering**: Filter detected media by type, filename, or URL
- **Progress tracking**: Live progress bar during merge operations
- **Cross-platform**: Works on any site with media streams (subject to CORS and DRM limitations)

---

## Architecture

The extension follows a Manifest V3 architecture with a service worker background script and a popup UI.

### File Structure

```
stream-grabber-extension/
├── manifest.json          # MV3 manifest with permissions
├── background.js          # Network detection, media storage, download handling
├── popup.html             # Popup UI with filter, chips, sort controls
├── popup.js               # Popup logic, render, message handling
├── popup.css              # Styling with dark mode support
├── hls.js                 # HLS manifest parsing and segment merging
├── dash.js                # DASH manifest parsing and segment merging
├── icons/                 # Extension icons (16/48/128 px)
└── ui-preview-*.png       # Screenshots for store listing
```

### Background Script (`src/background.js`)

The background service worker (`src/background.js`) performs the following roles:

1. **Network interception**: Uses `chrome.webRequest.onHeadersReceived` to monitor all network requests
2. **Media detection**: The `shouldCapture()` function determines if a response is media by:
   - Checking URL extensions against `MEDIA_EXT_RE` regex (`mp4`, `webm`, `m3u8`, `mpd`, etc.)
   - Checking `Content-Type` header against `MEDIA_TYPE_RE` (`video/`, `audio/`)
   - Checking for HLS (`application/vnd.apple.mpegurl`, `application/x-mpegurl`)
   - Checking for DASH (`application/dash+xml`)
3. **Media storage**: Stores detected media per tab in a `Map` and syncs to `chrome.storage.session`
4. **Badge updates**: Shows a badge count on the extension icon indicating detected media count
5. **Message handling**: Receives messages from the popup for:
   - `get-media`: Retrieve detected media for current tab
   - `clear-media`: Clear detected media
   - `download`: Download a single file
   - `download-many`: Download multiple files
   - `merge-hls`: Trigger HLS in-browser merge
   - `merge-dash`: Trigger DASH in-browser merge

The background worker imports and uses `mergeHls` and `mergeDash` from the respective modules.

### Popup UI (`src/popup.html` / `src/popup.js`)

The popup provides the user interface:

- **Header**: Extension title, signal indicator badge, refresh/clear buttons
- **Toolbar**: Search filter, kind chips (All/Video/Audio/HLS/DASH), sort selector (Newest/Name/Size)
- **Progress area**: Live progress bar and text during merge operations
- **Media list**: Grid of detected media items with thumbnails, metadata, and action buttons
- **Footer**: Notes about HLS/DASH merging and DRM limitations

Key features of the popup:
- **Filtering**: Search by type, filename, or URL; filter by kind (Video/Audio/HLS/DASH)
- **Thumbnail generation**: Creates video/audio thumbnails using HTML5 Canvas
- **Variant selection**: For HLS master playlists, lets users select which variant/quality to merge
- **Copy/Download/Merge actions**: Per-item buttons for each detected media
- **Keyboard shortcuts**: R (refresh), X (clear), / (focus search), Esc (close)

### HLS Merging (`src/hls.js`)

The HLS merge module handles `.m3u8` playlists:

1. **Variant selection**: If the playlist is a master playlist, picks the highest-resolution variant
2. **Segment parsing**: Extracts segment URLs from the media playlist
3. **AES-128 decryption**: Supports decryption using WebCrypto when the playlist contains AES-128 encryption
4. **Segment fetching**: Downloads all segments
5. **Concatenation**: Joins segments byte-for-byte into a single MPEG-TS blob
6. **Saving**: Triggers Chrome Downloads API to save as `.ts` file

Key functions:
- `pickVariant()`: Parse master playlist, select best variant by height/bandwidth
- `parseSegments()`: Extract segment URLs and encryption info from media playlist
- `mergeHLS()`: Main entry point that orchestrates the full merge workflow

### DASH Merging (`src/dash.js`)

The DASH merge module handles `.mpd` manifests:

1. **MPD parsing**: Regex-based XML parser extracts AdaptationSets and Representations
2. **Representation selection**: `pickRepresentation()` chooses the best video representation (highest resolution, then bandwidth)
3. **Segment generation**: `generateSegments()` resolves segment URLs from:
   - Simple BaseURL single file
   - SegmentList with initialization segments
   - SegmentTemplate with time/number formatting
4. **Init segment fetch**: Downloads the fMP4/CMAF initialization segment
5. **Media segment download**: Fetches all media segments sequentially
6. **Packaging**: Concatenates init + media segments into a single Blob
7. **Saving**: Triggers Chrome Downloads API to save as `.mp4` or `.ts`

Key functions:
- `parseMpd()`: Parse MPD XML into structured adaptation sets
- `pickRepresentation()`: Select best representation from all adapt sets
- `generateSegments()`: Generate segment URL list from template/list
- `mergeDash()`: Main entry point that orchestrates the full merge workflow

---

## Features

### Detection & Filtering

The extension automatically detects media by monitoring network responses. Detected items include:

- **Direct media files**: Identified by URL extension or Content-Type header
- **HLS manifests**: `.m3u8` playlists with optional AES-128 encryption
- **DASH manifests**: `.mpd` XML manifests with AdaptationSets/Representations

Users can filter detected items by:
- **Kind**: All, Video, Audio, HLS, DASH
- **Query text**: Search in kind, filename, URL, or content-type
- **Live updates**: Filtering reacts to chip clicks and text input in real-time

### Actions Per Item

Each detected media item provides three actions:

| Action | Description |
|--------|-------------|
| **Copy URL** | Copies the media URL to clipboard |
| **Download** | Direct download via Chrome Downloads API (for direct files: mp4, webm, audio) |
| **Merge** | In-browser merge for HLS (.m3u8) or DASH (.mpd) manifests |

### HLS/DASH In-Browser Merging

**How it works**: Instead of relying on a backend server, the extension performs all merging locally in the browser background worker.

**HLS Merge Process**:
1. Fetch the `.m3u8` manifest
2. If it's a master playlist, select the highest-bandwidth/variant quality
3. Fetch the selected media playlist
4. Download all segments
5. Optionally decrypt AES-128 encrypted segments using WebCrypto
6. Concatenate segments byte-for-byte (MPEG-TS segments join at boundaries)
7. Save as `.ts` file

**DASH Merge Process**:
1. Fetch and parse the `.mpd` manifest
2. Select the best representation (highest resolution, then bandwidth)
3. Resolve segment URLs from SegmentTemplate or SegmentList
4. Download the fMP4/CMAF init segment
5. Download all media segments sequentially
6. Concatenate init + media segments byte-for-byte
7. Save as `.mp4` (video track only) or `.ts`

**Important notes**:
- DRM-protected streams (Widevine, PlayReady, FairPlay) cannot be downloaded
- Streams blocked by CORS or anti-hotlinking will report errors
- For DASH manifests with separate video+audio AdaptationSets, the merge saves only the video track; audio should be merged locally via FFmpeg
- HLS master playlists auto-select the highest-resolution variant

### Thumbnail Generation

For video and audio items, the popup generates thumbnails:
- **Video**: Draws video frames on a 192x108 canvas
- **Audio**: Shows an audio waveform icon
- Thumbnails are cached per URL for performance
- Loading state shown with a spinner during fetch

### Sorting & Organization

- **Newest**: By detection time (default)
- **Name**: Alphabetically by filename
- **Size**: By file size (largest first)

### Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `R` | Refresh media scan |
| `X` | Arm clear all (press again to confirm) |
| `/` | Focus search filter |
| `Esc` | Close popup |

---

## Supported Media Types

### Direct Downloadable Files

| Extension | Content-Type | Kind |
|-----------|-------------|------|
| `.mp4` | `video/mp4` | video |
| `.webm` | `video/webm` | video |
| `.m4v` | video variant | video |
| `.mov` | `video/quicktime` | video |
| `.mkv` | video variant | video |
| `.mp3` | `audio/mp3` | audio |
| `.m4a` | `audio/m4a` | audio |
| `.aac` | `audio/aac` | audio |
| `.wav` | `audio/wav` | audio |
| `.ogg` | `audio/ogg` | audio |
| `.flac` | `audio/flac` | audio |

### Manifest Types

| Format | Extension | Description |
|--------|-----------|-------------|
| **HLS** | `.m3u8` | Apple HTTP Live Streaming playlist |
| **DASH** | `.mpd` | Dynamic Adaptive Streaming over HTTP manifest |

---

## Installation

### Unpacked Mode (Development)

1. Open Chrome and navigate to `chrome://extensions`
2. Enable **Developer mode** (toggle in upper right)
3. Click **Load unpacked**
4. Select the `stream-grabber-extension` folder

The extension will appear with the name "Stream Grabber (Open Source)".

### Packed Mode (Production)

For production deployment, pack the extension using `chrome.exe --pack-extension=manifest.json` or use your preferred build pipeline.

---

## Usage

### Detecting Media

1. Navigate to any webpage with media content (videos, streams, etc.)
2. Click the Stream Grabber extension icon
3. The popup will open and automatically scan the current tab
4. Detected media items appear in the list with badges indicating type (Video/Audio/HLS/DASH)

### Downloading Direct Files

1. Click the **Download** button on any direct media item (mp4, webm, audio)
2. Chrome's default download location will be used
3. The download starts immediately

### Merging HLS (.m3u8)

1. Find an HLS item in the list (badge will show "HLS")
2. Click the **Merge** button
3. A progress bar shows the merge status:
   - Reading playlist
   - Fetching media playlist (if master)
   - Downloading segments
   - Decrypting (if AES-128)
   - Assembling and saving
4. The merged `.ts` file will be saved via Chrome Downloads

### Merging DASH (.mpd)

1. Find a DASH item in the list (badge will show "DASH")
2. Click the **Merge** button
3. A progress bar shows:
   - Fetching manifest
   - Parsing representations
   - Selecting best quality
   - Fetching init segment
   - Downloading media segments
   - Packaging and saving
4. The merged `.mp4` (or `.ts`) file will be saved

### Variant Selection (HLS Only)

For HLS master playlists containing multiple quality variants:
1. After clicking Merge, the popup detects all available variants
2. A dropdown appears letting you select which variant to merge
3. Variants are listed with resolution and bandwidth info
4. Selecting a different variant re-runs the merge with that quality

### Filtering

- Use the **Kind chips** (All, Video, Audio, HLS, DASH) to show/hide items by type
- Type in the **search bar** to filter by filename, URL, or content-type
- Clear the search with Esc or by deleting the text

### Clearing Detected Media

- Click the **Clear** button (X) in the header
- Or press `X` to arm, then press again to confirm
- This clears the media list for the current tab

---

## Technical Details

### Media Detection Logic (`shouldCapture`)

The `shouldCapture()` function in `background.js` determines capture by checking:

```javascript
// 1. URL extension match
MEDIA_EXT_RE.test(url) // e.g., .mp4, .webm, .m3u8, .mpd

// 2. Content-Type match
MEDIA_TYPE_RE.test(contentType) // video/ or audio/

// 3. HLS Content-Type
HLS_TYPE_RE.test(contentType) // application/vnd.apple.mpegurl

// 4. DASH Content-Type  
DASH_TYPE_RE.test(contentType) // application/dash+xml
```

### `guessKind()` Function

Maps a URL/content-type to a kind category:

- **hls**: Contains `.m3u8` or HLS Content-Type
- **dash**: Contains `.mpd` or DASH Content-Type
- **audio**: Audio extensions or audio Content-Type
- **video**: Video extensions or video Content-Type
- **media**: Fallback category

### Storage Model

- **Per-tab map**: `tabMedia` Map stores `tabId -> Map(url -> item)` in memory
- **Session storage**: Synced to `chrome.storage.session` as `tab:${tabId}`
- **On tab removal**: Both in-memory map and storage are cleaned up
- **On tab reload**: In-memory map cleared; storage data used to repopulate

### Message Passing

The extension uses `chrome.runtime.sendMessage` for communication between:

- **Popup ↔ Background**: `get-media`, `clear-media`, `download`, `download-many`, `merge-hls`, `merge-dash`
- **Background progress**: `merge-progress` messages update the popup progress bar

### CORS & DRM Considerations

- **CORS**: Media segments must have proper CORS headers; otherwise fetch will fail
- **DRM**: Widevine, PlayReady, and FairPlay encrypted streams cannot be downloaded
- **Anti-hotlinking**: Some sites block hotlinking; these will report clear errors
- **No backend**: All merging happens locally; no server involvement

---

## Development

### Adding New Features

1. **New media type detection**: Extend `MEDIA_EXT_RE` regex and `guessKind()` function in `background.js`
2. **New merge format**: Add a new module (e.g., `mp4.js`) and import/export in `background.js`
3. **Popup UI changes**: Modify `popup.html`, `popup.js`, and `popup.css` correspondingly

### Testing

- Load the extension unpacked as described above
- Visit pages with various media types to verify detection
- Test HLS merge with both encrypted and unencrypted playlists
- Test DASH merge with different manifest structures
- Verify filtering, sorting, and keyboard shortcuts work correctly

### Building

No build step is required—all files are plain JavaScript/HTML/CSS served unpacked. For production, consider:
- Minifying JS/CSS
- Adding source maps
- Creating a proper build pipeline (Vite, Webpack, etc.)

---

## Legal

**Use only on media you own or have rights to download.** This extension is an original implementation for personal use of publicly accessible media. It does not include YouTube-specific bypass logic and respects site terms/policies.

**Important limitations**:
- DRM-protected content (Widevine/PlayReady/FairPlay) cannot be downloaded
- Some sites restrict downloading via their terms of service
- CORS and anti-hotlinking may prevent segment fetching
- For DASH manifests with split audio/video, FFmpeg is recommended for full merging

This project is an original open-source implementation, not a copy of Video Download Helper or similar extensions.

---

## Related Projects

- **FFmpeg**: For local merging of DASH video+audio tracks: `ffmpeg -i "MANIFEST_URL" -c copy output.mp4`
- **Video Download Helper**: Original extension this project is inspired by (but independently implemented)
- **Stream Recorder**: Related category of browser-based media tools

---
*Documentation generated from codebase analysis. Last updated: 2026-12-04.*