// Quality guards layered on top of the core collectors. Keep scoring focused on
// the diagnosed application and capture responsive failures explicitly.

function isBrowserExtensionUrl(value) {
  return /^(?:chrome-extension|moz-extension|safari-web-extension):\/\//i.test(String(value || ''));
}

function consoleEntryUrls(entry) {
  const urls = [entry?.url, ...(entry?.stack || []).map((frame) => frame?.url)]
    .filter(Boolean)
    .map(String);
  const text = [entry?.text, ...(entry?.args || []).map((arg) => typeof arg === 'string' ? arg : '')].join(' ');
  const embedded = text.match(/(?:chrome-extension|moz-extension|safari-web-extension):\/\/[^\s)'\"]+/gi) || [];
  return [...urls, ...embedded];
}

function isBrowserExtensionConsoleEntry(entry) {
  const urls = consoleEntryUrls(entry);
  return urls.length > 0 && urls.every(isBrowserExtensionUrl);
}

function consoleSummary(items) {
  const observed = Array.isArray(items) ? items : [];
  const extensionItems = observed.filter(isBrowserExtensionConsoleEntry);
  const scored = observed.filter((item) => !isBrowserExtensionConsoleEntry(item));
  const errors = scored.filter((x) => x.level === 'error' || x.kind === 'exception').length;
  const warnings = scored.filter((x) => x.level === 'warning' || x.level === 'warn').length;
  return {
    total: scored.length,
    observedTotal: observed.length,
    browserExtensionEntries: extensionItems.length,
    errors,
    warnings
  };
}

function networkSummary(items) {
  const observed = Array.isArray(items) ? items : [];
  const extensionItems = observed.filter((x) => isBrowserExtensionUrl(x?.url));
  const scored = observed.filter((x) => !isBrowserExtensionUrl(x?.url));
  const failed = scored.filter((x) => x.failed).length;
  const status4xx = scored.filter((x) => x.status >= 400 && x.status < 500).length;
  const status5xx = scored.filter((x) => x.status >= 500).length;
  const totalBytes = scored.reduce((n, x) => n + (x.encodedDataLength || 0), 0);
  const slowest = [...scored]
    .filter((x) => Number.isFinite(x.durationMs))
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 20)
    .map((x) => ({ url: x.url, method: x.method, status: x.status, durationMs: x.durationMs, type: x.type }));
  return {
    total: scored.length,
    observedTotal: observed.length,
    browserExtensionRequests: extensionItems.length,
    failed,
    status4xx,
    status5xx,
    totalBytes,
    slowest
  };
}

async function responsiveAudit(profile) {
  const result = await evaluate(`(() => {
    const clip = (v, n=180) => String(v ?? '').replace(/\\s+/g, ' ').trim().slice(0, n);
    const selector = (el) => {
      try {
        if (!el) return null;
        if (el.id) return '#' + CSS.escape(el.id);
        const tid = el.getAttribute('data-testid');
        if (tid) return '[data-testid="' + CSS.escape(tid) + '"]';
        let s = el.localName || '*';
        const cls = [...(el.classList || [])].filter(x => /^[a-zA-Z_-][\\w-]*$/.test(x)).slice(0,2);
        if (cls.length) s += '.' + cls.map(CSS.escape).join('.');
        return s;
      } catch { return el?.localName || null; }
    };
    const doc = document.documentElement;
    const body = document.body;
    const viewportWidth = innerWidth;
    const viewportHeight = innerHeight;
    const scrollWidth = Math.max(doc?.scrollWidth || 0, body?.scrollWidth || 0);
    const scrollHeight = Math.max(doc?.scrollHeight || 0, body?.scrollHeight || 0);
    const offenders = [];
    for (const el of [...(body?.querySelectorAll('*') || [])]) {
      if (offenders.length >= 50) break;
      const r = el.getBoundingClientRect();
      const ownOverflow = el.scrollWidth > el.clientWidth + 2;
      const outsideViewport = r.width > 0 && (r.right > viewportWidth + 2 || r.left < -2);
      if (!ownOverflow && !outsideViewport) continue;
      offenders.push({
        selector: selector(el),
        left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width),
        clientWidth: el.clientWidth, scrollWidth: el.scrollWidth,
        text: clip(el.innerText || el.textContent || '')
      });
    }
    return {
      viewport: { width: viewportWidth, height: viewportHeight, devicePixelRatio },
      document: { scrollWidth, scrollHeight },
      horizontalOverflowPx: Math.max(0, scrollWidth - viewportWidth),
      hasHorizontalOverflow: scrollWidth > viewportWidth + 2,
      overflowElements: offenders
    };
  })()`);
  const expected = profile?.current ? null : { width: profile?.width ?? null, height: profile?.height ?? null };
  const actual = result?.viewport || {};
  const mismatch = expected ? {
    width: Number.isFinite(expected.width) && Math.abs((actual.width || 0) - expected.width) > 2,
    height: Number.isFinite(expected.height) && Math.abs((actual.height || 0) - expected.height) > 2
  } : { width: false, height: false };
  return { ...result, expectedViewport: expected, viewportMismatch: mismatch };
}

