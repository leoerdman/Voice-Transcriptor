"use strict";

// Screen mode's PDF: the document check, the page it lays out, the file
// name, and the build with a stand-in window (no Electron).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  SCREEN_PDF,
  validateScreenDocument,
  screenPdfHtml,
  screenPdfLayout,
  screenPdfFileName,
  createScreenPdfRenderer,
} = require("./screen-pdf");

const DIR = "/rec/Screen Sessions/take.screens";
const T = (text) => ({ kind: "text", text });
const doc = (over = {}) => ({
  dir: DIR,
  intro: [T("Диктовка с рисованием по экрану · 2 скрина\n"), { kind: "stroke", n: 1, color: "#8e8e93" }, T(" — штрих 1")],
  pages: [
    {
      title: "Скрин 1 · 00:00–00:05",
      image: `${DIR}/shot-01-preview.jpg`,
      text: [T("раз "), { kind: "stroke", n: 1, color: "#ffcc00" }, T(" два "), { kind: "strokeEnd", n: 1, color: "#ffcc00" }, T(" "), { kind: "click" }],
    },
    { title: "Скрин 2 · 00:05–00:09", image: "", text: [T("три")] },
  ],
  after: [T("четыре")],
  ...over,
});
const page = (over = {}) => ({ title: "Скрин 1", image: "", text: [], ...over });
const withImage = (image) => doc({ pages: [page({ image })] });

test("a well-formed document passes as it is", () => {
  assert.deepEqual(validateScreenDocument(doc()), doc());
  assert.deepEqual(validateScreenDocument(withImage(`${DIR}/shot-01.png`)).pages[0].image, `${DIR}/shot-01.png`);
  // intro, after, image and text may be absent.
  assert.deepEqual(
    validateScreenDocument({ dir: DIR, pages: [{ title: "Скрин 1" }] }),
    { dir: DIR, intro: [], pages: [page()], after: [] },
  );
});

test("parts are copied with their own keys only, colours lowercased", () => {
  const checked = validateScreenDocument(doc({
    after: [{ kind: "stroke", n: 2, color: "#FF3B30", style: "x" }, { kind: "click", text: "<b>" }, { kind: "text", text: "a", color: "#000000" }],
  }));
  assert.deepEqual(checked.after, [{ kind: "stroke", n: 2, color: "#ff3b30" }, { kind: "click" }, T("a")]);
});

test("a part must be one of the known kinds, with a whole number and a #rrggbb colour", () => {
  for (const bad of [
    null, "раз", ["a"], { kind: "html", text: "x" }, { text: "x" }, { kind: "text" }, { kind: "text", text: 5 },
    { kind: "stroke", n: 1 }, { kind: "stroke", n: 1, color: "red" }, { kind: "stroke", n: 1, color: "#fff" },
    { kind: "strokeEnd", n: 1, color: "#ff3b30;background:url(x)" }, { kind: "stroke", n: 0, color: "#ff3b30" },
    { kind: "stroke", n: 1.5, color: "#ff3b30" }, { kind: "stroke", n: "1", color: "#ff3b30" },
    { kind: "stroke", n: SCREEN_PDF.maxStrokeNumber + 1, color: "#ff3b30" },
  ]) {
    assert.equal(validateScreenDocument(doc({ after: [bad] })), null, JSON.stringify(bad));
  }
  assert.equal(validateScreenDocument(doc({ after: "четыре" })), null, "text is parts, not a string");
  assert.equal(validateScreenDocument(doc({ pages: [page({ text: "раз" })] })), null);
});

test("an image must be a .jpg or .png directly inside the take's folder", () => {
  assert.equal(validateScreenDocument(withImage("/etc/shot.jpg")), null);
  assert.equal(validateScreenDocument(withImage(`${DIR}/sub/shot-01.jpg`)), null);
  assert.equal(validateScreenDocument(withImage(`${DIR}/../shot-01.jpg`)), null);
  assert.equal(validateScreenDocument(withImage(`${DIR}/shot-01.gif`)), null);
  assert.equal(validateScreenDocument(withImage(`${DIR}/shot-01.html`)), null);
  assert.equal(validateScreenDocument(withImage("shot-01.jpg")), null);
});

test("the folder must be absolute", () => {
  assert.equal(validateScreenDocument(doc({ dir: "rec/take.screens" })), null);
  assert.equal(validateScreenDocument(doc({ dir: "" })), null);
  assert.equal(validateScreenDocument(doc({ dir: 7 })), null);
});

