import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { VOICE_EMPTY, normalizeVoice, voiceView } from "../src/voice-profiles-section";

describe("normalizeVoice", () => {
  it("reads the backend's payload as it stands", () => {
    expect(
      normalizeVoice({ solo: true, takes: 4, takesKept: 10, pending: 1, ownerSec: 61.4, anchors: 12, negatives: 30 }),
    ).toEqual({ solo: true, takes: 4, takesKept: 10, pending: 1, ownerSec: 61, anchors: 12, negatives: 30 });
  });

  it("treats anything that is not an object as empty, and nonsense counts as none", () => {
    for (const payload of [null, undefined, "", 0, [], "on"]) {
      expect(normalizeVoice(payload)).toEqual(VOICE_EMPTY);
    }
    expect(
      normalizeVoice({ solo: "yes", takes: -3, pending: "x", ownerSec: -1, anchors: -3, negatives: "many" }),
    ).toEqual(VOICE_EMPTY);
    expect(normalizeVoice({ takes: 2.9 }).takes).toBe(2);
  });
});

describe("voiceView", () => {
  it("paints on, and says what is kept", () => {
    const view = voiceView({ ...VOICE_EMPTY, solo: true, takes: 5, takesKept: 10, ownerSec: 142, anchors: 5, negatives: 8 });
    expect(view.checked).toBe(true);
    expect(view.disabled).toBe(false);
    expect(view.learned).toBe("Learned from 5 of your takes (142 s of your voice), newest 10 kept.");
    expect(view.summary).toContain("only your words are kept");
    expect(view.summary).not.toContain("Nothing is learned yet");
  });

  it("says every voice is kept for now while Solo is on with nothing learned", () => {
    const view = voiceView({ ...VOICE_EMPTY, solo: true });
    expect(view.checked).toBe(true);
    expect(view.summary).toContain("Nothing is learned yet, so every voice is kept for now.");
  });

  it("paints off, pressable, with what was learned", () => {
    const view = voiceView({ ...VOICE_EMPTY, takes: 3, ownerSec: 30, pending: 2 });
    expect(view.checked).toBe(false);
    expect(view.disabled).toBe(false);
    expect(view.summary).toContain("Off.");
    expect(view.learned).toContain("Learned from 3 of your takes (30 s of your voice)");
    expect(view.learned).toContain("2 still being processed");
  });

  it("says only what is true when nobody read the store", () => {
    const view = voiceView(VOICE_EMPTY, { unknown: true });
    expect(view.disabled).toBe(true);
    expect(view.checked).toBe(false);
    expect(view.learned).toBe("");
    expect(view.summary).toContain("Could not read");
  });

  it("never suggests one press is enough", () => {
    for (const status of [VOICE_EMPTY, { ...VOICE_EMPTY, solo: true }, { ...VOICE_EMPTY, solo: true, takes: 4, anchors: 4 }]) {
      const view = voiceView(status);
      expect(`${view.summary} ${view.learned}`).not.toMatch(/one press|single press|a press|saved as a track/i);
    }
  });
});

describe("the card's markup", () => {
  const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");

  it("has the switch, the lines, the hint's hotkey, Forget, the error line and the topbar's button", () => {
    for (const id of [
      "voiceSoloSwitch",
      "voiceProfilesNote",
      "voiceLearned",
      "voiceHotkey",
      "voiceForgetBtn",
      "voiceProfilesError",
      "soloItem",
      "soloToggleBtn",
      "soloToggleLabel",
    ]) {
      expect(html, `#${id} is missing from index.html`).toContain(`id="${id}"`);
    }
  });

  it("says the voice is learned by selecting words and pressing the hotkey, over many presses", () => {
    const hint = html.slice(html.indexOf('id="voiceHint"'), html.indexOf("</p>", html.indexOf('id="voiceHint"')));
    expect(hint).toContain("Select your words and press");
    expect(hint).toContain("Solo learns your voice over many presses.");
  });

  it("has no claim button, no slots and no one-time call", () => {
    for (const gone of ["voiceClaimBtn", "voiceProfileSlots", "soloInvite", "That is me"]) {
      expect(html, `${gone} came back`).not.toContain(gone);
    }
  });

  it("cannot be pressed before the store has answered", () => {
    // The controls are painted from a fetch, so the markup's own state is what
    // the first frame shows.
    for (const id of ["soloToggleBtn", "voiceSoloSwitch", "voiceForgetBtn"]) {
      const at = html.indexOf(`id="${id}"`);
      expect(at, `#${id} is missing`).toBeGreaterThan(-1);
      expect(html.slice(at, html.indexOf(">", at))).toContain("disabled");
    }
    const at = html.indexOf('id="soloItem"');
    expect(html.slice(at, html.indexOf(">", at))).toContain("hidden");
  });

  it("sits beside Rec as the same pressable button", () => {
    const solo = html.indexOf('id="soloToggleBtn"');
    const rec = html.indexOf('id="recordToggleBtn"');
    expect(solo).toBeGreaterThan(-1);
    expect(html.slice(solo - 400, solo)).toContain("top-item-solo");
    expect(solo).toBeLessThan(rec);
    const open = html.lastIndexOf("<button", solo);
    const tag = html.slice(open, html.indexOf(">", solo));
    expect(tag).toContain('aria-pressed="false"');
    expect(tag).toContain('class="btn record-toggle-btn solo-toggle-btn"');
  });
});

describe("the card's presses", () => {
  const main = readFileSync(resolve(process.cwd(), "src/main.tsx"), "utf8");

  it("is painted at boot, not only when Settings is opened", () => {
    const boot = main.slice(main.lastIndexOf("setupUploadView();"));
    expect(boot).toContain("void refreshVoice();");
  });

  it("talks to the four routes and no others", () => {
    expect(main).toContain('"/api/voice"');
    expect(main).toContain('"/api/voice/solo"');
    for (const gone of ["/api/voice/claim", "/api/voice/profiles", "/api/voice/disable"]) {
      expect(main).not.toContain(gone);
    }
  });

  it("follows `solo` for the stop's deadline and note", () => {
    expect(main).toContain("const deadlineConfig = voiceStatus.solo");
    expect(main).toContain("const soloOnAtStop = voiceStatus.solo;");
    expect(main).not.toContain("enabledSlot");
  });
});
