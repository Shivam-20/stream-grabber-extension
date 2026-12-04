function $(id) { return document.getElementById(id); }

let allItems = [];
const thumbCache = new Map();
const selectedVariants = new Map();
let refreshInterval = null;
let isScanning = false;
let progressSegments = 0;
let progressActiveSegment = 0;
const activeMergeJobs = new Set();
let currentKind = "all";
let currentSort = "newest";
let initialized = false;
let clearArmed = false;
let clearTimer = null;

function metaMarkup(item) {
  const kind = (item.kind || "media").toLowerCase();
  const meta = [
    { text: kind.toUpperCase(), cls: `kind ${kind}` },
    item.size ? { text: fmtBytes(item.size), cls: "size" } : null,
    item.contentType ? { text: item.contentType.split(";")[0], cls: "type" } : null
  ].filter(Boolean);
  return meta.map((m) => `<span class="badge ${esc(m.cls)}">${esc(m.text)}</span>`).join("");
}

function fmtBytes(n) {
  if (!n || !Number.isFinite(n)) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function getCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function displayName(item) {
  const raw = item.filename || "";
  return raw.split("?")[0] || "Detected media";
}

function itemMatchesQuery(item) {
  const q = ($("filter")?.value || "").trim().toLowerCase();
  if (!q) return true;
  const hay = [item.kind, item.filename, item.url, item.contentType]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return hay.includes(q);
}

function itemMatchesKind(item) {
  if (currentKind === "all") return true;
  return (item.kind || "media").toLowerCase() === currentKind;
}

function getFilteredItems() {
  return allItems.filter((item) => itemMatchesQuery(item) && itemMatchesKind(item));
}

function sortItems(items) {
  const arr = [...items];
  if (currentSort === "name") {
    arr.sort((a, b) => displayName(a).localeCompare(displayName(b)));
  } else if (currentSort === "size") {
    arr.sort((a, b) => (b.size || 0) - (a.size || 0));
  } else {
    arr.sort((a, b) => b.seenAt - a.seenAt);
  }
  return arr;
}

function groupKey(item) {
  if ((item.kind || "").toLowerCase() !== "video") return null;
  return displayName(item).replace(/_\d{3,4}p\b/i, "").replace(/[-_]?\d{3,4}p\b/i, "").toLowerCase() || null;
}

function labelFor(item) {
  const parts = [];
  if (/\d{3,4}p/i.test(displayName(item))) parts.push(displayName(item).match(/\d{3,4}p/i)[0]);
  if (item.size) parts.push(fmtBytes(item.size));
  return parts.join(" · ") || displayName(item);
}

function canThumbnail(item) {
  const kind = (item.kind || "").toLowerCase();
  return kind === "video" || kind === "audio";
}

function ensureThumbnail(item) {
  if (!canThumbnail(item) || thumbCache.has(item.url)) return;
  thumbCache.set(item.url, { status: "loading" });
  const media = document.createElement(item.kind === "audio" ? "audio" : "video");
  media.preload = "metadata";
  media.muted = true;
  media.playsInline = true;
  media.crossOrigin = "anonymous";
  const cleanup = () => { media.removeAttribute("src"); media.load(); };
  const fail = () => { thumbCache.set(item.url, { status: "error" }); cleanup(); render(); };
  const timer = setTimeout(fail, 5000);
  media.addEventListener("loadeddata", () => {
    try {
      if (item.kind === "audio") { clearTimeout(timer); fail(); return; }
      const w = 192, h = 108;
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext("2d");
      const vw = media.videoWidth || 16, vh = media.videoHeight || 9;
      const scale = Math.max(w / vw, h / vh);
      const dw = vw * scale, dh = vh * scale;
      ctx.fillStyle = "#0a0e14";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(media, (w - dw) / 2, (h - dh) / 2, dw, dh);
      const data = canvas.toDataURL("image/jpeg", 0.75);
      clearTimeout(timer);
      thumbCache.set(item.url, { status: "ready", data });
      cleanup();
      render();
    } catch (_) { clearTimeout(timer); fail(); }
  }, { once: true });
  media.addEventListener("error", () => { clearTimeout(timer); fail(); }, { once: true });
  try { media.currentTime = 0.1; } catch (_) {}
  media.src = item.url;
}

function thumbMarkup(item) {
  const kind = (item.kind || "media").toLowerCase();
  if (kind !== "video" && kind !== "audio") {
    const icons = {
      hls: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 12h4M14 12h4"/><path d="M10 8v8"/></svg>',
      dash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 12h12"/></svg>',
      media: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="10"/><path d="M10 15l5-3-5-3z"/></svg>'
    };
    return `<div class="thumb thumb-fallback" aria-hidden="true"><span>${icons[kind] || icons.media}</span></div>`;
  }
  const cached = thumbCache.get(item.url);
  if (cached?.status === "ready" && cached.data) {
    return `<div class="thumb"><img src="${cached.data}" alt="" loading="lazy"></div>`;
  }
  ensureThumbnail(item);
  return `<div class="thumb thumb-fallback"><div class="thumb-loading" aria-hidden="true"></div><span>${kind === "audio" ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>' : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="2" width="20" height="20" rx="2.18"/><path d="M10 15l5-3-5-3z"/></svg>'}</span></div>`;
}

function actionLabelFor(item) {
  const kind = (item.kind || "").toLowerCase();
  return (kind === "hls" || kind === "dash") ? "Merge" : "Download";
}

function buildItemHtml(item) {
  const actionLabel = actionLabelFor(item);
  const copyBtn = `<button class="btn ghost small" data-copy="${esc(item.url)}" aria-label="Copy URL" title="Copy URL"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> Copy</button>`;
  const actionBtn = `<button class="btn primary small" data-url="${esc(item.url)}" data-filename="${esc(item.filename || "")}" data-kind="${esc(item.kind || "")}" aria-label="${actionLabel} ${esc(displayName(item))}">${actionLabel}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg></button>`;
  const hasVariants = groupKey(item) !== null;
  let dropdown = "";
  if (hasVariants) {
    const key = groupKey(item);
    const group = allItems.filter((g) => groupKey(g) === key);
    if (group.length > 1) {
      const selectedUrl = selectedVariants.get(key);
      const itemSel = (selectedUrl && group.find((g) => g.url === selectedUrl)) || group[0];
      dropdown = `<label class="variant"><span>${group.length} versions</span>
        <select data-group="${esc(key)}" aria-label="Choose version">
          ${group.map((g) => `<option value="${esc(g.url)}" data-filename="${esc(g.filename || "")}" data-kind="${esc(g.kind || "")}"${g.url === itemSel.url ? " selected" : ""}>${esc(labelFor(g))}</option>`).join("")}
        </select>
      </label>`;
    }
  }
  return `
    ${thumbMarkup(item)}
    <div class="item-main">
      <div class="item-top">
        <div class="meta">${metaMarkup(item)}</div>
        <div class="btns">${copyBtn} ${actionBtn}</div>
      </div>
      ${dropdown}
      <div class="name">${esc(displayName(item))}</div>
    </div>`;
}

function render() {
  const list = $("list");
  list.innerHTML = "";
  for (const item of sortItems(allItems)) {
    const li = document.createElement("li");
    li.className = "item";
    li.dataset.url = item.url;
    li.innerHTML = buildItemHtml(item);
    list.appendChild(li);
  }
  applyFilter();
  updateStatus();
}

function updateStatus() {
  const status = $("status");
  if (!status) return;
  const visible = getFilteredItems();
  if (!allItems.length) {
    status.innerHTML = '<span class="status-dot" aria-hidden="true"></span><span>No media detected on this tab yet. Play media or reload the page.</span>';
    status.classList.add("empty");
    return;
  }
  status.classList.remove("empty");
  if (!visible.length) {
    status.innerHTML = `<span class="status-dot" aria-hidden="true"></span><span>No matches for current filters. ${allItems.length} detected total.</span>`;
    return;
  }
  const countLabel = `${visible.length} item${visible.length === 1 ? "" : "s"}`;
  status.innerHTML = `<span class="status-dot" aria-hidden="true"></span><span>${countLabel} detected</span>`;
}

function applyFilter() {
  const list = $("list");
  const visible = getFilteredItems();
  const visibleUrls = new Set(visible.map((i) => i.url));
  for (const li of list.querySelectorAll("li.item")) {
    const url = li.dataset.url;
    if (visibleUrls.has(url)) {
      li.classList.remove("hidden");
    } else {
      li.classList.add("hidden");
    }
  }
  updateStatus();
}

async function refresh() {
  if (isScanning) return;
  isScanning = true;
  const refreshBtn = $("refresh-btn");
  if (refreshBtn) refreshBtn.classList.add("scanning");

  const tab = await getCurrentTab();
  if (!tab?.id) {
    isScanning = false;
    if (refreshBtn) refreshBtn.classList.remove("scanning");
    return;
  }

  const res = await chrome.runtime.sendMessage({ type: "get-media", tabId: tab.id }).catch(() => null);
  const items = res?.items || [];
  if (!initialized || JSON.stringify(items) !== JSON.stringify(allItems)) {
    allItems = items;
    render();
    initialized = true;
  }

  isScanning = false;
  if (refreshBtn) refreshBtn.classList.remove("scanning");
}

function resetProgress() {
  progressSegments = 0;
  progressActiveSegment = 0;
  const box = $("progress");
  const bar = $("progress-bar");
  const text = $("progress-text");
  const segments = $("progress-segments");
  if (bar) bar.style.width = "0%";
  if (text) text.textContent = "";
  if (segments) segments.innerHTML = "";
  if (box) box.hidden = true;
}

function showProgress(percent, message, segmentInfo = null) {
  const box = $("progress");
  const bar = $("progress-bar");
  const text = $("progress-text");
  const segments = $("progress-segments");
  if (!box || !bar || !text) return;
  box.hidden = false;
  bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  text.textContent = message || "";

  if (segmentInfo && segments) {
    const total = Math.max(0, Number(segmentInfo.total) || 0);
    const current = Math.max(0, Number(segmentInfo.current) || 0);
    if (total !== progressSegments) {
      progressSegments = total;
      progressActiveSegment = current;
      segments.innerHTML = "";
      for (let i = 0; i < total; i++) {
        const seg = document.createElement("div");
        seg.className = "progress-segment" + (i < current ? " active" : "");
        segments.appendChild(seg);
      }
    } else if (current !== progressActiveSegment) {
      progressActiveSegment = current;
      [...segments.children].forEach((seg, i) => {
        seg.classList.toggle("active", i < current);
      });
    }
  } else if (segments && progressSegments) {
    progressSegments = 0;
    progressActiveSegment = 0;
    segments.innerHTML = "";
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "merge-progress") {
    if (activeMergeJobs.size && !activeMergeJobs.has(msg.jobId)) return;
    showProgress(msg.progress, msg.message, msg.segments ? { total: msg.segments.total, current: msg.segments.current } : null);
  }
});

