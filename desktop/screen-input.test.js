"use strict";

// Screen mode's native mouse helper (desktop/native/screen-input/).
//
//   * The click-vs-stroke rule (PressClassifier.swift), run through the
//     press sequences a mouse and a trackpad produce — including the
//     trackpad double-tap-and-drag, which must draw, and a tap macOS
//     switches off in the middle of a press.
//   * Which window a screenshot captures (FrontWindow.swift), run through
//     the window lists macOS hands it.
//   * The whole helper (main.swift: the event tap and its protocol;
//     Capture.swift: the screenshot), type-checked with the rule, so a compile error or a CoreGraphics API
//     drift fails here instead of on a release day in build-native.sh.
//
// Both need swiftc, so they run on macOS with the Command Line Tools (CI's
// desktop job runs there) and skip themselves elsewhere.

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const swiftc = process.platform === "darwin"
  ? spawnSync("xcrun", ["--find", "swiftc"], { encoding: "utf8" })
  : { status: 1 };
const skip = swiftc.status !== 0 ? "swiftc is not available (macOS + Command Line Tools only)" : false;

const native = path.join(__dirname, "native");
const classifierSource = path.join(native, "screen-input", "PressClassifier.swift");
const helperSource = path.join(native, "screen-input", "main.swift");
const frontWindowSource = path.join(native, "screen-input", "FrontWindow.swift");
const handsFreeSource = path.join(native, "screen-input", "HandsFreeKey.swift");
const captureSource = path.join(native, "screen-input", "Capture.swift");
const sharedSource = path.join(native, "shared", "LineProtocol.swift");

// Every case the Swift suite must run, by name. A case that disappears or
// stops printing fails here; a new case is added to this list on purpose.
const CASES = [
  "a posted press that moves as mouseMoved draws",
  "hover with no press held passes, and does not start a stroke",
  "a held press that only hovers under the threshold is still a click",
  "a click is replayed to the app underneath",
  "a jitter under the threshold is still a click",
  "press and drag is a stroke from the press point",
  "double-tap and drag draws",
  "a double-click without moving stays two clicks",
  "a press on our own control is a tap delivered in-process",
  "a jitter on a control is still a tap",
  "a press that wanders off a control taps nothing",
  "a drag that ends on a control is still a stroke",
  "a press on a stroke's number is a tap, not a click",
  "a press on a stroke's number that moves never draws",
  "a press just outside a number's circle is a click",
  "hover is reported on a number and once on leaving it",
  "no hover is reported while a press is in progress",
  "a number appearing or vanishing under a still pointer is reported",
  "a drag with no press seen still draws, and its release passes on",
  "a replayed click that comes back re-posted is passed, not pressed again",
  "a release with no press seen passes",
  "a stray release after a click reports no second outcome",
  "a tap switched off mid-stroke ends the stroke and the next drag draws",
  "a held press whose release went past the tap is handed over",
  "a held press still down passes through to its release",
  "a press on a control cut by the tap taps nothing",
  "an idle tap switched off abandons nothing",
  "hands-free: a press and drag is the app's, not a stroke",
  "hands-free: a stroke's number is not a control",
  "hands-free: the capsule and palette still tap",
  "hands-free: a drag with no press seen passes",
  "hands-free: a press begun before it keeps drawing, the next press passes",
  "hands-free: a press made hands-free stays the app's after Option is let go",
  "hands-free: a hover on a number is cleared once",
  "left Option alone turns hands-free on and its release off",
  "a key pressed while Option is held spoils the hold until it is pressed again",
  "Option with Command, Control or Shift is a chord, never hands-free",
  "keys typed without left Option change nothing",
];

test("PressClassifier: clicks pass, drags draw, double-tap-drag draws, controls and strokes' numbers tap in-process, a number reports hover, a switched-off tap abandons its press, held left Option hands presses to the app", { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "screen-input-test-"));
  const bin = path.join(dir, "press-classifier-tests");
  const build = spawnSync(
    "xcrun",
    [
      "swiftc",
      "-o", bin,
      classifierSource,
      handsFreeSource,
      // The suite's entry point: Swift allows top-level code only in a
      // file named main.swift when several files are compiled together.
      path.join(native, "tests", "press-classifier", "main.swift"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(build.status, 0, build.stderr);
  const run = spawnSync(bin, [], { encoding: "utf8" });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(run.status, 0, run.stderr);
  const ran = run.stdout.trim().split("\n").map((line) => line.replace(/^ok /, ""));
  assert.deepEqual(ran, CASES);
});

const FRONT_WINDOW_CASES = [
  "the frontmost ordinary window is the front window",
  "screen mode's own overlay, palette and capsule are never it",
  "Transcriptor's own ordinary window is skipped too",
  "the menu bar, the Dock and panels are not windows to capture",
  "an invisible or tiny window is passed over",
  "no window at all is no front window",
  "the front window comes with its app and title",
];

test("FrontWindow: the shot's window is the frontmost ordinary window that is not ours", { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "front-window-test-"));
  const bin = path.join(dir, "front-window-tests");
  const build = spawnSync(
    "xcrun",
    ["swiftc", "-o", bin, frontWindowSource, path.join(native, "tests", "front-window", "main.swift")],
    { encoding: "utf8" },
  );
  assert.equal(build.status, 0, build.stderr);
  const run = spawnSync(bin, [], { encoding: "utf8" });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n").map((line) => line.replace(/^ok /, "")), FRONT_WINDOW_CASES);
});

test("the helper (event tap + protocol) compiles with the rule it ships", { skip }, () => {
  const check = spawnSync("xcrun", ["swiftc", "-typecheck", sharedSource, classifierSource, handsFreeSource, frontWindowSource, captureSource, helperSource], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
});
