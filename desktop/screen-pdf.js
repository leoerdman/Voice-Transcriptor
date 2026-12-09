"use strict";

// A screen take's result as a PDF, laid out for reading on a screen —
// landscape 16:9 pages, each screenshot as large as the page allows with
// what was said beside it.
//
// The renderer owns WHAT the document says: it cuts the transcript into
// the same sections and runs the text digest is made of
// (frontend/src/screen-annotations.ts, screenDocumentFromTranscript) and
// hands the result over with its final text (recording-final's
// `document`), the marks as structured parts rather than bracketed text.
// This module owns how it LOOKS and how it is made:
//
//   * validateScreenDocument — the one door: the shape, sizes, colours,
//     and that every image is a .jpg/.png inside the take's own folder;
//   * screenPdfHtml — the page, CSS only, every string escaped:
//       - a screenshot with something said or drawn gets a page: the
//         picture floated left at the full page height, the title, its
//         strokes' lines (as the text digest writes them) and the words on
//         the right, flowing under the picture and on to the next page when
//         they are long; the first page's column opens with the document's
//         head;
//       - screenshots with nothing said or drawn on them (a burst of
//         snapshots) share a page, up to four in a grid, so they cost no
//         empty pages;
//       - a stroke is drawn where its drawing began as a disc like the
//         one on the picture — its colour, black figures, a thin light
//         ring inside a dark one — with its id ("2.1": shot 2, stroke 1),
//         and "/2.1" underlined in its colour where it was released; a
//         click is "🖱". They are real text, so the PDF's text layer reads
//         "… 2.1 вот так /2.1 …", as the head's legend explains;
//       - what was said after the last screenshot follows on: beside the
//         last picture when there is room, else on a page of its own;
//   * createScreenPdfRenderer — one hidden, sandboxed window with
//     JavaScript off, warmed when a screen take starts so the end of the
//     take pays only for the layout and printToPDF; the PDF is written
//     into the take's folder, beside its screenshots, and lives and goes
//     with the recording. The pictures are the shell's previews (at most
//     1568 px): nothing is resized here.

const SCREEN_PDF = Object.freeze({
  maxPages: 500,
  maxTextChars: 400000,
  maxLineChars: 2000,
  // Words and marks over the whole document.
  maxParts: 50000,
  maxStrokeNumber: 9999,
  // A page's stroke lines, at most.
  maxStrokeLines: 200,
  imageExtensions: Object.freeze([".jpg", ".png"]),
  // The page, mm: 16:9 landscape — a page fills a screen in a viewer,
  // and a screenshot fills most of a page — and the margin all round.
  page: Object.freeze({ width: 297, height: 167, margin: 4 }),
  // The words' column beside a picture, mm (about 40 characters a line),
  // and the gap before it: a 16:10 screenshot then takes 221 × 138 mm.
  column: 64,
  gap: 4,
  // Screenshots with nothing said or drawn share a page, this many at most.
  gridMax: 4,
  // The page the renderer lays out is written here (overwritten every
  // time, never deleted): a file: page is what may show file: images.
  pageFileName: "transcriptor-screen-pdf.html",
  afterLastShotTitle: "После последнего скрина",
  unsavedShot: "Снимок не сохранён",
  // The hidden window, once warm, waits this long for the take's end
  // before it is let go.
  idleCloseMs: 10 * 60 * 1000,
  // After a build: kept only for a take that follows soon.
  afterBuildKeepMs: 30 * 1000,
});

const PART_KINDS = new Set(["text", "stroke", "strokeEnd", "click"]);
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
// A stroke's id: its number, or "shot.number".
const STROKE_LABEL = /^\d{1,4}(\.\d{1,4})?$/;

function boundedString(value, max) {
  return typeof value === "string" && value.length <= max ? value : null;
}

/**
 * Parts checked and copied (only their own keys); null when anything is
 * off. `budget` counts characters and parts over the whole document.
 */
function validateParts(raw, budget) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  budget.parts += raw.length;
  if (budget.parts > SCREEN_PDF.maxParts) return null;
  const out = [];
  for (const part of raw) {
    if (!part || typeof part !== "object" || Array.isArray(part) || !PART_KINDS.has(part.kind)) return null;
    if (part.kind === "text") {
      const text = boundedString(part.text, SCREEN_PDF.maxTextChars);
      if (text === null) return null;
      budget.chars += text.length;
      if (budget.chars > SCREEN_PDF.maxTextChars) return null;
      out.push({ kind: "text", text });
    } else if (part.kind === "click") {
      out.push({ kind: "click" });
    } else {
      const n = part.n;
      if (!Number.isInteger(n) || n < 1 || n > SCREEN_PDF.maxStrokeNumber) return null;
      if (typeof part.color !== "string" || !HEX_COLOR.test(part.color)) return null;
      if (part.label !== undefined && (typeof part.label !== "string" || !STROKE_LABEL.test(part.label))) return null;
      out.push({ kind: part.kind, n, color: part.color.toLowerCase(), ...(part.label !== undefined ? { label: part.label } : {}) });
    }
  }
  return out;
}