async function copyText(text, btn) {
  let ok = false;
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard API unavailable");
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch (_) {
    ok = false;
  }
  if (!btn) return ok;
  const old = btn.innerHTML;
  if (ok) {
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Copied';
    btn.classList.add("copied");
  } else {
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg> Failed';
    btn.classList.add("failed");
  }
  setTimeout(() => {
    btn.innerHTML = old;
    btn.classList.remove("copied");
    btn.classList.remove("failed");
  }, 1500);
  if (ok) showToast("Copied to clipboard", "success");
  else showToast("Copy failed", "error");
  return ok;
}

function setButtonLoading(btn, loading) {
  if (loading) {
    btn.classList.add("loading");
    btn.disabled = true;
  } else {
    btn.classList.remove("loading");
    btn.disabled = false;
  }
}

function showToast(message, type = "success") {
  const existing = document.querySelector(".toast");
  if (existing) existing.remove();

  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.innerHTML = `
    <svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
      ${type === "success"
        ? '<polyline points="20 6 9 17 4 12"/>'
        : '<circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>'}
    </svg>
    <span>${esc(message)}</span>
  `;
  document.body.appendChild(toast);

  setTimeout(() => {
    toast.style.animation = "slideUp 200ms cubic-bezier(0.4, 0, 1, 1) reverse forwards";
    setTimeout(() => toast.remove(), 200);
  }, 4000);
}

