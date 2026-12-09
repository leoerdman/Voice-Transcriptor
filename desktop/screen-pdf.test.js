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
  screenPdfFileName,
  createScreenPdfRenderer,
} = require("./screen-pdf");

const DIR = "/rec/Screen Sessions/take.screens";
const doc = (over = {}) => ({
  dir: DIR,
  intro: "Диктовка с рисованием по экрану · 2 скрина",
  pages: [
    { title: "Скрин 1 · 00:00–00:05", detail: "Штрихи: 1 — 5–25% × 8–18%", image: `${DIR}/shot-01-preview.jpg`, text: "раз [✏️1 жёлтый] два" },
    { title: "Скрин 2 · 00:05–00:09", detail: "", image: "", text: "три" },
  ],
  after: "четыре",
  ...over,
});
const withImage = (image) => doc({ pages: [{ title: "Скрин 1", detail: "", image, text: "" }] });

test("a well-formed document passes as it is", () => {
  assert.deepEqual(validateScreenDocument(doc()), doc());
  assert.deepEqual(validateScreenDocument(withImage(`${DIR}/shot-01.png`)).pages[0].image, `${DIR}/shot-01.png`);
  // intro, after, detail and text may be absent.
  assert.deepEqual(
    validateScreenDocument({ dir: DIR, pages: [{ title: "Скрин 1" }] }),
    { dir: DIR, intro: "", pages: [{ title: "Скрин 1", detail: "", image: "", text: "" }], after: "" },
  );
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

test("anything not a string, or too big, is refused", () => {
  for (const bad of [null, "x", [], 5]) assert.equal(validateScreenDocument(bad), null);
  assert.equal(validateScreenDocument(doc({ intro: 5 })), null);
  assert.equal(validateScreenDocument(doc({ after: {} })), null);
  assert.equal(validateScreenDocument(doc({ pages: "x" })), null);
  assert.equal(validateScreenDocument(doc({ pages: [null] })), null);
  assert.equal(validateScreenDocument(doc({ pages: [{ title: 1 }] })), null);
  assert.equal(validateScreenDocument(doc({ pages: [{ title: "t", text: ["a"] }] })), null);
  assert.equal(validateScreenDocument(doc({ pages: [{ title: "t", image: 3 }] })), null);
  const tooMany = Array.from({ length: SCREEN_PDF.maxPages + 1 }, () => ({ title: "t" }));
  assert.equal(validateScreenDocument(doc({ pages: tooMany })), null);
  assert.equal(validateScreenDocument(doc({ intro: "x".repeat(SCREEN_PDF.maxTextChars + 1) })), null);
  const half = "x".repeat(SCREEN_PDF.maxTextChars / 2);
  assert.equal(validateScreenDocument(doc({ intro: half, after: half })), null, "the total counts, not each part");
  assert.equal(validateScreenDocument(doc({ pages: [{ title: "x".repeat(SCREEN_PDF.maxLineChars + 1) }] })), null);
});

test("the page escapes every string and has a section per page plus what came after", () => {
  const html = screenPdfHtml(doc({
    intro: "<script>alert(1)</script>",
    pages: [
      { title: "Скрин 1 <b>", detail: "", image: `${DIR}/shot-01-preview.jpg`, text: "a & b" },
      { title: "Скрин 2", detail: "", image: "", text: "\"quoted\" 'single'" },
    ],
  }));
  assert.equal(html.includes("<script>"), false);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("Скрин 1 &lt;b&gt;"));
  assert.ok(html.includes("a &amp; b"));
  assert.ok(html.includes("&quot;quoted&quot; &#39;single&#39;"));
  assert.equal(html.match(/<section>/g).length, 3);
  assert.ok(html.includes(SCREEN_PDF.afterLastShotTitle));
  const imgs = html.match(/<img src="[^"]*">/g);
  assert.equal(imgs.length, 1);
  assert.ok(imgs[0].startsWith('<img src="file:///rec/Screen%20Sessions/take.screens/shot-01-preview.jpg'));
});

test("no after section when nothing came after the last screenshot", () => {
  assert.equal(screenPdfHtml(doc({ after: "" })).match(/<section>/g).length, 2);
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
    const take = validateScreenDocument(doc({ dir, pages: [{ title: "Скрин 1", detail: "", image: path.join(dir, "shot-01.png"), text: "раз" }] }));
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
