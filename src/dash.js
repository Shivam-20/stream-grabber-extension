// DASH (.mpd) in-browser merge: parse the MPD XML manifest, pick the best
// representation (highest resolution and bitrate), fetch the fMP4/CMAF init
// segment and media segments, concatenate them byte-for-byte in order, and
// save as a playable .mp4 (or .ts) file via Chrome Downloads.
// Runs in the extension background worker; zero backend required.

function resolveUrl(ref, base) {
  try { return new URL(ref, base).href; } catch (_) { return ref; }
}

function parseAttributes(tagStr) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m;
  while ((m = re.exec(tagStr)) !== null) {
    attrs[m[1]] = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]);
  }
  return attrs;
}

// Parse ISO 8601 duration string (e.g., PT10S, PT1M30S, PT1H2M3S) into seconds.
function parseDuration(ptStr) {
  if (!ptStr || typeof ptStr !== "string") return 0;
  const match = ptStr.match(/PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?/i);
  if (!match) return 0;
  const hours = parseFloat(match[1] || 0);
  const minutes = parseFloat(match[2] || 0);
  const seconds = parseFloat(match[3] || 0);
  return hours * 3600 + minutes * 60 + seconds;
}

// Light-weight, service-worker compatible MPD parser (pure regex/scanner).
export function parseMpd(mpdUrl, xmlText) {
  const durationMatch = xmlText.match(/mediaPresentationDuration\s*=\s*["']([^"']+)["']/i);
  const totalDurationSec = durationMatch ? parseDuration(durationMatch[1]) : 0;

  // Extract AdaptationSets
  const adaptSets = [];
  const adaptRegex = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  let aMatch;
  while ((aMatch = adaptRegex.exec(xmlText)) !== null) {
    const aAttrs = parseAttributes(aMatch[1]);
    const aBody = aMatch[2];

    // Find any AdaptationSet-level SegmentTemplate or BaseURL
    const aBaseUrlMatch = aBody.match(/<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i);
    const aBaseUrl = aBaseUrlMatch ? aBaseUrlMatch[1].trim() : "";
    const aTemplateMatch = aBody.match(/<SegmentTemplate\b([^>]*)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/i);
    const aTemplateAttrs = aTemplateMatch ? parseAttributes(aTemplateMatch[1]) : null;
    const aTimeline = aTemplateMatch?.[2] || "";

    const repRegex = /<Representation\b([^>]*)(?:\/>|>([\s\S]*?)<\/Representation>)/gi;
    let rMatch;
    const representations = [];
    while ((rMatch = repRegex.exec(aBody)) !== null) {
      const rAttrs = parseAttributes(rMatch[1]);
      const rBody = rMatch[2] || "";

      // Check representation-level BaseURL or SegmentTemplate
      const rBaseUrlMatch = rBody.match(/<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i);
      const rBaseUrl = rBaseUrlMatch ? rBaseUrlMatch[1].trim() : (aBaseUrl || "");

      const rTemplateMatch = rBody.match(/<SegmentTemplate\b([^>]*)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/i);
      const templateAttrs = rTemplateMatch ? parseAttributes(rTemplateMatch[1]) : (aTemplateAttrs || {});
      const timelineStr = rTemplateMatch?.[2] || aTimeline;

      // Check SegmentList
      const segmentListMatch = rBody.match(/<SegmentList\b[^>]*>([\s\S]*?)<\/SegmentList>/i);
      let segmentList = null;
      if (segmentListMatch) {
        const sBody = segmentListMatch[1];
        const initMatch = sBody.match(/<Initialization\b([^>]*)\/?>/i);
        const initUrl = initMatch ? parseAttributes(initMatch[1]).sourceURL : null;
        const segUrls = [];
        const segUrlRegex = /<SegmentURL\b([^>]*)\/?>/gi;
        let sMatch;
        while ((sMatch = segUrlRegex.exec(sBody)) !== null) {
          const segAttrs = parseAttributes(sMatch[1]);
          if (segAttrs.media) segUrls.push(segAttrs.media);
        }
        segmentList = { initUrl, segUrls };
      }

      const mime = rAttrs.mimeType || aAttrs.mimeType || aAttrs.contentType || "";
      const width = parseInt(rAttrs.width || aAttrs.width || "0", 10);
      const height = parseInt(rAttrs.height || aAttrs.height || "0", 10);
      const bandwidth = parseInt(rAttrs.bandwidth || "0", 10);

      representations.push({
        id: rAttrs.id || String(representations.length + 1),
        mime,
        width,
        height,
        bandwidth,
        baseUrl: rBaseUrl,
        templateAttrs,
        timelineStr,
        segmentList
      });
    }

    if (representations.length) {
      adaptSets.push({
        mime: aAttrs.mimeType || aAttrs.contentType || "",
        representations
      });
    }
  }

  // Fallback if no explicit AdaptationSet tags (flat representations)
  if (!adaptSets.length) {
    const flatBaseUrl = xmlText.match(/<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i)?.[1]?.trim() || "";
    if (flatBaseUrl) {
      adaptSets.push({
        mime: "video/mp4",
        representations: [{ id: "1", mime: "video/mp4", width: 0, height: 0, bandwidth: 0, baseUrl: flatBaseUrl }]
      });
    }
  }

  return { totalDurationSec, adaptSets };
}