document.addEventListener("change", (e) => {
  const select = e.target.closest("select[data-group]");
  if (!select) return;
  const option = select.selectedOptions[0];
  const card = select.closest(".item");
  const dl = card?.querySelector("button[data-url]");
  const cp = card?.querySelector("button[data-copy]");
  const nameEl = card?.querySelector(".name");
  const metaEl = card?.querySelector(".meta");
  if (!dl || !option) return;
  dl.dataset.url = option.value;
  dl.dataset.filename = option.dataset.filename || "";
  dl.dataset.kind = option.dataset.kind || "";
  if (cp) cp.dataset.copy = option.value;
  if (select.dataset.group) selectedVariants.set(select.dataset.group, option.value);
  const item = allItems.find((i) => i.url === option.value);
  if (item) {
    if (nameEl) nameEl.textContent = displayName(item);
    if (metaEl) metaEl.innerHTML = metaMarkup(item);
    const thumb = card.querySelector(".thumb");
    if (thumb) {
      const cached = thumbCache.get(item.url);
      if (cached?.status === "ready" && cached.data) {
        thumb.classList.remove("thumb-fallback");
        thumb.innerHTML = `<img src="${cached.data}" alt="" loading="lazy">`;
      } else {
        const kind = (item.kind || "media").toLowerCase();
        thumb.classList.add("thumb-fallback");
        thumb.innerHTML = `<span>${kind === "audio"
          ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>'
          : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="2" width="20" height="20" rx="2.18"/><path d="M10 15l5-3-5-3z"/></svg>'}</span>`;
      }
    }
  }
});