/**
 * A page's stroke lines checked and copied; null when anything is off.
 * Each counts in the document's character budget.
 */
function validateLines(raw, budget) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > SCREEN_PDF.maxStrokeLines) return null;
  const out = [];
  for (const line of raw) {
    const text = boundedString(line, SCREEN_PDF.maxLineChars);
    if (text === null) return null;
    budget.chars += text.length;
    if (budget.chars > SCREEN_PDF.maxTextChars) return null;
    out.push(text);
  }
  return out;
}

/**
 * The document the renderer sent, checked; null when anything is off.
 * `{dir, intro, pages: [{title, image, strokes, text}], after}` —
 * `strokes` are a page's stroke lines (strings); `intro`, `text` and
 * `after` are parts (`{kind: "text", text}`, `{kind: "stroke" |
 * "strokeEnd", n, color: "#rrggbb", label?: "2.1"}`, `{kind: "click"}`);
 * `image` is "" for a screenshot that was not saved.
 */
function validateScreenDocument(raw, path = require("node:path")) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const dir = boundedString(raw.dir, 4096);
  if (!dir || !path.isAbsolute(dir)) return null;
  const root = path.resolve(dir);
  const budget = { chars: 0, parts: 0 };
  const intro = validateParts(raw.intro, budget);
  const after = validateParts(raw.after, budget);
  if (intro === null || after === null) return null;
  if (!Array.isArray(raw.pages) || raw.pages.length > SCREEN_PDF.maxPages) return null;
  const pages = [];
  for (const page of raw.pages) {
    if (!page || typeof page !== "object" || Array.isArray(page)) return null;
    const title = boundedString(page.title, SCREEN_PDF.maxLineChars);
    const image = boundedString(page.image ?? "", 4096);
    const strokes = validateLines(page.strokes, budget);
    const text = validateParts(page.text, budget);
    if (title === null || image === null || strokes === null || text === null) return null;
    if (image) {
      const resolved = path.resolve(image);
      if (path.dirname(resolved) !== root) return null;
      if (!SCREEN_PDF.imageExtensions.includes(path.extname(resolved).toLowerCase())) return null;
    }
    budget.chars += title.length;
    if (budget.chars > SCREEN_PDF.maxTextChars) return null;
    pages.push({ title, image: image ? path.resolve(image) : "", strokes, text });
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

/** Parts as inline HTML; colours come only from validated `#rrggbb`. */
function partsHtml(parts) {
  return parts.map((part) => {
    if (part.kind === "text") return escapeHtml(part.text);
    if (part.kind === "click") return '<span class="click">🖱</span>';
    const color = HEX_COLOR.test(part.color) ? part.color.toLowerCase() : "#8e8e93";
    const id = escapeHtml(part.label ?? String(part.n));
    if (part.kind === "stroke") return `<span class="disc" style="background:${color}">${id}</span>`;
    return `<span class="end" style="border-bottom-color:${color}">/${id}</span>`;
  }).join("");
}

/** A page's stroke lines, one per line; nothing with none. */
function strokesHtml(lines) {
  return lines.length
    ? `<div class="strokes">${lines.map((line) => `<div>${escapeHtml(line)}</div>`).join("")}</div>`
    : "";
}

function imageHtml(page, pathToFileURL) {
  return page.image
    ? `<img class="shot" src="${escapeHtml(pathToFileURL(page.image).href)}">`
    : `<div class="shot missing">${escapeHtml(SCREEN_PDF.unsavedShot)}</div>`;
}

/**
 * The pages to lay out, in order: a screenshot with words, marks or
 * strokes is a `shot` of its own; a run of screenshots with none is cut into
 * `grid`s of at most `gridMax` (a lone one is a plain `shot`). The first
 * screenshot is always a `shot`: its column carries the head.
 */
function screenPdfLayout(pages) {
  const out = [];
  let quiet = [];
  const flush = () => {
    for (let i = 0; i < quiet.length; i += SCREEN_PDF.gridMax) {
      const group = quiet.slice(i, i + SCREEN_PDF.gridMax);
      out.push(group.length > 1 ? { kind: "grid", pages: group } : { kind: "shot", page: group[0] });
    }
    quiet = [];
  };
  pages.forEach((page, i) => {
    if (i > 0 && !page.text.length && !page.strokes.length) {
      quiet.push(page);
      return;
    }
    flush();
    out.push({ kind: "shot", page });
  });
  flush();
  return out;
}

/** The page's style; sizes from SCREEN_PDF so the layout has one source. */
function screenPdfCss() {
  const { width, height, margin } = SCREEN_PDF.page;
  const bodyW = width - 2 * margin;
  // A hair under the page body, so rounding never pushes a picture over.
  const bodyH = height - 2 * margin - 0.5;
  const pictureW = bodyW - SCREEN_PDF.column - SCREEN_PDF.gap;
  const caption = 6;
  const rowGap = 3;
  return `
@page { size: ${width}mm ${height}mm; margin: ${margin}mm; }
* { box-sizing: border-box; }
html, body { margin: 0; background: #fff; color: #111; }
body { font: 10pt/1.42 -apple-system, "Helvetica Neue", Arial, sans-serif; }
section { break-before: page; display: flow-root; }
section.first { break-before: auto; }
.shot { float: left; display: block; max-width: ${pictureW}mm; max-height: ${bodyH}mm; margin: 0 ${SCREEN_PDF.gap}mm 2mm 0; border: 0.25mm solid #c8c8cc; }
.missing { width: ${pictureW}mm; height: ${bodyH / 2}mm; display: flex; align-items: center; justify-content: center; color: #8e8e93; background: #f2f2f7; }
.intro { font-size: 7.5pt; line-height: 1.35; color: #555; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0 0 3mm; padding-bottom: 2mm; border-bottom: 0.25mm solid #e5e5ea; }
h2, h3 { font-size: 10.5pt; margin: 0 0 1.5mm; break-after: avoid; }
h3 { margin-top: 3mm; color: #333; }
.text { white-space: pre-wrap; overflow-wrap: anywhere; orphans: 2; widows: 2; }
.strokes { font-size: 8pt; line-height: 1.35; color: #333; overflow-wrap: anywhere; margin: 0 0 2mm; }
/* As on the picture: the stroke's colour, black figures, a thin light ring inside a dark one. */
.disc { display: inline-block; min-width: 1.5em; height: 1.5em; padding: 0 0.3em; border-radius: 0.75em; font-size: 0.72em; line-height: 1.5em; font-weight: 700; color: #000; text-align: center; vertical-align: 0.1em; box-shadow: 0 0 0 0.25mm #fff, 0 0 0 0.5mm #1c1c1e; }
.end { font-size: 0.72em; font-weight: 700; color: #555; border-bottom: 0.6mm solid; vertical-align: 0.1em; }
.click { font-size: 0.85em; }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: ${rowGap}mm ${SCREEN_PDF.gap}mm; height: ${bodyH}mm; }
.grid figure { margin: 0; display: flex; flex-direction: column; align-items: center; min-height: 0; }
.grid figcaption { font-size: 8pt; font-weight: 600; color: #333; height: ${caption}mm; line-height: ${caption}mm; align-self: flex-start; }
.grid .shot { float: none; margin: 0; max-width: 100%; }
.grid.rows1 .shot { max-height: ${bodyH - caption}mm; }
.grid.rows2 .shot { max-height: ${(bodyH - rowGap) / 2 - caption}mm; }
.grid .missing { width: 100%; height: 100%; }
`;
}

/** The document as one HTML page, for printToPDF. */
function screenPdfHtml(doc, pathToFileURL = require("node:url").pathToFileURL) {
  const text = (parts) => (parts.length ? `<div class="text">${partsHtml(parts)}</div>` : "");
  const intro = doc.intro.length ? `<div class="intro">${partsHtml(doc.intro)}</div>` : "";
  const after = doc.after.length
    ? `<div class="after">${doc.pages.length ? `<h3>${escapeHtml(SCREEN_PDF.afterLastShotTitle)}</h3>` : ""}${text(doc.after)}</div>`
    : "";
  const layout = screenPdfLayout(doc.pages);
  const blocks = layout.map((block, i) => {
    const first = i === 0 ? " first" : "";
    if (block.kind === "grid") {
      const rows = block.pages.length > 2 ? "rows2" : "rows1";
      const figures = block.pages.map((page) => (
        `<figure><figcaption>${escapeHtml(page.title)}</figcaption>${imageHtml(page, pathToFileURL)}</figure>`
      ));
      return `<section class="grid ${rows}${first}">${figures.join("")}</section>`;
    }
    const { page } = block;
    // What came after the last screenshot follows its words, beside the
    // picture while there is room.
    const tail = i === layout.length - 1 ? after : "";
    return `<section class="page${first}">${imageHtml(page, pathToFileURL)}${i === 0 ? intro : ""}` +
      `<h2>${escapeHtml(page.title)}</h2>${strokesHtml(page.strokes)}${text(page.text)}${tail}</section>`;
  });
  // No screenshot at all: the head opens the document on its own; after a
  // grid, what came after starts the next page.
  const head = doc.pages.length ? "" : intro;
  const last = layout[layout.length - 1];
  const trailing = !last || last.kind === "grid" ? after : "";
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><style>${screenPdfCss()}</style></head>` +
    `<body>${head}${blocks.join("")}${trailing}</body></html>`;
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
      // The page at 96 dpi.
      width: Math.round((SCREEN_PDF.page.width / 25.4) * 96),
      height: Math.round((SCREEN_PDF.page.height / 25.4) * 96),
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
  screenPdfLayout,
  screenPdfFileName,
  createScreenPdfRenderer,
};
