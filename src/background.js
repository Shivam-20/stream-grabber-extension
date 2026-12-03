import { mergeHls } from "./hls.js";
import { mergeDash } from "./dash.js";

const MEDIA_EXT_RE = /\.(mp4|webm|m4v|mov|mkv|mp3|m4a|aac|wav|ogg|flac|m3u8|mpd)(\?|#|$)/i;
const MEDIA_TYPE_RE = /(video|audio)\//i;
const HLS_TYPE_RE = /(application\/vnd\.apple\.mpegurl|application\/x-mpegurl)/i;
const DASH_TYPE_RE = /(application\/dash\+xml)/i;

const tabMedia = new Map(); // tabId -> Map(url -> item)

function getTabMap(tabId) {
  if (!tabMedia.has(tabId)) tabMedia.set(tabId, new Map());
  return tabMedia.get(tabId);
}

function updateBadge(tabId) {
  const count = tabMedia.get(tabId)?.size || 0;
  const text = count > 0 ? (count > 99 ? "99+" : String(count)) : "";
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#1f6a4a" }).catch(() => {});
}

function guessKind(url, contentType = "") {
  const lower = url.toLowerCase();
  const ct = (contentType || "").toLowerCase();
  if (lower.includes(".m3u8") || HLS_TYPE_RE.test(ct)) return "hls";
  if (lower.includes(".mpd") || DASH_TYPE_RE.test(ct)) return "dash";
  if (lower.includes(".mp3") || lower.includes(".m4a") || lower.includes(".aac") || lower.includes(".wav") || lower.includes(".ogg") || lower.includes(".flac") || ct.startsWith("audio/")) return "audio";
  if (lower.includes(".mp4") || lower.includes(".webm") || lower.includes(".m4v") || lower.includes(".mov") || lower.includes(".mkv") || ct.startsWith("video/")) return "video";
  return "media";
}

function shouldCapture(details) {
  const url = details.url || "";
  if (!/^https?:/i.test(url)) return false;
  const headers = details.responseHeaders || [];
  const ctHeader = headers.find((h) => h.name.toLowerCase() === "content-type");
  const contentType = ctHeader ? ctHeader.value : "";
  if (MEDIA_EXT_RE.test(url)) return true;
  if (MEDIA_TYPE_RE.test(contentType)) return true;
  if (HLS_TYPE_RE.test(contentType) || DASH_TYPE_RE.test(contentType)) return true;
  return false;
}

function addMedia(details) {
  const tabId = details.tabId;
  if (tabId == null || tabId < 0) return;
  const url = details.url;
  const headers = details.responseHeaders || [];
  const ctHeader = headers.find((h) => h.name.toLowerCase() === "content-type");
  const contentType = ctHeader ? ctHeader.value : "";
  const lenHeader = headers.find((h) => h.name.toLowerCase() === "content-length");
  const size = lenHeader ? Number(lenHeader.value) || null : null;
  const map = getTabMap(tabId);
  const existing = map.get(url);
  const item = {
    url,
    kind: guessKind(url, contentType),
    contentType,
    size,
    seenAt: Date.now(),
    filename: url.split("/").pop()?.split("?")[0] || "download"
  };
  if (!existing) {
    map.set(url, item);
    if (map.size > 200) {
      const oldest = [...map.entries()].sort((a, b) => a[1].seenAt - b[1].seenAt)[0];
      if (oldest) map.delete(oldest[0]);
    }
  } else {
    map.set(url, { ...existing, ...item, seenAt: existing.seenAt });
  }
  chrome.storage.session.set({ [`tab:${tabId}`]: [...map.values()] }).catch(() => {});
  updateBadge(tabId);
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    try {
      if (shouldCapture(details)) addMedia(details);
    } catch (_) {}
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.tabs.onRemoved.addListener((tabId) => {
  tabMedia.delete(tabId);
  chrome.storage.session.remove(`tab:${tabId}`).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading" && changeInfo.url) {
    tabMedia.delete(tabId);
    chrome.storage.session.remove(`tab:${tabId}`).catch(() => {});
    updateBadge(tabId);
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => updateBadge(tabId));

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === "get-media") {
      const tabId = msg.tabId;
      const map = getTabMap(tabId);
      const fromSession = await chrome.storage.session.get(`tab:${tabId}`).catch(() => ({}));
      const items = map.size ? [...map.values()] : (fromSession[`tab:${tabId}`] || []);
      sendResponse({ ok: true, items });
      return;
    }
    if (msg?.type === "clear-media") {
      const tabId = msg.tabId;
      tabMedia.delete(tabId);
      await chrome.storage.session.remove(`tab:${tabId}`).catch(() => {});
      updateBadge(tabId);
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === "download") {
      const { url, filename } = msg;
      const id = await chrome.downloads.download({ url, filename: filename || undefined, saveAs: true });
      sendResponse({ ok: true, id });
      return;
    }
    if (msg?.type === "download-many") {
      const files = Array.isArray(msg.files) ? msg.files : [];
      const ids = [];
      for (const file of files) {
        try {
          const id = await chrome.downloads.download({
            url: file.url,
            filename: file.filename || undefined,
            saveAs: false
          });
          ids.push(id);
        } catch (_) {}
      }
      sendResponse({ ok: ids.length > 0, ids });
      return;
    }
    if (msg?.type === "merge-hls") {
      const jobId = msg.jobId || `job:${Date.now()}`;
      const post = (progress, message, segments) => {
        chrome.runtime.sendMessage({ type: "merge-progress", jobId, progress, message, segments }).catch(() => {});
      };
      try {
        const result = await mergeHls(msg.url, msg.filename, post);
        sendResponse({ ok: true, ...result });
      } catch (err) {
        post(0, `Failed: ${err?.message || err}`);
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
      return;
    }
    if (msg?.type === "merge-dash") {
      const jobId = msg.jobId || `job:${Date.now()}`;
      const post = (progress, message, segments) => {
        chrome.runtime.sendMessage({ type: "merge-progress", jobId, progress, message, segments }).catch(() => {});
      };
      try {
        const result = await mergeDash(msg.url, msg.filename, post);
        sendResponse({ ok: true, ...result });
      } catch (err) {
        post(0, `Failed: ${err?.message || err}`);
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
      return;
    }
    sendResponse({ ok: false, error: "Unknown message" });
  })().catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});