document.addEventListener("click", async (e) => {
  const copyBtn = e.target.closest("button[data-copy]");
  if (copyBtn) {
    await copyText(copyBtn.dataset.copy, copyBtn);
    return;
  }
  const btn = e.target.closest("button[data-url]");
  if (!btn) return;
  const { url, filename, kind } = btn.dataset;
  setButtonLoading(btn, true);
  const old = btn.innerHTML;
  if (kind === "hls" || kind === "dash") {
    const isDash = kind === "dash";
    btn.innerHTML = `<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg> Merging…`;
    resetProgress();
    showProgress(1, `Starting ${isDash ? "DASH" : "HLS"} merge…`);
    const jobId = `job:${Date.now()}`;
    activeMergeJobs.add(jobId);
    const res = await chrome.runtime.sendMessage({
      type: isDash ? "merge-dash" : "merge-hls",
      url,
      filename,
      jobId
    }).catch((err) => ({ ok: false, error: String(err?.message || err) }));
    if (!res?.ok) {
      showProgress(0, res?.error || "Merge failed");
    activeMergeJobs.delete(jobId);
      const bar = $("progress-bar");
      if (bar) bar.style.background = "var(--danger)";
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg> Failed';
      showToast(res?.error || "Merge failed", "error");
    } else {
      const msg = res.separateAudio ? `Saved ${res.name} (video track; split audio needs FFmpeg copy)` : `Saved ${res.name}`;
      showProgress(100, msg);
    activeMergeJobs.delete(jobId);
      btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> ${res.name?.endsWith(".mp4") ? "Saved .mp4" : (isDash ? "Saved .mp4" : "Saved .ts")}`;
      showToast(msg, "success");
    }
  } else {
    btn.innerHTML = '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg> Starting…';
    const res = await chrome.runtime.sendMessage({ type: "download", url, filename }).catch((err) => ({ ok: false, error: String(err) }));
    if (!res?.ok) {
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg> Failed';
      showToast(res?.error || "Download failed", "error");
    } else {
      btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Started`;
      showToast("Download started", "success");
    }
  }
  setTimeout(() => {
    setButtonLoading(btn, false);
    btn.innerHTML = old;
    btn.classList.remove("copied");
    activeMergeJobs.delete(jobId);
    resetProgress();
  }, 2500);
});

// Keyboard shortcuts
document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
  switch (e.key.toLowerCase()) {
    case "r":
      e.preventDefault();
      refresh();
      break;
    case "x":
      e.preventDefault();
      armClear();
      break;
    case "/":
      e.preventDefault();
      $("filter")?.focus();
      break;
    case "escape":
      window.close();
      break;
  }
});

function armClear() {
  if (clearArmed) {
    clearArmed = false;
    clearAll();
    return;
  }
  clearArmed = true;
  const btn = $("clear-btn");
  if (btn) btn.classList.add("clear-confirm");
  clearTimer = setTimeout(() => {
    clearArmed = false;
    const btn = $("clear-btn");
    if (btn) btn.classList.remove("clear-confirm");
  }, 2500);
}

async function clearAll() {
  const tab = await getCurrentTab();
  if (!tab?.id) return;
  await chrome.runtime.sendMessage({ type: "clear-media", tabId: tab.id }).catch(() => {});
  allItems = [];
  render();
  showToast("Cleared all detected media", "success");
}

$("refresh-btn")?.addEventListener("click", refresh);
$("clear-btn")?.addEventListener("click", armClear);

// Filter chips
document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll(".chip").forEach((c) => c.setAttribute("aria-pressed", String(c === chip)));
    currentKind = chip.dataset.kind;
    applyFilter();
  });
});

// Sort select
$("sort")?.addEventListener("change", (e) => {
  currentSort = e.target.value;
  render();
});

$("filter")?.addEventListener("input", applyFilter);

// Initial load
refresh();
refreshInterval = setInterval(refresh, 1500);

// Cleanup on unload
window.addEventListener("unload", () => {
  if (refreshInterval) clearInterval(refreshInterval);
});
