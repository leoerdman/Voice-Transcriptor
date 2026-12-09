"use strict";

// A screen take's result as a PDF — one page per screenshot: the picture
// with its strokes and numbers, then what was said up to it with the
// marks in place, then what was said after the last one.
//
// The renderer owns WHAT the document says: it cuts the transcript into
// the same sections and runs the text digest is made of
// (frontend/src/screen-annotations.ts, screenDocumentFromTranscript) and
// hands the result over with its final text (recording-final's
// `document`). This module owns how it LOOKS and how it is made:
//
//   * validateScreenDocument — the one door: the shape, sizes, and that
//     every image is a .jpg/.png inside the take's own folder;
//   * screenPdfHtml — the page, every string escaped;
//   * createScreenPdfRenderer — one hidden, sandboxed window with
//     JavaScript off, warmed when a screen take starts so the end of the
//     take pays only for the layout and printToPDF; the PDF is written
//     into the take's folder, beside its screenshots, and lives and goes
//     with the recording.

const SCREEN_PDF = Object.freeze({
  maxPages: 500,
  maxTextChars: 400000,
  maxLineChars: 2000,
  imageExtensions: Object.freeze([".jpg", ".png"]),
  // The page the renderer lays out is written here (overwritten every
  // time, never deleted): a file: page is what may show file: images.
  pageFileName: "transcriptor-screen-pdf.html",
  afterLastShotTitle: "После последнего скрина",
  // The hidden window, once warm, waits this long for the take's end
  // before it is let go.
  idleCloseMs: 10 * 60 * 1000,
  // After a build: kept only for a take that follows soon.
  afterBuildKeepMs: 30 * 1000,
});

function boundedString(value, max) {
  return typeof value === "string" && value.length <= max ? value : null;
}

/**
 * The document the renderer sent, checked; null when anything is off.
 * `{dir, intro, pages: [{title, detail, image, text}], after}` — `image`
 * is "" for a screenshot that was not saved.
 */
function validateScreenDocument(raw, path = require("node:path")) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const dir = boundedString(raw.dir, 4096);
  if (!dir || !path.isAbsolute(dir)) return null;
  const root = path.resolve(dir);
  const intro = boundedString(raw.intro ?? "", SCREEN_PDF.maxTextChars);
  const after = boundedString(raw.after ?? "", SCREEN_PDF.maxTextChars);
  if (intro === null || after === null) return null;
  if (!Array.isArray(raw.pages) || raw.pages.length > SCREEN_PDF.maxPages) return null;
  let total = intro.length + after.length;
  const pages = [];
  for (const page of raw.pages) {
    if (!page || typeof page !== "object") return null;
    const title = boundedString(page.title, SCREEN_PDF.maxLineChars);
    const detail = boundedString(page.detail ?? "", SCREEN_PDF.maxTextChars);
    const text = boundedString(page.text ?? "", SCREEN_PDF.maxTextChars);
    const image = boundedString(page.image ?? "", 4096);
    if (title === null || detail === null || text === null || image === null) return null;
    if (image) {
      const resolved = path.resolve(image);
      if (path.dirname(resolved) !== root) return null;
      if (!SCREEN_PDF.imageExtensions.includes(path.extname(resolved).toLowerCase())) return null;
    }
    total += title.length + detail.length + text.length;
    if (total > SCREEN_PDF.maxTextChars) return null;
    pages.push({ title, detail, image: image ? path.resolve(image) : "", text });
  }
  return { dir: root, intro, pages, after };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

/** The PDF's file name: the recording's (its `.screens` folder's stem). */
function screenPdfFileName(dir, path = require("node:path")) {
  const base = path.basename(dir).replace(/\.screens$/, "") || "screen";
  return `${base}.pdf`;
}