// Bound raster allocation before CDP is called, not after PNG encoding.
const SCREENSHOT_LIMITS = Object.freeze({
  maxCssHeight: 2400,
  maxDeviceDimension: 4096,
  maxDevicePixels: 6_000_000,
  maxImageBytes: 8 * 1024 * 1024,
  maxRunBytes: 96 * 1024 * 1024
});
let retainedScreenshotBytes = 0;

function boundedScreenshotClip(info, content, fallback = false) {
  const dpr = Math.max(1, Number(info.viewport.devicePixelRatio) || 1);
  const vw = Math.floor(Number(info.viewport.width));
  const vh = Math.floor(Number(info.viewport.height));
  if (![dpr, vw, vh].every(Number.isFinite) || vw < 1 || vh < 1) {
    throw new Error('Invalid viewport dimensions; refusing unsafe screenshot');
  }
  const docHeight = Math.max(vh, Math.ceil(Number(content?.height) || 0), Math.ceil(Number(info.document?.height) || 0));
  const maxDimension = Math.floor(SCREENSHOT_LIMITS.maxDeviceDimension / dpr);
  const maxPixels = Math.floor(SCREENSHOT_LIMITS.maxDevicePixels / (dpr * dpr));
  if (maxDimension < 1 || maxPixels < 1) throw new Error('Viewport exceeds screenshot budget');
  const width = Math.min(vw, maxDimension, maxPixels);
  const height = Math.min(docHeight, SCREENSHOT_LIMITS.maxCssHeight, maxDimension, Math.floor(maxPixels / width), fallback ? Math.min(vh, 900) : docHeight);
  return { clip: { x: 0, y: 0, width, height, scale: 1 }, documentHeight: docHeight, truncated: height < docHeight || width < vw };
}

