import { describe, expect, it } from "vitest";

import { parseSoloOutcome, soloNoteText } from "../src/solo-note";

describe("parseSoloOutcome", () => {
  it("reads the verdict the backend put in stats", () => {
    expect(parseSoloOutcome({ solo: { removedWords: 7, overlapWords: 2, failed: false } })).toEqual({
      removedWords: 7,
      overlapWords: 2,
      overlapFailed: false,
      failed: false,
      unlearned: false,
    });
    expect(parseSoloOutcome({ solo: { removedWords: 0, failed: true } })).toEqual({
      removedWords: 0,
      overlapWords: 0,
      overlapFailed: false,
      failed: true,
      unlearned: false,
    });
    expect(parseSoloOutcome({ solo: { removedWords: 0, overlapFailed: true } })?.overlapFailed).toBe(true);
  });

  it("has no verdict when the backend sent none", () => {
    for (const stats of [undefined, null, {}, { solo: null }, { solo: "x" }, 3]) {
      expect(parseSoloOutcome(stats)).toBeUndefined();
    }
  });

  it("never reads a nonsense count as words removed", () => {
    expect(parseSoloOutcome({ solo: { removedWords: -3 } })?.removedWords).toBe(0);
    expect(parseSoloOutcome({ solo: { removedWords: "many" } })?.removedWords).toBe(0);
    expect(parseSoloOutcome({ solo: { removedWords: 2.9 } })?.removedWords).toBe(2);
    expect(parseSoloOutcome({ solo: { overlapWords: -1 } })?.overlapWords).toBe(0);
    expect(parseSoloOutcome({ solo: { overlapWords: "some" } })?.overlapWords).toBe(0);
    // Only an explicit true is a failure.
    expect(parseSoloOutcome({ solo: { removedWords: 1, failed: "yes" } })?.failed).toBe(false);
  });
});

const HOTKEY = "Ctrl + Alt + Shift + F";
const fine = { removedWords: 0, overlapWords: 0, overlapFailed: false, failed: false, unlearned: false };

describe("soloNoteText", () => {
  it("says how many words of other voices were removed", () => {
    expect(soloNoteText({ ...fine, removedWords: 12 }, true, HOTKEY)).toBe(
      "Solo removed 12 words of other voices.",
    );
    expect(soloNoteText({ ...fine, removedWords: 1 }, true, HOTKEY)).toBe(
      "Solo removed 1 word of other voices.",
    );
  });

  it("says both counts when both happened, and the overlap alone when that is all", () => {
    expect(soloNoteText({ ...fine, removedWords: 12, overlapWords: 3 }, true, HOTKEY)).toBe(
      "Solo removed 12 words of other voices and 3 words spoken over each other.",
    );
    expect(soloNoteText({ ...fine, overlapWords: 1 }, true, HOTKEY)).toBe(
      "Solo removed 1 word spoken over each other.",
    );
  });

  it("admits when the overlap check could not run", () => {
    expect(soloNoteText({ ...fine, overlapFailed: true }, true, HOTKEY)).toBe(
      "Solo could not check this take for people speaking at once.",
    );
    expect(soloNoteText({ ...fine, removedWords: 2, overlapFailed: true }, true, HOTKEY)).toBe(
      "Solo removed 2 words of other voices. Solo could not check this take for people speaking at once.",
    );
  });

  it("draws nothing over a take that went fine", () => {
    expect(soloNoteText(fine, true, HOTKEY)).toBe("");
    expect(soloNoteText(undefined, false, HOTKEY)).toBe("");
  });

  it("warns when the voices could not be told apart", () => {
    const text = soloNoteText({ ...fine, failed: true }, true, HOTKEY);
    expect(text).toContain("could not tell the voices apart");
    expect(text).toContain("safe in History");
  });

  it("warns when Solo was on and the transcript came with no verdict", () => {
    expect(soloNoteText(undefined, true, HOTKEY)).toContain("keeps every voice");
  });

  it("tells an unlearned Solo to select words and press the hotkey, many times", () => {
    const text = soloNoteText({ ...fine, unlearned: true, overlapWords: 2 }, true, HOTKEY);
    expect(text).toContain("has not learned your voice yet");
    expect(text).toContain("2 words spoken over each other were removed");
    expect(text).toContain(`press ${HOTKEY}`);
    expect(text).toContain("over many presses");
  });
});