/** The page, laid out for A4 and printToPDF. */
function screenPdfHtml(doc, pathToFileURL = require("node:url").pathToFileURL) {
  const block = (cls, text) => (text ? `<div class="${cls}">${escapeHtml(text)}</div>` : "");
  const sections = doc.pages.map((page) => [
    `<section>`,
    `<h2>${escapeHtml(page.title)}</h2>`,
    page.image ? `<img src="${escapeHtml(pathToFileURL(page.image).href)}">` : "",
    block("detail", page.detail),
    block("text", page.text),
    `</section>`,
  ].join(""));
  if (doc.after) {
    sections.push(`<section><h2>${escapeHtml(SCREEN_PDF.afterLastShotTitle)}</h2>${block("text", doc.after)}</section>`);
  }
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><style>
@page { size: A4; margin: 12mm 12mm 14mm; }
* { box-sizing: border-box; }
html, body { margin: 0; background: #fff; color: #111; }
body { font: 11pt/1.45 -apple-system, "Helvetica Neue", Arial, sans-serif; }
.intro { font-size: 8.5pt; color: #555; white-space: pre-wrap; margin-bottom: 4mm; }
section { break-before: page; }
section:first-of-type { break-before: auto; }
h2 { font-size: 12pt; margin: 0 0 3mm; }
img { display: block; max-width: 100%; max-height: 150mm; margin: 0 auto 3mm; object-fit: contain; border: 0.3mm solid #ddd; }
.detail { font-size: 8.5pt; color: #555; margin-bottom: 2mm; white-space: pre-wrap; }
.text { white-space: pre-wrap; overflow-wrap: anywhere; }
</style></head><body>${block("intro", doc.intro)}${sections.join("")}</body></html>`;
}

/**
 * The hidden window and the build. `deps`: { BrowserWindow, fs, path,
 * tempDir: () => string, log }.
 */
function createScreenPdfRenderer(deps) {
  const { BrowserWindow, fs, path, log } = deps;
  let win = null;
  let idleTimer = null;
  let chain = Promise.resolve();

  function alive() {
    return win && !win.isDestroyed() ? win : null;
  }

  function close() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    const w = alive();
    win = null;
    if (w) {
      try { w.destroy(); } catch { }
    }
  }

  function keepFor(ms) {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(close, ms);
    idleTimer.unref?.();
  }

  /** The window, ready to lay out a page; made once and kept warm. */
  function warm() {
    const existing = alive();
    if (existing) {
      keepFor(SCREEN_PDF.idleCloseMs);
      return existing;
    }
    win = new BrowserWindow({
      show: false,
      width: 794,
      height: 1123,
      webPreferences: {
        partition: "screen-pdf",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
        devTools: false,
        backgroundThrottling: false,
      },
    });
    keepFor(SCREEN_PDF.idleCloseMs);
    return win;
  }

  async function renderNow(doc) {
    const startedAt = Date.now();
    const w = warm();
    const pageFile = path.join(deps.tempDir(), SCREEN_PDF.pageFileName);
    await fs.promises.writeFile(pageFile, screenPdfHtml(doc), "utf8");
    await w.loadFile(pageFile);
    const laidOutAt = Date.now();
    const pdf = await w.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true });
    const out = path.join(doc.dir, screenPdfFileName(doc.dir, path));
    await fs.promises.writeFile(out, pdf);
    keepFor(SCREEN_PDF.afterBuildKeepMs);
    log(
      `[screen-pdf] built pages=${doc.pages.length} bytes=${pdf.length} ` +
      `layoutMs=${laidOutAt - startedAt} printMs=${Date.now() - laidOutAt}`,
    );
    return out;
  }

  /** Build the PDF of a validated document; resolves its path. One at a time. */
  function render(doc) {
    const next = chain.then(() => renderNow(doc));
    chain = next.catch(() => { });
    return next;
  }

  return { warm, render, close };
}

module.exports = {
  SCREEN_PDF,
  validateScreenDocument,
  screenPdfHtml,
  screenPdfFileName,
  createScreenPdfRenderer,
};
