import { describe, it, expect } from "vitest";

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  AFTER_LAST_SHOT_HEADING,
  EMPTY_SCREEN_ANNOTATION,
  SCREEN_COLOR_NAMES,
  annotateTranscript,
  parseScreenManifest,
  regionWords,
  screenAnnotationFromManifest,
  screenDocumentFromTranscript,
  screenSessionDurationMs,
  speechFractionAt,
  wordStartsFromSegments,
  SCREEN_NEUTRAL_COLOR,
  type ScreenAnnotation,
  type ScreenMark,
  type ScreenTextPart,
} from "../src/screen-annotations";

const START = 1_700_000_000_000;

/** Inline marks with no header or sections — what the placement suite places. */
const marksOnly = (marks: ScreenMark[]): ScreenAnnotation => ({ marks, header: "", sections: [], dir: "" });
const texts = (a: ScreenAnnotation): string[] => a.marks.map((m) => m.text);

const manifest = parseScreenManifest({
  id: "screen-20261120-100000-000",
  dir: "/data/screen-sessions/screen-20261120-100000-000",
  startedAt: START + 300,
  events: [
    { type: "shot", at: START + 15_000, shot: 1, files: ["/d/shot-01.png"] },
    { type: "stroke", at: START + 12_400, shot: 1, xPct: 82, yPct: 14 },
    { type: "bogus", at: START },
    { type: "stroke", at: "never" },
  ],
})!;