// Pick the best video representation (or audio representation if video is absent).
export function pickRepresentation(adaptSets) {
  const allReps = [];
  for (const set of adaptSets) {
    for (const rep of set.representations) {
      const isVideo = (rep.mime || set.mime || "").toLowerCase().includes("video") || rep.width > 0 || rep.height > 0;
      allReps.push({ ...rep, isVideo });
    }
  }

  if (!allReps.length) throw new Error("No media representations found in MPD manifest");

  const videoReps = allReps.filter((r) => r.isVideo);
  const candidates = videoReps.length ? videoReps : allReps;

  candidates.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  const hasAudioTrack = allReps.some((r) => !r.isVideo);
  return { ...candidates[0], hasAudioTrack: Boolean(videoReps.length && hasAudioTrack) };
}

function fillTemplate(templateStr, repId, number, time) {
  let url = templateStr;
  url = url.replace(/\$RepresentationID\$/g, repId);
  if (number !== undefined) {
    url = url.replace(/\$Number%0(\d+)d\$/g, (_, width) => String(number).padStart(parseInt(width, 10), "0"));
    url = url.replace(/\$Number\$/g, String(number));
  }
  if (time !== undefined) {
    url = url.replace(/\$Time\$/g, String(time));
  }
  return url;
}

// Generate the list of segment URLs (init + media chunks) for the chosen representation.
export function generateSegments(mpdUrl, rep, totalDurationSec = 0) {
  const segments = [];
  let initUrl = null;

  // Case 1: Simple BaseURL single file
  if (rep.baseUrl && !rep.templateAttrs?.media && !rep.segmentList) {
    return {
      initUrl: null,
      segments: [resolveUrl(rep.baseUrl, mpdUrl)],
      isSingleFile: true
    };
  }

  // Case 2: SegmentList
  if (rep.segmentList) {
    if (rep.segmentList.initUrl) {
      initUrl = resolveUrl(rep.segmentList.initUrl, mpdUrl);
    }
    for (const seg of rep.segmentList.segUrls) {
      segments.push(resolveUrl(seg, mpdUrl));
    }
    return { initUrl, segments, isSingleFile: false };
  }

  // Case 3: SegmentTemplate
  const tmpl = rep.templateAttrs;
  if (tmpl && tmpl.media) {
    const baseUrl = rep.baseUrl ? resolveUrl(rep.baseUrl, mpdUrl) : mpdUrl;

    if (tmpl.initialization) {
      initUrl = resolveUrl(fillTemplate(tmpl.initialization, rep.id), baseUrl);
    }

    const startNumber = parseInt(tmpl.startNumber || "1", 10);
    const timescale = parseInt(tmpl.timescale || "1", 10);

    if (rep.timelineStr) {
      // Timeline parsing: <S t="..." d="..." r="..."/>
      const sRegex = /<S\b([^>]*)\/?>/gi;
      let sMatch;
      let currentTime = 0;
      let currentNumber = startNumber;

      while ((sMatch = sRegex.exec(rep.timelineStr)) !== null) {
        const sAttrs = parseAttributes(sMatch[1]);
        if (sAttrs.t !== undefined) currentTime = parseInt(sAttrs.t, 10);
        const duration = parseInt(sAttrs.d || "0", 10);
        const repeat = parseInt(sAttrs.r || "0", 10);

        for (let r = 0; r <= repeat; r++) {
          const filled = fillTemplate(tmpl.media, rep.id, currentNumber, currentTime);
          segments.push(resolveUrl(filled, baseUrl));
          currentTime += duration;
          currentNumber++;
        }
      }
    } else if (tmpl.duration) {
      // Duration-based calculation
      const duration = parseInt(tmpl.duration, 10);
      const segDurationSec = duration / timescale;
      const count = segDurationSec > 0 && totalDurationSec > 0
        ? Math.ceil(totalDurationSec / segDurationSec)
        : 10; // safe fallback segment count

      for (let i = 0; i < count; i++) {
        const num = startNumber + i;
        const time = i * duration;
        const filled = fillTemplate(tmpl.media, rep.id, num, time);
        segments.push(resolveUrl(filled, baseUrl));
      }
    }
  }

  return { initUrl, segments, isSingleFile: false };
}