test("anything not of its shape, or too big, is refused", () => {
  for (const bad of [null, "x", [], 5]) assert.equal(validateScreenDocument(bad), null);
  assert.equal(validateScreenDocument(doc({ intro: 5 })), null);
  assert.equal(validateScreenDocument(doc({ after: {} })), null);
  assert.equal(validateScreenDocument(doc({ pages: "x" })), null);
  assert.equal(validateScreenDocument(doc({ pages: [null] })), null);
  assert.equal(validateScreenDocument(doc({ pages: [[]] })), null);
  assert.equal(validateScreenDocument(doc({ pages: [{ title: 1 }] })), null);
  assert.equal(validateScreenDocument(doc({ pages: [page({ image: 3 })] })), null);
  const tooMany = Array.from({ length: SCREEN_PDF.maxPages + 1 }, () => ({ title: "t" }));
  assert.equal(validateScreenDocument(doc({ pages: tooMany })), null);
  assert.equal(validateScreenDocument(doc({ intro: [T("x".repeat(SCREEN_PDF.maxTextChars + 1))] })), null);
  const half = "x".repeat(SCREEN_PDF.maxTextChars / 2);
  assert.equal(validateScreenDocument(doc({ intro: [T(half)], after: [T(half)] })), null, "the total counts, not each part");
  const manyParts = Array.from({ length: SCREEN_PDF.maxParts + 1 }, () => ({ kind: "click" }));
  assert.equal(validateScreenDocument(doc({ after: manyParts })), null);
  assert.equal(validateScreenDocument(doc({ pages: [{ title: "x".repeat(SCREEN_PDF.maxLineChars + 1) }] })), null);
});

test("the page escapes every string and draws the marks as themselves", () => {
  const html = screenPdfHtml(validateScreenDocument(doc({
    intro: [T("<script>alert(1)</script>")],
    pages: [
      page({ title: "Скрин 1 <b>", image: `${DIR}/shot-01-preview.jpg`, text: [T("a & b "), { kind: "stroke", n: 3, color: "#ffcc00" }, T(" "), { kind: "strokeEnd", n: 3, color: "#0a84ff" }] }),
      page({ title: "Скрин 2", text: [T("\"quoted\" 'single'"), { kind: "click" }] }),
    ],
  })));
  assert.equal(html.includes("<script>"), false);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("Скрин 1 &lt;b&gt;"));
  assert.ok(html.includes("a &amp; b"));
  assert.ok(html.includes("&quot;quoted&quot; &#39;single&#39;"));
  // A disc in the stroke's colour, dark ink on yellow; the end underlined in its colour; real text.
  assert.ok(html.includes('<span class="disc" style="background:#ffcc00;color:#111">3</span>'));
  assert.ok(html.includes('<span class="end" style="border-bottom-color:#0a84ff">/3</span>'));
  assert.ok(html.includes('<span class="click">🖱</span>'));
  const imgs = html.match(/<img [^>]*>/g);
  assert.equal(imgs.length, 1);
  assert.ok(imgs[0].startsWith('<img class="shot" src="file:///rec/Screen%20Sessions/take.screens/shot-01-preview.jpg'));
  assert.ok(html.includes(SCREEN_PDF.unsavedShot), "an unsaved shot shows its placeholder");
  assert.equal(/<script|javascript:|on\w+=/i.test(html), false, "no script anywhere: the window runs none");
});

test("16:9 landscape pages; the head opens the first page's column, what came after closes the last", () => {
  const html = screenPdfHtml(validateScreenDocument(doc()));
  assert.ok(html.includes("@page { size: 297mm 167mm;"));
  assert.equal(html.match(/<section /g).length, 2);
  const [first, second] = html.split("<section ").slice(1);
  assert.ok(first.startsWith('class="page first">'));
  assert.ok(first.indexOf('class="intro"') < first.indexOf("<h2>"), "the head sits above the first title");
  assert.equal(second.includes('class="intro"'), false, "the head is said once");
  assert.ok(second.includes(`<h3>${SCREEN_PDF.afterLastShotTitle}</h3>`), "what came after joins the last page");
  assert.equal(html.includes("Штрихи"), false);
});

test("no after part when nothing came after the last screenshot", () => {
  assert.equal(screenPdfHtml(validateScreenDocument(doc({ after: [] }))).includes(SCREEN_PDF.afterLastShotTitle), false);
});