/** "10.12.2026 04:51" in local time — the stamp the head carries. */
function localStamp(epochMs: number): string {
  const d = new Date(epochMs);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

// ── Manifest v4 (desktop): numbered strokes with tool, shape, frame and
//    crop; shots with a preview, the captured area and the app and window
//    in front; clicks. Three shots, the second (the whole screen) with
//    nothing drawn on it, and words after the last.
const DIR = "/rec/Screen Sessions/20261121-100000.screens";
const fixtureRaw = {
  version: 4,
  id: "screen-20261121-100000-000",
  dir: DIR,
  startedAt: START,
  audioStartedAt: START,
  endedAt: START + 70_000,
  events: [
    { type: "stroke", at: START + 12_000, endedAt: START + 14_000, color: "#ffcc00", shot: 1, n: 1, tool: "rect", shape: "rect", box: { x: 5, y: 8, w: 20, h: 10 }, xPct: 15, yPct: 13, crop: `${DIR}/shot-01-n1.jpg` },
    { type: "stroke", at: START + 20_000, endedAt: START + 20_400, color: "#FF3B30", shot: 1, n: 2, tool: "pen", shape: "loop", box: { x: 60, y: 40, w: 10, h: 12 }, xPct: 65, yPct: 46, crop: `${DIR}/shot-01-n2.jpg` },
    { type: "shot", at: START + 25_000, shot: 1, files: [`${DIR}/shot-01.png`], preview: `${DIR}/shot-01-preview.jpg`, area: "window", app: "Safari", title: "Alerts", strokes: 2, reason: "hotkey" },
    { type: "shot", at: START + 40_000, shot: 2, files: [`${DIR}/shot-02.png`], preview: `${DIR}/shot-02-preview.jpg`, area: "display", app: "Finder", title: "Загрузки", strokes: 0, reason: "capsule" },
    { type: "click", at: START + 45_000, shot: 3, xPct: 80, yPct: 50 },
    { type: "stroke", at: START + 50_000, endedAt: START + 52_000, color: "#123456", shot: 3, n: 1, tool: "rect", shape: "line", box: { x: 40, y: 85, w: 30, h: 0 }, xPct: 55, yPct: 85 },
    { type: "shot", at: START + 60_000, shot: 3, files: [`${DIR}/shot-03.png`], area: "window", app: "Safari", strokes: 1, reason: "hotkey" },
  ],
};
const fixture = parseScreenManifest(fixtureRaw)!;
const fixtureAnnotation = screenAnnotationFromManifest(fixture);
// 14 words over 70 s: a word every 5 s.
const SPOKEN = "сейчас жёлтым обведу вот эту шапку она съехала а здесь всё нормально спасибо пока";
const DURATION = { durationMs: 70_000 };

/** How to read the text after the marks — the same words in the text's head and the document's. */
const RULES_V2 = "N.K — штрих K на скрине N (на картинке K в кружке); " +
  "x × y — границы штриха в % снятой области от левого верхнего угла; цвет смысла не несёт. " +
  "Файлы: shot-NN.png — скрин, shot-NN-preview.jpg — уменьшенная копия, shot-NN-nK.jpg — вырезка штриха K.";
const SUMMARY = `Диктовка с рисованием по экрану · ${localStamp(START)} · 3 скрина, 3 штриха, 1 клик · Safari, Finder`;

const HEADER = [
  SUMMARY,
  `Папка: ${DIR}`,
  "Как читать: «### Скрин N» — где снято, штрихи N.K, потом сказанное с прошлого скрина до этого. " +
    "[✏️N.K …] — начал рисовать, [/N.K] — отпустил, [🖱 клик …] — клик (кольцо на картинке); " + RULES_V2,
].join("\n");

const EXPECTED = [
  HEADER,
  [
    "### Скрин 1 · 00:00–00:25 · Safari — Alerts · shot-01-preview.jpg",
    "1.1 — жёлтая рамка, вверху слева, 5–25% × 8–18% · shot-01-n1.jpg",
    "1.2 — красная обводка, в центре, 60–70% × 40–52% · shot-01-n2.jpg",
    "сейчас жёлтым [✏️1.1 жёлтая рамка] обведу [/1.1] вот [✏️1.2 красная обводка] эту",
  ].join("\n"),
  [
    "### Скрин 2 · 00:25–00:40 · весь экран (впереди Finder — Загрузки) · shot-02-preview.jpg · без пометок",
    "шапку она съехала",
  ].join("\n"),
  [
    "### Скрин 3 · 00:40–01:00 · Safari · shot-03.png",
    // A colour off the palette has no name: the shape alone.
    "3.1 — линия, внизу по центру, 40–70% × 85%",
    "а [🖱 клик, справа] здесь [✏️3.1 линия] всё нормально",
  ].join("\n"),
  [
    "### После последнего скрина",
    "спасибо пока",
  ].join("\n"),
].join("\n\n");

describe("screen manifest", () => {
  it("keeps well-formed events only, in time order", () => {
    expect(manifest.events.map((e) => e.type)).toEqual(["stroke", "shot"]);
  });

  it("places from the archived audio clock when the manifest has one", () => {
    const archived = parseScreenManifest({ ...manifest, audioStartedAt: START + 1_000 })!;
    expect(screenAnnotationFromManifest(archived, START).marks[0].atMs).toBe(11_400);
  });

  it("knows the take's length from the archived time frame alone", () => {
    expect(screenSessionDurationMs(parseScreenManifest({ ...manifest, audioStartedAt: START, endedAt: START + 30_000 })!)).toBe(30_000);
    expect(screenSessionDurationMs(parseScreenManifest({ ...manifest, endedAt: START + 30_300 })!)).toBe(30_000);
    expect(screenSessionDurationMs(manifest)).toBe(0);
  });

  it("falls back to the session start when the recording clock is unknown", () => {
    expect(screenAnnotationFromManifest(manifest, 0).marks[0].atMs).toBe(12_100);
  });

  it("rejects a non-object", () => {
    expect(parseScreenManifest(null)).toBeNull();
    expect(parseScreenManifest("x")).toBeNull();
  });

  it("a manifest with no events adds nothing", () => {
    const empty = parseScreenManifest({ id: "s", dir: "/d", startedAt: START, events: [] })!;
    expect(screenAnnotationFromManifest(empty, START)).toEqual(EMPTY_SCREEN_ANNOTATION);
    expect(annotateTranscript("как есть", screenAnnotationFromManifest(empty, START))).toBe("как есть");
  });
});

describe("screen manifest v4", () => {
  it("reads strokes, shots and clicks in full", () => {
    expect(fixture.version).toBe(4);
    expect(fixture.events[0]).toMatchObject({ n: 1, tool: "rect", shape: "rect", box: { x: 5, y: 8, w: 20, h: 10 }, endedAt: START + 14_000 });
    expect(fixture.events[2]).toMatchObject({ preview: `${DIR}/shot-01-preview.jpg`, area: "window", app: "Safari", title: "Alerts", strokes: 2 });
    expect(fixture.events[6]).not.toHaveProperty("title");
    expect(fixture.events[4]).toEqual({ type: "click", at: START + 45_000, shot: 3, xPct: 80, yPct: 50 });
  });

  it("drops a malformed frame, shape or tool and keeps the rest of the stroke", () => {
    const m = parseScreenManifest({ version: 2, events: [{ type: "stroke", at: START, shape: "star", tool: "brush", box: { x: 1, y: 2, w: -3, h: 4 }, n: 2 }] })!;
    expect(m.events[0]).toEqual({ type: "stroke", at: START, n: 2 });
  });
});

describe("the transcript of a screen take, one section per screenshot", () => {
  it("header, then each shot's heading, stroke lines and what was said up to it, then what was said after the last", () => {
    expect(annotateTranscript(SPOKEN, fixtureAnnotation, DURATION)).toBe(EXPECTED);
  });

  it("names the folder once, and no file path in any mark or heading", () => {
    const out = annotateTranscript(SPOKEN, fixtureAnnotation, DURATION);
    expect(out.split(DIR)).toHaveLength(2);
    expect(out).not.toContain("📸");
    expect(out).not.toContain("Сводка");
  });

  it("an upscaled rewrite is composed the same way: by share, one header, one section per shot", () => {
    const rewrite = "Сейчас обведу жёлтым шапку: она съехала. Здесь всё нормально. Спасибо, пока.";
    const blocks = annotateTranscript(rewrite, fixtureAnnotation, DURATION).split("\n\n");
    expect(blocks[0]).toBe(HEADER);
    expect(blocks.filter((b) => b.startsWith("### Скрин "))).toHaveLength(3);
    const sections = blocks.slice(1).join("\n");
    expect(sections.match(/\[✏️/g)).toHaveLength(3);
    expect(sections.match(/\[🖱/g)).toHaveLength(1);
    expect(blocks.join("\n").match(/Диктовка с рисованием по экрану/g)).toHaveLength(1);
  });

  it("with nothing said: the header, the stop's reason, then each section with its marks alone", () => {
    const out = annotateTranscript("", fixtureAnnotation, { ...DURATION, silence: "[ Silence ]" });
    const blocks = out.split("\n\n");
    expect(blocks[0]).toBe(HEADER);
    expect(blocks[1]).toBe("[ Silence ]");
    // Nothing was said at all: the silence says it, no section is flagged.
    expect(blocks[2]).toBe([
      "### Скрин 1 · 00:00–00:25 · Safari — Alerts · shot-01-preview.jpg",
      "1.1 — жёлтая рамка, вверху слева, 5–25% × 8–18% · shot-01-n1.jpg",
      "1.2 — красная обводка, в центре, 60–70% × 40–52% · shot-01-n2.jpg",
      "[✏️1.1 жёлтая рамка]",
      "[✏️1.2 красная обводка]",
    ].join("\n"));
    expect(blocks[3]).toBe("### Скрин 2 · 00:25–00:40 · весь экран (впереди Finder — Загрузки) · shot-02-preview.jpg · без пометок");
    expect(out).not.toContain("ничего не сказано");
    expect(blocks.slice(2).join("\n")).not.toContain("[/");
    expect(out).not.toContain(AFTER_LAST_SHOT_HEADING);
  });

  it("a section no word fell in says «ничего не сказано» — in the text and the document alike", () => {
    // All 14 words before the first shot: the other two sections are wordless.
    const timings = { wordStartsMs: Array.from({ length: 14 }, (_, i) => i * 1_000) };
    const out = annotateTranscript(SPOKEN, fixtureAnnotation, timings);
    const headings = out.split("\n").filter((line) => line.startsWith("### "));
    expect(headings).toEqual([
      "### Скрин 1 · 00:00–00:25 · Safari — Alerts · shot-01-preview.jpg",
      "### Скрин 2 · 00:25–00:40 · весь экран (впереди Finder — Загрузки) · shot-02-preview.jpg · без пометок · ничего не сказано",
      // Marks are not words: its click and stroke stand, the flag still says nothing was said.
      "### Скрин 3 · 00:40–01:00 · Safari · shot-03.png · ничего не сказано",
    ]);
    expect(out).toContain("### Скрин 3 · 00:40–01:00 · Safari · shot-03.png · ничего не сказано\n3.1 — линия, внизу по центру, 40–70% × 85%\n[🖱 клик, справа] [✏️3.1 линия]");
    const doc = screenDocumentFromTranscript(SPOKEN, fixtureAnnotation, timings);
    expect(doc.pages.map((p) => p.title)).toEqual([
      "Скрин 1 · 00:00–00:25 · Safari — Alerts",
      "Скрин 2 · 00:25–00:40 · весь экран (впереди Finder — Загрузки) · без пометок · ничего не сказано",
      "Скрин 3 · 00:40–01:00 · Safari · ничего не сказано",
    ]);
  });

  it("no after-the-last heading when nothing came after the last screenshot", () => {
    const words = "сейчас жёлтым обведу вот эту шапку она съехала а здесь всё нормально";
    const out = annotateTranscript(words, fixtureAnnotation, { durationMs: 60_000 });
    expect(out).not.toContain(AFTER_LAST_SHOT_HEADING);
    expect(out.endsWith("всё нормально")).toBe(true);
  });

  it("a stroke drawn at the very moment of its screenshot stays in that screenshot's section", () => {
    const m = parseScreenManifest({
      version: 3,
      dir: "/d",
      events: [
        { type: "stroke", at: START + 5_000, shot: 1, n: 1, shape: "dot", box: { x: 50, y: 50, w: 0, h: 0 } },
        { type: "shot", at: START + 5_000, shot: 1, files: ["/d/shot-01.png"] },
      ],
    })!;
    const out = annotateTranscript("раз два три четыре", screenAnnotationFromManifest(m, START), { durationMs: 10_000 });
    expect(out.split("\n\n").slice(1)).toEqual([
      "### Скрин 1 · 00:00–00:05 · shot-01.png\n1.1 — точка, в центре, 50% × 50%\nраз два [✏️1.1 точка]",
      `${AFTER_LAST_SHOT_HEADING}\nтри четыре`,
    ]);
  });

  it("keeps the words' own line breaks inside a section", () => {
    const out = annotateTranscript("раз два\nтри четыре", fixtureAnnotation, { durationMs: 1_000_000 });
    expect(out).toContain("раз два\nтри четыре");
  });

  it("a take with marks but no screenshot: the text with its marks follows the header, no headings", () => {
    const m = parseScreenManifest({ version: 3, dir: "/d", events: [{ type: "click", at: START + 5_000 }] })!;
    const out = annotateTranscript("раз два три четыре", screenAnnotationFromManifest(m, START), { durationMs: 10_000 });
    const blocks = out.split("\n\n");
    expect(blocks[0].split("\n").slice(0, 2)).toEqual(["Диктовка с рисованием по экрану · без скринов, 1 клик", "Папка: /d"]);
    expect(blocks.slice(1)).toEqual(["раз два [🖱 клик] три четыре"]);
  });

  it("a shot whose capture failed says so in its heading", () => {
    const m = parseScreenManifest({ version: 3, events: [{ type: "shot", at: START + 1000, shot: 2, files: [], strokes: 0 }] })!;
    expect(screenAnnotationFromManifest(m, START).sections[0].heading).toBe(
      "### Скрин 2 · 00:00–00:01 · не сохранён (нет доступа к записи экрана)",
    );
  });

  it("a multi-display shot names its preview and the other display's original", () => {
    const m = parseScreenManifest({
      version: 3,
      dir: "/d",
      events: [{ type: "shot", at: START + 1000, shot: 4, files: ["/d/shot-04-display1.png", "/d/shot-04-display2.png"], preview: "/d/shot-04-preview.jpg" }],
    })!;
    expect(screenAnnotationFromManifest(m, START).sections[0].heading).toBe(
      "### Скрин 4 · 00:00–00:01 · shot-04-preview.jpg, shot-04-display2.png · без пометок",
    );
  });
});

const NEUTRAL = { n: 1, color: SCREEN_NEUTRAL_COLOR, label: "1.1" };
const DOC_INTRO: ScreenTextPart[] = [
  { kind: "text", text: `${SUMMARY}\nПапка: ${DIR}\n` },
  { kind: "stroke", ...NEUTRAL },
  { kind: "text", text: " — начал рисовать, " },
  { kind: "strokeEnd", ...NEUTRAL },
  { kind: "text", text: " — отпустил, " },
  { kind: "click" },
  { kind: "text", text: ` — клик (кольцо на картинке); ${RULES_V2}` },
];
const YELLOW = { n: 1, color: "#ffcc00", label: "1.1" };

describe("the document of a screen take, one page per screenshot", () => {
  it("cuts the transcript exactly as the text digest does, the marks as parts the PDF draws", () => {
    const doc = screenDocumentFromTranscript(SPOKEN, fixtureAnnotation, DURATION);
    expect(doc).toEqual({
      dir: DIR,
      intro: DOC_INTRO,
      pages: [
        {
          title: "Скрин 1 · 00:00–00:25 · Safari — Alerts",
          image: `${DIR}/shot-01-preview.jpg`,
          strokes: [
            "1.1 — жёлтая рамка, вверху слева, 5–25% × 8–18% · shot-01-n1.jpg",
            "1.2 — красная обводка, в центре, 60–70% × 40–52% · shot-01-n2.jpg",
          ],
          text: [
            { kind: "text", text: "сейчас жёлтым " },
            { kind: "stroke", ...YELLOW },
            { kind: "text", text: " обведу " },
            { kind: "strokeEnd", ...YELLOW },
            { kind: "text", text: " вот " },
            // The colour as drawn, lowercased.
            { kind: "stroke", n: 2, color: "#ff3b30", label: "1.2" },
            { kind: "text", text: " эту" },
          ],
        },
        {
          title: "Скрин 2 · 00:25–00:40 · весь экран (впереди Finder — Загрузки) · без пометок",
          image: `${DIR}/shot-02-preview.jpg`,
          strokes: [],
          text: [{ kind: "text", text: "шапку она съехала" }],
        },
        {
          title: "Скрин 3 · 00:40–01:00 · Safari",
          image: `${DIR}/shot-03.png`,
          strokes: ["3.1 — линия, внизу по центру, 40–70% × 85%"],
          text: [
            { kind: "text", text: "а " },
            { kind: "click" },
            { kind: "text", text: " здесь " },
            // A colour off the palette has no name in the digest, but the disc is drawn in it.
            { kind: "stroke", n: 1, color: "#123456", label: "3.1" },
            { kind: "text", text: " всё нормально" },
          ],
        },
      ],
      after: [{ kind: "text", text: "спасибо пока" }],
    });
  });

  it("leaves the text digest byte-identical", () => {
    screenDocumentFromTranscript(SPOKEN, fixtureAnnotation, DURATION);
    expect(annotateTranscript(SPOKEN, fixtureAnnotation, DURATION)).toBe(EXPECTED);
  });

  it("the pages carry the digest's own stroke lines and titles, one source for both", () => {
    const doc = screenDocumentFromTranscript(SPOKEN, fixtureAnnotation, DURATION);
    const digest = annotateTranscript(SPOKEN, fixtureAnnotation, DURATION);
    for (const page of doc.pages) for (const line of page.strokes) expect(digest).toContain(`\n${line}\n`);
    expect(JSON.stringify(doc.pages)).not.toContain("[✏️");
    expect(doc.pages.map((p) => Object.keys(p).sort())).toEqual(Array(3).fill(["image", "strokes", "text", "title"]));
  });

  it("with nothing said: the stop's reason closes the intro, each page has its marks alone", () => {
    const doc = screenDocumentFromTranscript("", fixtureAnnotation, { ...DURATION, silence: "[ Silence ]" });
    expect(doc.intro).toEqual([
      ...DOC_INTRO.slice(0, -1),
      { kind: "text", text: ` — клик (кольцо на картинке); ${RULES_V2}\n[ Silence ]` },
    ]);
    expect(doc.pages[0].text).toEqual([
      { kind: "stroke", ...YELLOW },
      { kind: "text", text: "\n" },
      { kind: "stroke", n: 2, color: "#ff3b30", label: "1.2" },
    ]);
    expect(doc.pages.map((p) => p.title).join("\n")).not.toContain("ничего не сказано");
    expect(doc.pages[1].text).toEqual([]);
    expect(doc.after).toEqual([]);
  });

  it("the silence is ignored when words were said", () => {
    const doc = screenDocumentFromTranscript(SPOKEN, fixtureAnnotation, { ...DURATION, silence: "[ Silence ]" });
    expect(doc.intro).toEqual(DOC_INTRO);
  });

  it("the head mentions clicks only when the take has any, and v1 strokes by their order", () => {
    const noClicks = parseScreenManifest({ ...fixtureRaw, events: fixtureRaw.events.filter((e) => e.type !== "click") })!;
    const intro = screenDocumentFromTranscript(SPOKEN, screenAnnotationFromManifest(noClicks), DURATION).intro;
    expect(intro.some((p) => p.kind === "click")).toBe(false);
    expect(intro[intro.length - 1]).toEqual({ kind: "text", text: ` — отпустил; ${RULES_V2}` });
    const v1 = parseScreenManifest({ dir: "/d", startedAt: START, events: [{ type: "shot", at: START + 1000, shot: 1, files: ["/d/shot-01.png"] }] })!;
    const v1Intro = screenDocumentFromTranscript("раз", screenAnnotationFromManifest(v1, START), { durationMs: 2000 }).intro;
    expect(v1Intro[0]).toEqual({
      kind: "text",
      text: `Диктовка с рисованием по экрану · ${localStamp(START)} · 1 скрин\nПапка: /d\n`,
    });
    expect(v1Intro[v1Intro.length - 1]).toEqual({
      kind: "text",
      text: " — отпустил; N.K — штрих K по порядку рисования на скрине N; центр — в % экрана от левого верхнего угла; " +
        "цвет смысла не несёт. Файлы: shot-NN.png — скрин.",
    });
  });

  it("a stroke with no colour of its own is drawn neutral", () => {
    const m = parseScreenManifest({
      version: 3,
      dir: "/d",
      events: [
        { type: "stroke", at: START + 1000, shot: 1, n: 1, color: "red" },
        { type: "shot", at: START + 2000, shot: 1, files: ["/d/shot-01.png"] },
      ],
    })!;
    const doc = screenDocumentFromTranscript("", screenAnnotationFromManifest(m, START), { durationMs: 3000 });
    expect(doc.pages[0].text).toEqual([{ kind: "stroke", n: 1, color: SCREEN_NEUTRAL_COLOR, label: "1.1" }]);
  });

  it("a hand-made annotation without a head or structured marks reads as its text", () => {
    const hand: ScreenAnnotation = { marks: [{ atMs: 0, text: "[x]" }], header: "Шапка", sections: [], dir: "/d" };
    const doc = screenDocumentFromTranscript("раз", hand, { durationMs: 1000 });
    expect(doc.intro).toEqual([{ kind: "text", text: "Шапка" }]);
    expect(doc.after).toEqual([{ kind: "text", text: "[x] раз" }]);
  });

  it("an unsaved shot has no image; a multi-display shot shows its preview", () => {
    const m = parseScreenManifest({
      version: 3,
      dir: "/d",
      events: [
        { type: "shot", at: START + 1000, shot: 1, files: [], strokes: 0 },
        { type: "shot", at: START + 2000, shot: 2, files: ["/d/shot-02-display1.png", "/d/shot-02-display2.png"], preview: "/d/shot-02-preview.jpg" },
        { type: "shot", at: START + 3000, shot: 3, files: ["/d/shot-03-display1.png", "/d/shot-03-display2.png"] },
      ],
    })!;
    const doc = screenDocumentFromTranscript("раз", screenAnnotationFromManifest(m, START), { durationMs: 4000 });
    expect(doc.dir).toBe("/d");
    expect(doc.pages.map((p) => p.image)).toEqual(["", "/d/shot-02-preview.jpg", "/d/shot-03-display1.png"]);
    // "раз" fell after it: the unsaved shot's section is wordless.
    expect(doc.pages[0].title).toBe("Скрин 1 · 00:00–00:01 · ничего не сказано");
    expect(doc.pages[0].strokes).toEqual([]);
  });

  it("a take with no screenshot: no pages, the words go after", () => {
    const m = parseScreenManifest({ version: 3, dir: "/d", events: [{ type: "click", at: START + 5_000 }] })!;
    const doc = screenDocumentFromTranscript("раз два три четыре", screenAnnotationFromManifest(m, START), { durationMs: 10_000 });
    expect(doc.pages).toEqual([]);
    expect(doc.after).toEqual([{ kind: "text", text: "раз два " }, { kind: "click" }, { kind: "text", text: " три четыре" }]);
  });
});

describe("marks", () => {
  it("a stroke names its id (shot.number), colour and shape — its place is its line's; a click its place", () => {
    expect(texts(fixtureAnnotation)).toEqual([
      "[✏️1.1 жёлтая рамка]",
      "[✏️1.2 красная обводка]",
      "[🖱 клик, справа]",
      "[✏️3.1 линия]",
    ]);
    expect(fixtureAnnotation.marks.map((m) => m.closeText)).toEqual(["[/1.1]", "[/1.2]", undefined, "[/3.1]"]);
  });

  it("the id tells apart strokes that share a number: one left on screen by a failed shot lands in time in another's section", () => {
    // Shot 1 failed; its stroke stayed on the screen and became stroke 1 of
    // shot 2 — drawn before shot 1, so in time it sits in shot 1's section.
    const m = parseScreenManifest({
      version: 4,
      dir: "/d",
      events: [
        { type: "stroke", at: START + 1_000, endedAt: START + 1_500, shot: 2, n: 1, color: "#ff3b30", shape: "rect", box: { x: 0, y: 0, w: 10, h: 10 } },
        { type: "shot", at: START + 2_000, shot: 1, files: [], strokes: 0 },
        { type: "stroke", at: START + 3_000, shot: 2, n: 2, color: "#0a84ff", shape: "dot", box: { x: 90, y: 90, w: 0, h: 0 } },
        { type: "shot", at: START + 4_000, shot: 2, files: ["/d/shot-02.png"], area: "window", app: "Notes", strokes: 2 },
      ],
    })!;
    const out = annotateTranscript("раз два три четыре", screenAnnotationFromManifest(m, START), { durationMs: 4_000 });
    expect(out.split("\n\n").slice(1)).toEqual([
      "### Скрин 1 · 00:00–00:02 · не сохранён (нет доступа к записи экрана)\nраз [✏️2.1 красная рамка] два [/2.1]",
      "### Скрин 2 · 00:02–00:04 · Notes · shot-02.png\n" +
        "2.1 — красная рамка, вверху слева, 0–10% × 0–10%\n2.2 — синяя точка, внизу справа, 90% × 90%\n" +
        "три [✏️2.2 синяя точка] четыре",
    ]);
  });

  it("names every shape in the gender the shape word takes", () => {
    const shapes = ["rect", "loop", "line", "curve", "dot"];
    const m = parseScreenManifest({
      version: 3,
      events: shapes.map((shape, i) => ({ type: "stroke", at: START + i, shot: 1, n: i + 1, color: "#34c759", shape, box: { x: 45, y: 45, w: 10, h: 10 } })),
    })!;
    expect(texts(screenAnnotationFromManifest(m, START))).toEqual([
      "[✏️1.1 зелёная рамка]",
      "[✏️1.2 зелёная обводка]",
      "[✏️1.3 зелёная линия]",
      "[✏️1.4 зелёная кривая]",
      "[✏️1.5 зелёная точка]",
    ]);
  });

  it("a stroke in no palette colour reads as its shape; its line drops what the manifest does not say", () => {
    const m = parseScreenManifest({
      version: 3,
      events: [
        { type: "stroke", at: START, shot: 1, n: 1, shape: "rect", color: "#123456", box: { x: 70, y: 70, w: 20, h: 20 } },
        { type: "stroke", at: START + 1, shot: 1, n: 2, shape: "rect" },
      ],
    })!;
    expect(texts(screenAnnotationFromManifest(m, START))).toEqual(["[✏️1.1 рамка]", "[✏️1.2 рамка]"]);
    const withShot = parseScreenManifest({ ...m, events: [...m.events, { type: "shot", at: START + 2, shot: 1, files: ["/d/shot-01.png"] }] })!;
    expect(screenAnnotationFromManifest(withShot, START).sections[0].strokes).toEqual([
      "1.1 — рамка, внизу справа, 70–90% × 70–90%",
      "1.2 — рамка",
    ]);
  });

  it("a stroke no shot took is its number alone", () => {
    const m = parseScreenManifest({ version: 4, events: [{ type: "stroke", at: START, endedAt: START + 5, shot: 0, n: 3, shape: "line" }] })!;
    const mark = screenAnnotationFromManifest(m, START).marks[0];
    expect([mark.text, mark.closeText, mark.part]).toEqual(["[✏️3 линия]", "[/3]", { kind: "stroke", n: 3, color: SCREEN_NEUTRAL_COLOR, label: "3" }]);
  });

  it("places a stroke by the centre of its frame, not its reported point", () => {
    const m = parseScreenManifest({
      version: 2,
      events: [
        { type: "stroke", at: START, shot: 1, n: 1, shape: "loop", box: { x: 70, y: 70, w: 20, h: 20 }, xPct: 5, yPct: 5 },
        { type: "shot", at: START + 1, shot: 1, files: ["/d/shot-01.png"] },
      ],
    })!;
    expect(screenAnnotationFromManifest(m, START).sections[0].strokes).toEqual(["1.1 — обводка, внизу справа, 70–90% × 70–90%"]);
  });

  it("every stroke keeps its own mark: no merging of strokes that read the same", () => {
    const m = parseScreenManifest({
      version: 2,
      events: [1, 2, 3].map((n) => ({ type: "stroke", at: START + 39_100 + n * 40, shot: 2, n, color: "#ff3b30", shape: "dot", box: { x: 40, y: 55, w: 0, h: 0 } })),
    })!;
    expect(texts(screenAnnotationFromManifest(m, START))).toEqual([
      "[✏️2.1 красная точка]",
      "[✏️2.2 красная точка]",
      "[✏️2.3 красная точка]",
    ]);
  });

  it("a click outside the captured area has no place", () => {
    const m = parseScreenManifest({ version: 3, events: [{ type: "click", at: START, shot: 1 }] })!;
    expect(texts(screenAnnotationFromManifest(m, START))).toEqual(["[🖱 клик]"]);
  });

  it("the header mentions clicks only when the take has any", () => {
    const m = parseScreenManifest({ ...fixtureRaw, events: fixtureRaw.events.filter((e) => e.type !== "click") })!;
    expect(screenAnnotationFromManifest(m).header).not.toContain("🖱");
    expect(fixtureAnnotation.header).toContain("[🖱 клик …]");
  });
});

describe("closing marks [/N]", () => {
  it("follow word timings when the text has them", () => {
    const out = annotateTranscript("раз два три четыре", marksOnly([
      { atMs: 900, text: "[✏️1 линия]", endMs: 2_900, closeText: "[/1]" },
    ]), { wordStartsMs: [0, 1_000, 2_000, 3_000] });
    expect(out).toBe("раз [✏️1 линия] два три [/1] четыре");
  });

  it("are left out when no word lies inside the stroke", () => {
    const out = annotateTranscript("раз два три четыре", marksOnly([
      { atMs: 900, text: "[✏️1]", endMs: 990, closeText: "[/1]" },
    ]), { wordStartsMs: [0, 1_000, 2_000, 3_000] });
    expect(out).toBe("раз [✏️1] два три четыре");
  });

  it("a stroke closing at the moment the next opens closes first", () => {
    const out = annotateTranscript("раз два три", marksOnly([
      { atMs: 2_500, text: "[✏️2]" },
      { atMs: 0, text: "[✏️1]", endMs: 2_500, closeText: "[/1]" },
    ]), { wordStartsMs: [0, 1_000, 2_000] });
    expect(out).toBe("раз [✏️1] два три [/1] [✏️2]");
  });
});

describe("header", () => {
  it("says what the text is, how many shots, the folder once, how to read it and the file names by rule", () => {
    expect(fixtureAnnotation.header).toBe(HEADER);
  });

  it("states the file names in the contract's forms", () => {
    const contract = JSON.parse(readFileSync(resolve(process.cwd(), "../contracts/screen-session.json"), "utf-8"));
    for (const form of Object.values(contract.fileNameForms) as string[]) expect(fixtureAnnotation.header).toContain(form);
  });

  it("counts shots, strokes and clicks in Russian; strokes and clicks only when there are any", () => {
    const take = (shots: number, strokes = 0, clicks = 0) => parseScreenManifest({
      version: 4,
      dir: "/d",
      events: [
        ...Array.from({ length: strokes }, (_, i) => ({ type: "stroke", at: START + i, shot: 1, n: i + 1 })),
        ...Array.from({ length: clicks }, (_, i) => ({ type: "click", at: START + i })),
        ...Array.from({ length: shots }, (_, i) => ({ type: "shot", at: START + 100 + i, shot: i + 1, files: [`/d/shot-${i + 1}.png`] })),
      ],
    })!;
    const counts = (shots: number, strokes = 0, clicks = 0) =>
      screenAnnotationFromManifest(take(shots, strokes, clicks), START).header.split("\n")[0].replace("Диктовка с рисованием по экрану · ", "");
    expect(counts(1)).toBe("1 скрин");
    expect(counts(3)).toBe("3 скрина");
    expect(counts(8)).toBe("8 скринов");
    expect(counts(11)).toBe("11 скринов");
    expect(counts(21)).toBe("21 скрин");
    expect(counts(1, 1)).toBe("1 скрин, 1 штрих");
    expect(counts(2, 3)).toBe("2 скрина, 3 штриха");
    expect(counts(5, 5, 21)).toBe("5 скринов, 5 штрихов, 21 клик");
    expect(counts(1, 12, 3)).toBe("1 скрин, 12 штрихов, 3 клика");
    expect(counts(0, 0, 11)).toBe("без скринов, 11 кликов");
  });

  it("dates the take and names the apps in front, each once, in the order the shots met them", () => {
    expect(fixtureAnnotation.header.split("\n")[0]).toBe(SUMMARY);
    const m = parseScreenManifest({
      version: 4,
      startedAt: START,
      events: [
        { type: "shot", at: START + 1, shot: 1, files: ["/d/a.png"], area: "window", app: "Notes" },
        { type: "shot", at: START + 2, shot: 2, files: ["/d/b.png"], area: "display" },
        { type: "shot", at: START + 3, shot: 3, files: ["/d/c.png"], area: "display", app: "Safari", title: "Alerts" },
        { type: "shot", at: START + 4, shot: 4, files: ["/d/d.png"], area: "window", app: "Notes", title: "Список" },
      ],
    })!;
    const a = screenAnnotationFromManifest(m, START);
    expect(a.header.split("\n")[0]).toBe(`Диктовка с рисованием по экрану · ${localStamp(START)} · 4 скрина · Notes, Safari`);
    // No folder in the manifest: no folder line, the files by their full paths.
    expect(a.header).not.toContain("Папка:");
    expect(a.sections.map((x) => x.heading)).toEqual([
      "### Скрин 1 · 00:00–00:00 · Notes · /d/a.png · без пометок",
      "### Скрин 2 · 00:00–00:00 · весь экран · /d/b.png · без пометок",
      "### Скрин 3 · 00:00–00:00 · весь экран (впереди Safari — Alerts) · /d/c.png · без пометок",
      "### Скрин 4 · 00:00–00:00 · Notes — Список · /d/d.png · без пометок",
    ]);
    expect(a.sections.map((x) => x.title)).toEqual([
      "Скрин 1 · 00:00–00:00 · Notes · без пометок",
      "Скрин 2 · 00:00–00:00 · весь экран · без пометок",
      "Скрин 3 · 00:00–00:00 · весь экран (впереди Safari — Alerts) · без пометок",
      "Скрин 4 · 00:00–00:00 · Notes — Список · без пометок",
    ]);
  });
});

// ── Manifest v1 (shipped through 1.6.11): no numbers, shapes or frames.
//    Events as recorded on 2026-11-20 (`…Вот здесь не надо….screens`). ──
describe("manifest v1", () => {
  const V1_DIR = "/rec/Screen Sessions/2026-11-20.screens";
  const v1 = parseScreenManifest({
    version: 1,
    id: "screen-20261120-235139-040",
    dir: V1_DIR,
    startedAt: 1795193499190,
    endedAt: 1795193750100,
    audioStartedAt: 1795193499617,
    events: [
      { type: "stroke", at: 1795193502584, endedAt: 1795193504893, color: "#ff3b30", shot: 1, xPct: 48, yPct: 46 },
      { type: "stroke", at: 1795193505626, endedAt: 1795193507202, color: "#ff3b30", shot: 1, xPct: 17, yPct: 24 },
      { type: "shot", at: 1795193517137, shot: 1, files: [`${V1_DIR}/shot-01.png`], strokes: 2, reason: "hotkey" },
      { type: "stroke", at: 1795193530763, endedAt: 1795193535713, color: "#34c759", shot: 2, xPct: 5, yPct: 38 },
      { type: "shot", at: 1795193543669, shot: 2, files: [`${V1_DIR}/shot-02.png`], strokes: 1, reason: "capsule" },
      { type: "shot", at: 1795193547293, shot: 3, files: [`${V1_DIR}/shot-03.png`], strokes: 0, reason: "hotkey" },
    ],
  })!;
  const a = screenAnnotationFromManifest(v1, 0);

  it("reads a manifest without a version as v1", () => {
    expect(manifest.version).toBe(1);
  });

  it("strokes are numbered by their order on the shot and read as «штрих» in their colour", () => {
    expect(texts(a)).toEqual([
      "[✏️1.1 красный штрих]",
      "[✏️1.2 красный штрих]",
      "[✏️2.1 зелёный штрих]",
    ]);
  });

  it("the header does not promise numbers on the picture, previews or close-ups", () => {
    expect(a.header).toContain(`3 скрина, 3 штриха\nПапка: ${V1_DIR}`);
    expect(a.header).toContain("N.K — штрих K по порядку рисования на скрине N");
    expect(a.header).not.toContain("в кружке");
    expect(a.header).not.toContain("preview");
    expect(a.header).toContain("центр — в % экрана");
  });

  it("each shot is a section with its file and its strokes' centres", () => {
    expect(a.sections.map((s) => [s.heading, s.strokes])).toEqual([
      ["### Скрин 1 · 00:00–00:17 · shot-01.png", ["1.1 — красный штрих, в центре, центр 48%, 46%", "1.2 — красный штрих, вверху слева, центр 17%, 24%"]],
      ["### Скрин 2 · 00:17–00:44 · shot-02.png", ["2.1 — зелёный штрих, слева, центр 5%, 38%"]],
      ["### Скрин 3 · 00:44–00:47 · shot-03.png · без пометок", []],
    ]);
  });

  it("strokes of the same second, place and shot still count once, closing with the last of them", () => {
    const m = parseScreenManifest({
      id: "s",
      dir: "/d",
      startedAt: START,
      events: [
        ...Array.from({ length: 16 }, (_, i) => ({ type: "stroke", at: START + 39_100 + i * 40, endedAt: START + 39_120 + i * 40, shot: 2, xPct: 40, yPct: 55 })),
        { type: "stroke", at: START + 39_900, shot: 2, xPct: 70, yPct: 55 },
        { type: "stroke", at: START + 41_000, shot: 2, xPct: 40, yPct: 55 },
      ],
    })!;
    const marks = screenAnnotationFromManifest(m, START).marks;
    expect(marks.map((x) => x.text)).toEqual([
      "[✏️2.1 штрих]",
      "[✏️2.2 штрих]",
      "[✏️2.3 штрих]",
    ]);
    expect(marks[0].endMs).toBe(39_120 + 15 * 40);
  });
});

describe("palette colour names", () => {
  it("every colour of the shell's palette has a name in both genders", () => {
    const src = readFileSync(resolve(process.cwd(), "../desktop/screen-mode.js"), "utf-8");
    const list = /colors:\s*Object\.freeze\(\[([^\]]*)\]\)/.exec(src);
    expect(list).not.toBeNull();
    const palette = [...(list as RegExpExecArray)[1].matchAll(/"(#[0-9a-fA-F]{6})"/g)].map((m) => m[1].toLowerCase());
    expect(palette.length).toBeGreaterThan(0);
    for (const hex of palette) {
      expect(SCREEN_COLOR_NAMES[hex], hex).toBeDefined();
      expect(SCREEN_COLOR_NAMES[hex].m).toBeTruthy();
      expect(SCREEN_COLOR_NAMES[hex].f).toBeTruthy();
    }
  });
});

describe("region words", () => {
  it("name the 3x3 cell of the area", () => {
    expect(regionWords(5, 5)).toBe("вверху слева");
    expect(regionWords(50, 50)).toBe("в центре");
    expect(regionWords(95, 95)).toBe("внизу справа");
    expect(regionWords(50, 90)).toBe("внизу по центру");
  });
});

describe("contracts/screen-session.json", () => {
  const contract = JSON.parse(readFileSync(resolve(process.cwd(), "../contracts/screen-session.json"), "utf-8"));

  it("the archived manifest's audio clock is read", () => {
    const m = parseScreenManifest({ ...contract.manifest, ...contract.archivedManifest })!;
    expect(m.audioStartedAt).toBe(contract.archivedManifest.audioStartedAt);
  });

  // Every manifest example the contract carries — `manifest`, and
  // `manifestV1` (what 1.6.x wrote) — reads in full and composes the same way.
  const examples = [contract.manifest, contract.manifestV1].filter(Boolean);

  it("each example: a mark per stroke and click, a section per shot, the folder once in the header and nowhere else", () => {
    for (const raw of examples) {
      const m = parseScreenManifest(raw)!;
      expect(m.events.length).toBe(raw.events.length);
      expect(m.version).toBe(raw.version);
      const a = screenAnnotationFromManifest(m, raw.startedAt);
      const count = (type: string) => raw.events.filter((e: { type: string }) => e.type === type).length;
      expect(a.marks).toHaveLength(count("stroke") + count("click"));
      expect(a.sections).toHaveLength(count("shot"));
      expect(a.header).toContain(`\nПапка: ${raw.dir}\n`);
      for (const mark of a.marks) expect(mark.text).not.toContain(raw.dir);
      for (const line of a.sections.flatMap((s) => s.strokes)) expect(line).not.toContain(raw.dir);
      expect(a.sections[0].heading).toMatch(/^### Скрин 1 · 00:00–00:1\d · (.+ · )?shot-01(-preview\.jpg|\.png)$/);
    }
  });

  it("the v4 example reads as the text an agent gets", () => {
    const m = parseScreenManifest(contract.manifest)!;
    expect(m.version).toBe(4);
    const a = screenAnnotationFromManifest(m, contract.manifest.startedAt);
    const out = annotateTranscript("вот эта кнопка не работает", a, { durationMs: 20_000 });
    const blocks = out.split("\n\n");
    expect(blocks[0].split("\n")[0]).toBe(
      `Диктовка с рисованием по экрану · ${localStamp(contract.manifest.startedAt)} · 1 скрин, 1 штрих, 1 клик · Safari`,
    );
    expect(blocks[1].split("\n").slice(0, 2)).toEqual([
      "### Скрин 1 · 00:00–00:15 · Safari — Alerts — Example · shot-01-preview.jpg",
      "1.1 — красная рамка, вверху справа, 72–92% × 8–20% · shot-01-n1.jpg",
    ]);
    expect(out).toContain("[✏️1.1 красная рамка]");
  });
});

describe("placement", () => {
  it("spreads a segment's words over its span", () => {
    expect(wordStartsFromSegments([{ start: 1, end: 2, text: "a b" }, { start: 5, end: 5, text: "c" }])).toEqual([
      1000, 1500, 5000,
    ]);
  });

  it("uses word timings when present, duration otherwise", () => {
    expect(speechFractionAt(1600, { wordStartsMs: [1000, 1500, 5000, 6000] })).toBe(0.5);
    expect(speechFractionAt(2500, { durationMs: 10_000 })).toBe(0.25);
    expect(speechFractionAt(2500, {})).toBe(1);
  });

  it("puts a mark at the word boundary of its moment in speech", () => {
    const text = "вот тут кнопка съехала совсем";
    const wordStartsMs = [0, 1000, 2000, 3000, 4000];
    const out = annotateTranscript(text, marksOnly([{ atMs: 1500, text: "[M]" }]), { wordStartsMs });
    expect(out).toBe("вот тут [M] кнопка съехала совсем");
  });

  it("keeps the order of marks that land on the same boundary, and appends late ones", () => {
    const out = annotateTranscript(
      "раз два",
      marksOnly([
        { atMs: 9000, text: "[late]" },
        { atMs: 100, text: "[a]" },
        { atMs: 200, text: "[b]" },
      ]),
      { wordStartsMs: [0, 5000] },
    );
    expect(out).toBe("раз [a] [b] два [late]");
  });

  it("places proportionally in a rewritten text with no timings of its own", () => {
    const out = annotateTranscript("one two three four", marksOnly([{ atMs: 5000, text: "[M]" }]), { durationMs: 10_000 });
    expect(out).toBe("one two [M] three four");
  });

  it("keeps the marks when nothing was said", () => {
    expect(annotateTranscript("", marksOnly([{ atMs: 1, text: "[a]" }, { atMs: 2, text: "[b]" }]))).toBe("[a]\n[b]");
  });

  it("returns the text unchanged with no marks", () => {
    expect(annotateTranscript("as is", EMPTY_SCREEN_ANNOTATION)).toBe("as is");
  });
});
