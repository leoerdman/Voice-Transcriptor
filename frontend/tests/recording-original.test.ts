import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { normalizeOriginal, originalView, resetMarksVisible } from "../src/recording-original";

const PAYLOAD = {
  words: [
    { word: "good", start: 0, end: 0.3, verdict: "owner" },
    { word: "stranger", start: 1, end: 1.3, verdict: "other" },
    { word: "both", start: 2, end: 2.3, verdict: "overlap" },
    { word: "me", start: 3, end: 3.3, verdict: "owner" },
  ],
  marked: [0, 3],
  trainingId: "20261207T101500ab12",
};

describe("the original view", () => {
  it("shows every word, dims the dropped ones with their reason and lights the marked ones", () => {
    const view = originalView(normalizeOriginal(PAYLOAD)!);
    expect(view.map((w) => w.text)).toEqual(["good", "stranger", "both", "me"]);
    expect(view.map((w) => w.dropped)).toEqual([false, true, true, false]);
    expect(view[1].reason).toContain("another voice");
    expect(view[2].reason).toContain("spoke at once");
    expect(view[0].reason).toBe("");
    expect(view.map((w) => w.marked)).toEqual([true, false, false, true]);
  });

  it("treats a take Solo never judged as every word kept, and nothing marked as nothing lit", () => {
    const view = originalView(normalizeOriginal({ words: [{ word: "a" }, { word: "b" }], marked: [] })!);
    expect(view.every((w) => !w.dropped && !w.marked)).toBe(true);
  });

  it("trusts only what the payload can hold", () => {
    expect(normalizeOriginal(null)).toBeNull();
    expect(normalizeOriginal({ words: [] })).toBeNull();
    expect(normalizeOriginal({ words: "x" })).toBeNull();
    const odd = normalizeOriginal({ words: [{ word: "a" }], marked: [0, 5, -1, "1", 0.5], trainingId: 7 })!;
    expect(odd.marked).toEqual([0]);
    expect(odd.trainingId).toBeNull();
  });
});

describe("Reset marks", () => {
  it("shows only when the recording is in the training set", () => {
    expect(resetMarksVisible(normalizeOriginal(PAYLOAD))).toBe(true);
    expect(resetMarksVisible(normalizeOriginal({ ...PAYLOAD, marked: [], trainingId: null }))).toBe(false);
    expect(resetMarksVisible(null)).toBe(false);
  });
});

describe("the viewer's wiring", () => {
  const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
  const main = readFileSync(resolve(process.cwd(), "src/main.tsx"), "utf8");

  it("has the Original toggle and Reset marks, both hidden until there is something to show", () => {
    for (const id of ["recordingOriginalBtn", "recordingResetMarksBtn"]) {
      const at = html.indexOf(`id="${id}"`);
      expect(at, `#${id} is missing`).toBeGreaterThan(-1);
      expect(html.slice(at, html.indexOf(">", at))).toContain("hidden");
    }
  });

  it("reads the words route and removes a training take by its id", () => {
    expect(main).toContain("/words${params}");
    expect(main).toContain("/api/voice/training/");
    expect(main).toContain("r.has_words");
  });
});
