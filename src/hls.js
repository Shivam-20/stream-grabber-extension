// HLS (.m3u8) merge: fetch a media playlist, download its segments, and
// concatenate them into a single MPEG-TS blob. MPEG-TS segments are designed
// to be concatenated byte-for-byte, so no remuxing is required for .ts output.
// This runs in the extension background worker; no backend servers are used.

function resolveUrl(ref, base) {
  try { return new URL(ref, base).href; } catch (_) { return ref; }
}

function parseAttrib(line) {
  const out = {};
  for (const part of line.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim().replace(/^"|"$/g, "");
  }
  return out;
}

function parseHexIv(iv) {
  if (!iv) return null;
  const hex = iv.startsWith("0x") || iv.startsWith("0X") ? iv.slice(2) : iv;
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length > 32) return null;
  const bytes = new Uint8Array(16);
  const normalized = hex.padStart(32, "0");
  for (let i = 0; i < 16; i++) bytes[i] = parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function ivFromSequence(seq) {
  const iv = new Uint8Array(16);
  let n = BigInt(seq);
  for (let i = 15; i >= 0; i--) {
    iv[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return iv;
}

// Parse a master playlist and return the best media playlist URL.
export async function pickVariant(masterUrl, text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const streams = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrib = parseAttrib(lines[i].slice("#EXT-X-STREAM-INF:".length));
    const urlLine = lines[i + 1];
    if (!urlLine || urlLine.startsWith("#")) continue;
    const height = Number(attrib.RESOLUTION?.match(/(\d+)x/i)?.[1] || 0);
    const bandwidth = Number(attrib.BANDWIDTH || 0);
    streams.push({ url: resolveUrl(urlLine, masterUrl), height, bandwidth });
  }
  if (!streams.length) return { url: masterUrl, isMaster: false, variants: [] };
  streams.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  return { url: streams[0].url, isMaster: true, variants: streams };
}

// Return the absolute segment URLs from a media playlist.
export function parseSegments(mediaUrl, text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const segments = [];
  let encryption = null;
  let mediaSequence = 0;
  let segmentIndex = 0;

  for (const line of lines) {
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const seq = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length).trim());
      if (Number.isFinite(seq) && seq >= 0) mediaSequence = seq;
      continue;
    }
    if (line.startsWith("#EXT-X-KEY:")) {
      const a = parseAttrib(line.slice("#EXT-X-KEY:".length));
      encryption = a.METHOD && a.METHOD !== "NONE"
        ? { method: a.METHOD, uri: a.URI ? resolveUrl(a.URI, mediaUrl) : null, iv: parseHexIv(a.IV) }
        : null;
      continue;
    }
    if (line && !line.startsWith("#")) {
      const seq = mediaSequence + segmentIndex;
      segments.push({ url: resolveUrl(line, mediaUrl), iv: encryption?.iv || ivFromSequence(seq) });
      segmentIndex++;
    }
  }
  return { segments, encryption };
}

async function fetchText(url) {
  const res = await fetch(url, { credentials: "omit", cache: "no-store" });
  if (!res.ok) throw new Error(`Manifest fetch failed (HTTP ${res.status})`);
  return res.text();
}

async function fetchBytes(url) {
  const res = await fetch(url, { credentials: "omit", cache: "no-store" });
  if (!res.ok) throw new Error(`Segment fetch failed (HTTP ${res.status})`);
  return res.arrayBuffer();
}

// Decrypt AES-128-CBS segments. Uses WebCrypto; supports PKCS7 padding.
async function decryptSegments(segments, keyUri) {
  const keyBytes = new Uint8Array(await fetchBytes(keyUri));
  if (keyBytes.length !== 16) throw new Error("Invalid AES key length");
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"]);
  const out = [];
  for (const { buffer, iv } of segments) {
    const ivBytes = iv || new Uint8Array(16);
    const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv: ivBytes }, key, buffer);
    out.push(plain);
  }
  return out;
}

// Merge a playlist URL into a single Blob and trigger a download.
// onProgress(percent, message) reports status to the popup.
export async function mergeHls(manifestUrl, filename, onProgress = () => {}) {
  onProgress(2, "Reading playlist…");
  let text = await fetchText(manifestUrl);
  let { url: mediaUrl, isMaster } = await pickVariant(manifestUrl, text);
  if (isMaster) {
    onProgress(5, "Fetching media playlist…");
    text = await fetchText(mediaUrl);
  }
  const { segments, encryption } = parseSegments(mediaUrl, text);
  if (!segments.length) throw new Error("No segments found in playlist");
  if (encryption && encryption.method !== "AES-128") throw new Error(`Unsupported encryption: ${encryption.method}`);

  onProgress(8, `Downloading ${segments.length} segments…`);
  const buffers = [];
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const buffer = await fetchBytes(segment.url);
    buffers.push({ buffer, iv: segment.iv });
    onProgress(
      8 + Math.round(((i + 1) / segments.length) * 82),
      `Segment ${i + 1}/${segments.length}`,
      { total: segments.length, current: i + 1 }
    );
  }

  let parts = buffers.map((b) => b.buffer);
  if (encryption?.method === "AES-128" && encryption.uri) {
    onProgress(92, "Decrypting…");
    parts = await decryptSegments(buffers, encryption.uri);
  }

  onProgress(96, "Assembling file…");
  const total = parts.reduce((n, b) => n + b.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(new Uint8Array(part), offset);
    offset += part.byteLength;
  }
  const blob = new Blob([merged], { type: "video/mp2t" });
  onProgress(99, "Saving…");

  const safe = (filename || "merged").replace(/\.m3u8(\?.*)?$/i, "").replace(/[^a-zA-Z0-9._-]/g, "_") || "merged";
  const outName = safe.endsWith(".ts") ? safe : `${safe}.ts`;
  const url = URL.createObjectURL(blob);
  try {
    const id = await chrome.downloads.download({ url, filename: outName, saveAs: false, conflictAction: "uniquify" });
    onProgress(100, "Done");
    return { ok: true, id, name: outName };
  } finally {
    // Give the download a moment to start before revoking the object URL.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}