test("screenshots with nothing said or drawn share a page, up to four; the first always has its own", () => {
  const quiet = (n) => page({ title: `Скрин ${n}`, image: `${DIR}/shot-0${n}-preview.jpg` });
  const said = (n) => page({ title: `Скрин ${n}`, text: [T("слово")] });
  const kinds = (pages) => screenPdfLayout(pages).map((b) => (b.kind === "grid" ? `grid${b.pages.length}` : "shot"));
  assert.deepEqual(kinds([quiet(1), quiet(2), quiet(3), quiet(4), quiet(5), quiet(6), said(7)]), ["shot", "grid4", "shot", "shot"], "a lone quiet one is a plain page");
  assert.deepEqual(kinds([said(1), quiet(2), quiet(3), said(4), quiet(5)]), ["shot", "grid2", "shot", "shot"]);
  assert.deepEqual(kinds([quiet(1), quiet(2), quiet(3), quiet(4), quiet(5), quiet(6), quiet(7)]), ["shot", "grid4", "grid2"]);
  // A drawn mark makes a screenshot worth its own page even with no words.
  assert.deepEqual(kinds([said(1), page({ text: [{ kind: "stroke", n: 1, color: "#ff3b30" }] })]), ["shot", "shot"]);
  const html = screenPdfHtml(validateScreenDocument(doc({ pages: [said(1), quiet(2), quiet(3), quiet(4)], after: [T("конец")] })));
  assert.ok(html.includes('<section class="grid rows2">'));
  assert.equal(html.match(/<figure>/g).length, 3);
  assert.ok(html.includes("<figcaption>Скрин 3</figcaption>"));
  assert.ok(html.endsWith(`<div class="after"><h3>${SCREEN_PDF.afterLastShotTitle}</h3><div class="text">конец</div></div></body></html>`), "after a grid, what came after follows on");
});

test("a document with no screenshot is its head and its words", () => {
  const html = screenPdfHtml(validateScreenDocument(doc({ pages: [] })));
  assert.equal(html.includes("<section"), false);
  assert.ok(html.includes('<div class="intro">'));
  assert.ok(html.includes('<div class="after"><div class="text">четыре</div></div>'));
});

test("the PDF is named after the recording", () => {
  assert.equal(screenPdfFileName("/x/Мой текст.screens"), "Мой текст.pdf");
  assert.equal(screenPdfFileName("/x/plain"), "plain.pdf");
});

function fakeWindowClass(calls) {
  return class FakeWindow {
    constructor(options) {
      calls.created.push(options);
      this.destroyed = false;
      this.webContents = {
        printToPDF: async (opts) => {
          calls.printed.push(opts);
          return Buffer.from("%PDF-1.4 fake");
        },
      };
    }
    async loadFile(file) {
      calls.loaded.push({ file, html: fs.readFileSync(file, "utf8") });
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  };
}

test("the build lays the page out in one hidden window and writes the PDF into the take's folder", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "screen-pdf-test-"));
  try {
    const dir = path.join(root, "Мой текст.screens");
    fs.mkdirSync(dir);
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(tempDir);
    const calls = { created: [], loaded: [], printed: [] };
    const logs = [];
    const renderer = createScreenPdfRenderer({
      BrowserWindow: fakeWindowClass(calls),
      fs,
      path,
      tempDir: () => tempDir,
      log: (line) => logs.push(line),
    });
    const take = validateScreenDocument(doc({ dir, pages: [page({ image: path.join(dir, "shot-01.png"), text: [T("раз")] })] }));
    renderer.warm();
    const out = await renderer.render(take);
    assert.equal(out, path.join(dir, "Мой текст.pdf"));
    assert.equal(fs.readFileSync(out, "utf8"), "%PDF-1.4 fake");
    assert.equal(calls.created.length, 1, "the warm window is the one that builds");
    assert.equal(calls.created[0].show, false);
    assert.equal(calls.created[0].webPreferences.javascript, false);
    assert.equal(calls.created[0].webPreferences.sandbox, true);
    assert.equal(calls.loaded[0].file, path.join(tempDir, SCREEN_PDF.pageFileName));
    assert.ok(calls.loaded[0].html.includes("раз"));
    assert.equal(calls.printed[0].preferCSSPageSize, true);
    assert.match(logs[0], /^\[screen-pdf\] built pages=1 bytes=13 /);
    // A second build reuses the window; close lets it go.
    await renderer.render(take);
    assert.equal(calls.created.length, 1);
    renderer.close();
    await renderer.render(take);
    assert.equal(calls.created.length, 2, "after close a build makes a new window");
    renderer.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