async function fetchBytes(url) {
  try {
    const res = await fetch(url, { credentials: "omit", cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.arrayBuffer();
  } catch (err) {
    throw new Error(`CORS or network error fetching segment (${err.message}): ${url}`);
  }
}

async function fetchText(url) {
  try {
    const res = await fetch(url, { credentials: "omit", cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch (err) {
    throw new Error(`Failed to fetch MPD manifest (${err.message})`);
  }
}

// Main DASH merge entrypoint
export async function mergeDash(manifestUrl, filename, onProgress = () => {}) {
  onProgress(2, "Fetching DASH manifest…");
  const xmlText = await fetchText(manifestUrl);

  onProgress(5, "Parsing manifest representations…");
  const { totalDurationSec, adaptSets } = parseMpd(manifestUrl, xmlText);
  const rep = pickRepresentation(adaptSets);

  onProgress(8, `Selected ${rep.width ? `${rep.width}x${rep.height}` : "stream"} (${Math.round((rep.bandwidth || 0) / 1000)} kbps)…`);
  const { initUrl, segments, isSingleFile } = generateSegments(manifestUrl, rep, totalDurationSec);

  if (!segments.length && !initUrl) {
    throw new Error("No playable segments or files resolved from DASH manifest");
  }

  const parts = [];

  // Prepend fMP4/CMAF init segment if present
  if (initUrl) {
    onProgress(10, "Fetching init segment…");
    const initBuffer = await fetchBytes(initUrl);
    parts.push(initBuffer);
  }

  const totalSegments = segments.length;
  onProgress(12, `Downloading ${totalSegments} media segment${totalSegments === 1 ? "" : "s"}…`);

  for (let i = 0; i < totalSegments; i++) {
    const segUrl = segments[i];
    const buffer = await fetchBytes(segUrl);
    parts.push(buffer);

    const percent = 12 + Math.round(((i + 1) / totalSegments) * 82);
    onProgress(percent, `Segment ${i + 1}/${totalSegments}`, { total: totalSegments, current: i + 1 });
  }

  onProgress(96, "Packaging merged video…");

  // Determine container type and file extension
  const isMpegTs = (rep.mime || "").includes("mp2t") || segments[0]?.includes(".ts");
  const mimeType = isMpegTs ? "video/mp2t" : "video/mp4";
  const ext = isMpegTs ? ".ts" : ".mp4";

  const blob = new Blob(parts, { type: mimeType });
  const safe = (filename || "merged").replace(/\.mpd(\?.*)?$/i, "").replace(/[^a-zA-Z0-9._-]/g, "_") || "merged";
  const outName = safe.endsWith(ext) ? safe : `${safe}${ext}`;

  onProgress(98, `Saving ${outName}…`);
  const blobUrl = URL.createObjectURL(blob);
  try {
    const id = await chrome.downloads.download({ url: blobUrl, filename: outName, saveAs: false, conflictAction: "uniquify" });
    const note = rep.hasAudioTrack ? " (video track)" : "";
    onProgress(100, `Saved ${outName}${note}`);
    return { ok: true, id, name: outName, count: parts.length, separateAudio: Boolean(rep.hasAudioTrack) };
  } finally {
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
  }
}