function checkedScreenshotBytes(data, remaining) {
  if (typeof data !== 'string' || !data.length) throw new Error('Chrome returned no screenshot data');
  const limit = Math.min(SCREENSHOT_LIMITS.maxImageBytes, remaining);
  if (data.length > 4 * Math.ceil(limit / 3)) throw new Error('Screenshot exceeds encoded byte budget');
  const bytes = base64ToBytes(data);
  if (!isPng(bytes) || bytes.length < 24 || bytes.length > limit ||
      bytes[12] !== 73 || bytes[13] !== 72 || bytes[14] !== 68 || bytes[15] !== 82) {
    throw new Error('Invalid PNG or screenshot byte budget exceeded');
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = header.getUint32(16), height = header.getUint32(20);
  if (!width || !height || width > SCREENSHOT_LIMITS.maxDeviceDimension || height > SCREENSHOT_LIMITS.maxDeviceDimension || width * height > SCREENSHOT_LIMITS.maxDevicePixels) {
    throw new Error('PNG dimensions exceed screenshot pixel budget');
  }
  return { bytes, width, height };
}

async function captureScreenshot(profile, folder) {
  await applyViewport(profile);
  const before = await pageInfo();
  if (before.document.height <= SCREENSHOT_LIMITS.maxCssHeight) await primeLazyContent(SCREENSHOT_LIMITS.maxCssHeight);
  try { await evaluate(`window.scrollTo(0, 0); true`); } catch {}
  await sleep(Math.min(500, Math.max(120, Math.round(config.settleMs / 3))));
  const info = await pageInfo();
  const responsive = await responsiveAudit(profile);
  const metadata = {
    profile: profile.id, label: profile.label, viewport: info.viewport,
    expectedViewport: responsive.expectedViewport, viewportMismatch: responsive.viewportMismatch,
    document: info.document, responsiveAudit: responsive
  };
  if (retainedScreenshotBytes >= SCREENSHOT_LIMITS.maxRunBytes) {
    return { ...metadata, status: 'skipped', reason: 'run-screenshot-byte-budget', file: null };
  }
  let layout = null;
  try { layout = await command('Page.getLayoutMetrics'); } catch {}
  const content = layout?.cssContentSize || layout?.contentSize;
  let plan = boundedScreenshotClip(info, content);
  let captureMethod = 'bounded-layout-clip';
  const capture = async () => {
    const shot = await command('Page.captureScreenshot', {
      format: 'png', fromSurface: true, captureBeyondViewport: true,
      optimizeForSpeed: true, clip: plan.clip
    });
    return checkedScreenshotBytes(shot?.data, SCREENSHOT_LIMITS.maxRunBytes - retainedScreenshotBytes);
  };
  let result;
  try {
    result = await capture();
  } catch (firstError) {
    report.errors.push({ page:safeUrl(info.href || ''), type:'screenshot-retry', profile:profile.id, message:redactText(firstError?.message || String(firstError)) });
    captureMethod = 'bounded-viewport-retry';
    plan = boundedScreenshotClip(info, content, true);
    await sleep(250);
    try { await evaluate(`window.scrollTo(0, 0); true`); } catch {}
    try { result = await capture(); }
    catch (error) {
      return { ...metadata, status:'failed', reason:redactText(error?.message || String(error)), file:null, clip:plan.clip, documentHeight:plan.documentHeight };
    }
  }
  const filename = `${folder}/screenshots/${profile.id}.png`;
  zip.add(filename, result.bytes);
  retainedScreenshotBytes += result.bytes.length;
  stats.captures += 1;
  return {
    ...metadata, file: filename, status: plan.truncated ? 'partial' : 'complete',
    byteLength: result.bytes.length, captureMethod, clip: plan.clip,
    documentHeight: plan.documentHeight, truncated: plan.truncated,
    imageWidth: result.width, imageHeight: result.height,
    layoutContentSize: content || null
  };
}

const baseScorePage = scorePage;
scorePage = function scorePageWithResponsiveFindings(page) {
  const result = baseScorePage(page);
  const shots = page.screenshotAttempts || page.screenshots || [];
  const overflowShots = shots.filter((shot) => shot.responsiveAudit?.hasHorizontalOverflow);
  const mismatches = shots.filter((shot) => shot.viewportMismatch?.width || shot.viewportMismatch?.height);

  if (overflowShots.length) {
    const penalty = Math.min(20, 8 + (overflowShots.length - 1) * 4);
    result.scores.ui = clamp((result.scores.ui ?? 100) - penalty, 0, 100);
    result.reasons.ui.push({
      penalty,
      reason: 'responsive-horizontal-overflow',
      detail: overflowShots.map((shot) => `${shot.profile}: +${shot.responsiveAudit.horizontalOverflowPx}px`).join(', ')
    });
  }
  if (mismatches.length) {
    const penalty = Math.min(12, mismatches.length * 4);
    result.scores.ui = clamp((result.scores.ui ?? 100) - penalty, 0, 100);
    result.reasons.ui.push({
      penalty,
      reason: 'viewport-mismatch',
      detail: mismatches.map((shot) => `${shot.profile}: expected ${shot.expectedViewport?.width}x${shot.expectedViewport?.height}, got ${shot.viewport?.width}x${shot.viewport?.height}`).join(', ')
    });
  }
  const available = Object.entries(result.scores)
    .filter(([key, value]) => key !== 'overall' && value != null)
    .map(([, value]) => value);
  result.scores.overall = available.length ? Math.round(available.reduce((a,b) => a+b, 0) / available.length) : null;
  return result;
};

const baseBuildTopIssues = buildTopIssues;
buildTopIssues = function buildTopIssuesWithResponsiveFindings(pages) {
  const base = baseBuildTopIssues(pages);
  const responsive = [];
  for (const page of pages) {
    for (const shot of page.screenshotAttempts || page.screenshots || []) {
      if (shot.responsiveAudit?.hasHorizontalOverflow) {
        responsive.push({ severity:'serious', type:'responsive', title:'Horizontal overflow', page:page.url, detail:`${shot.profile}: document exceeds viewport by ${shot.responsiveAudit.horizontalOverflowPx}px` });
      }
      if (shot.viewportMismatch?.width || shot.viewportMismatch?.height) {
        responsive.push({ severity:'moderate', type:'capture', title:'Viewport mismatch', page:page.url, detail:`${shot.profile}: expected ${shot.expectedViewport?.width}x${shot.expectedViewport?.height}, got ${shot.viewport?.width}x${shot.viewport?.height}` });
      }
    }
  }
  return [...responsive, ...base].sort((a,b) => severityWeight(b.severity) - severityWeight(a.severity)).slice(0, 60);
};
